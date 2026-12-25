// envdies — works on your machine, dies in prod.
//
// Audits the environment-variable contract of a repo: what the code reads,
// what .env.example documents, what Docker/Compose/Actions provide, and where
// those three lists disagree. Deterministic, offline, zero dependencies.
// It never prints a secret value: suspicious values are reported redacted.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage', '__pycache__', '.venv', 'target']);
// Vendored code is someone else's contract: vendor/, .vendor-src/, third_party/ ...
const isSkipDir = (name) => SKIP_DIRS.has(name) || /vendor|third[-_]?party/i.test(name);
const isVendoredPath = (rel) => rel.split('/').slice(0, -1).some(isSkipDir);
const CODE_EXT = /\.(mjs|cjs|js|jsx|ts|tsx|mts|cts|py|go|rb|php|java|rs)$/;
const EXAMPLE_RE = /(^|\/)\.env\.(example|sample|template|dist)$|(^|\/)env\.example$/;
const ENV_FILE_RE = /(^|\/)\.env(\.[A-Za-z0-9_-]+)?$/;
const KEY = '[A-Za-z_][A-Za-z0-9_]*';

// ---------------------------------------------------------------------------
// Collection: from a directory, or from an in-memory {path: text} map (tests)
// ---------------------------------------------------------------------------

export function collectFiles(root) {
  const files = {};
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!isSkipDir(e.name)) walk(join(dir, e.name)); continue; }
      if (!e.isFile()) continue;
      const full = join(dir, e.name);
      let st; try { st = statSync(full); } catch { continue; }
      if (st.size > 512 * 1024) continue;
      const rel = relative(root, full).split(sep).join('/');
      if (isInteresting(rel)) {
        try { files[rel] = readFileSync(full, 'utf8'); } catch { /* unreadable: skip, never guess */ }
      }
    }
  };
  walk(root);
  return files;
}

function isInteresting(rel) {
  return CODE_EXT.test(rel) || EXAMPLE_RE.test(rel) || ENV_FILE_RE.test(rel)
    || /(^|\/)(docker-)?compose(\.[A-Za-z0-9_-]+)?\.ya?ml$/.test(rel)
    || /(^|\/)Dockerfile(\.[A-Za-z0-9_-]+)?$/.test(rel)
    || /^\.github\/workflows\/[^/]+\.ya?ml$/.test(rel)
    || rel === '.gitignore';
}

function trackedFiles(root) {
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set(out.split('\n').filter(Boolean));
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

export function parseDotenv(text) {
  const entries = []; // {key, value, line}
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = line.match(new RegExp(`^(?:export\\s+)?(${KEY})\\s*=\\s*(.*)$`));
    if (!m) return;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '').trim();
    entries.push({ key: m[1], value, line: i + 1 });
  });
  return entries;
}

// Every env read in code, with whether a fallback default exists at the site.
// Suppression: a line containing `envdies-ignore` is skipped (fixtures, docs);
// a file whose first lines contain `envdies-ignore-file` is skipped entirely.
export function scanCode(text) {
  if (/envdies-ignore-file/.test(text.slice(0, 500))) return [];
  text = text.split('\n')
    .filter((l) => !l.includes('envdies-ignore'))
    .filter((l) => !/^\s*(\/\/|#|\*)/.test(l)) // pure-comment lines are documentation, not reads
    .join('\n');
  const reads = []; // {key, hasDefault, dynamic}
  const push = (key, hasDefault) => reads.push({ key, hasDefault: !!hasDefault, dynamic: false });
  let m;
  const patterns = [
    // JS/TS: process.env.X, import.meta.env.X, Bun.env.X, Deno.env.get('X')
    new RegExp(`(?:process\\.env|import\\.meta\\.env|Bun\\.env)\\.(${KEY})(\\s*(?:\\|\\||\\?\\?))?`, 'g'),
    new RegExp(`(?:process\\.env|import\\.meta\\.env)\\[['"](${KEY})['"]\\](\\s*(?:\\|\\||\\?\\?))?`, 'g'),
    new RegExp(`Deno\\.env\\.get\\(\\s*['"](${KEY})['"]\\s*\\)(\\s*(?:\\|\\||\\?\\?))?`, 'g'),
    // Python: os.environ['X'], os.environ.get('X', default), os.getenv('X', default)
    new RegExp(`os\\.environ\\[['"](${KEY})['"]\\]`, 'g'),
    new RegExp(`os\\.(?:environ\\.get|getenv)\\(\\s*['"](${KEY})['"]\\s*(,)?`, 'g'),
    // Go: os.Getenv('X') / os.LookupEnv('X') — no inline default in stdlib idiom
    new RegExp(`os\\.(?:Getenv|LookupEnv)\\(\\s*"(${KEY})"\\s*\\)`, 'g'),
    // Ruby: ENV['X'], ENV.fetch('X', default)
    new RegExp(`ENV\\[['"](${KEY})['"]\\]`, 'g'),
    new RegExp(`ENV\\.fetch\\(\\s*['"](${KEY})['"]\\s*(,)?`, 'g'),
    // PHP: getenv('X'), $_ENV['X'], $_SERVER['X']
    new RegExp(`getenv\\(\\s*['"](${KEY})['"]\\s*\\)(\\s*(?:\\|\\||\\?\\?))?`, 'g'),
    new RegExp(`\\$_(?:ENV|SERVER)\\[['"](${KEY})['"]\\](\\s*(?:\\|\\||\\?\\?))?`, 'g'),
    // Rust: env::var('X') — default via .unwrap_or, detected loosely
    new RegExp(`env::var\\(\\s*"(${KEY})"\\s*\\)(\\s*\\.unwrap_or)?`, 'g'),
  ];
  for (const re of patterns) {
    while ((m = re.exec(text)) !== null) push(m[1], m[2]);
  }
  // Destructuring: const { A, B = 'x' } = process.env
  const destructure = /const\s*\{([^}]+)\}\s*=\s*(?:process\.env|import\.meta\.env)/g;
  while ((m = destructure.exec(text)) !== null) {
    for (const part of m[1].split(',')) {
      const dm = part.trim().match(new RegExp(`^(${KEY})(?:\\s*:\\s*${KEY})?(\\s*=)?`));
      if (dm) push(dm[1], dm[2]);
    }
  }
  // Dynamic access: the contract cannot be verified statically.
  if (/(?:process\.env|import\.meta\.env)\[[^\]'"]/.test(text) || /os\.environ\.get\(\s*[A-Za-z_]/.test(text)) {
    reads.push({ key: null, hasDefault: false, dynamic: true });
  }
  return reads;
}

const PLACEHOLDER = /^(|changeme|change-me|your[-_].*|xxx+|\.\.\.|<.*>|example.*|placeholder|todo|replace.*|insert.*|dummy|test|dev|development|localhost.*|postgres(ql)?:\/\/[^:]+:(password|postgres)@.*)$/i;
const SECRET_SHAPES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a PEM private key'],
  [/\bsk[-_](ant[-_]|live[-_]|test[-_])?[A-Za-z0-9_-]{16,}/, 'an API secret key (sk-…)'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, 'a GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key id'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\bAIza[0-9A-Za-z_-]{20,}/, 'a Google API key'],
  [/^[A-Za-z0-9+/]{40,}={0,2}$/, 'a long high-entropy value'],
  [/^[0-9a-f]{40,}$/i, 'a long hex value'],
  [/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]{8,}@/, 'a URL with an embedded password'],
];

export function looksLikeRealSecret(value) {
  if (!value || PLACEHOLDER.test(value)) return null;
  // A URL whose password is itself a placeholder is documentation, not a leak.
  const urlPw = value.match(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s:@]+:([^/\s@]+)@/);
  if (urlPw && PLACEHOLDER.test(urlPw[1])) return null;
  for (const [re, label] of SECRET_SHAPES) if (re.test(value)) return label;
  return null;
}

const CLIENT_PREFIX = /^(NEXT_PUBLIC_|VITE_|REACT_APP_|NUXT_PUBLIC_|PUBLIC_|EXPO_PUBLIC_)/;
const SECRET_NAME = /(SECRET|TOKEN|PRIVATE|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|CREDENTIAL)/;

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export function auditFiles(files, { tracked = null } = {}) {
  const findings = [];
  const add = (level, code, where, message, fix) => findings.push({ level, code, where, message, fix });

  const codePaths = Object.keys(files).filter((p) => CODE_EXT.test(p) && !isVendoredPath(p));
  const examplePaths = Object.keys(files).filter((p) => EXAMPLE_RE.test(p));
  const envPaths = Object.keys(files).filter((p) => ENV_FILE_RE.test(p) && !EXAMPLE_RE.test(p));
  const composePaths = Object.keys(files).filter((p) => /(^|\/)(docker-)?compose(\.[A-Za-z0-9_-]+)?\.ya?ml$/.test(p));
  const dockerPaths = Object.keys(files).filter((p) => /(^|\/)Dockerfile(\.[A-Za-z0-9_-]+)?$/.test(p));
  const workflowPaths = Object.keys(files).filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p));

  // --- what the code reads -------------------------------------------------
  const reads = new Map(); // key -> {files:Set, anyDefault, allDefault}
  for (const p of codePaths) {
    for (const r of scanCode(files[p])) {
      if (r.dynamic) {
        add('warn', 'dynamic-env-access', p,
          'reads env through a computed key — no static contract can cover it, so .env.example will silently drift from reality',
          'read named keys explicitly, or document the dynamic prefix in .env.example');
        continue;
      }
      const cur = reads.get(r.key) ?? { files: new Set(), anyDefault: false, allDefault: true };
      cur.files.add(p);
      cur.anyDefault = cur.anyDefault || r.hasDefault;
      cur.allDefault = cur.allDefault && r.hasDefault;
      reads.set(r.key, cur);
    }
  }

  // --- what .env.example documents ----------------------------------------
  const documented = new Map(); // key -> {path, value}
  for (const p of examplePaths) {
    const seen = new Map();
    for (const e of parseDotenv(files[p])) {
      if (seen.has(e.key)) {
        add('warn', 'duplicate-key', `${p}:${e.line}`,
          `${e.key} is defined twice in the example (first at line ${seen.get(e.key)}) — most loaders take the last one, humans read the first`,
          'keep one definition');
      }
      seen.set(e.key, e.line);
      documented.set(e.key, { path: p, value: e.value });
      const secret = looksLikeRealSecret(e.value);
      if (secret) {
        add('error', 'secret-in-example', `${p}:${e.line}`,
          `${e.key} in the committed example looks like ${secret} (value redacted) — everyone who clones this repo now has it`,
          'rotate the credential, then replace the value with a placeholder');
      }
      if (CLIENT_PREFIX.test(e.key) && SECRET_NAME.test(e.key)) {
        add('error', 'client-exposed-secret', `${p}:${e.line}`,
          `${e.key} has a client-exposed prefix and a secret-sounding name — its value is bundled into browser JavaScript for anyone to read`,
          'rename it without the public prefix and read it server-side only');
      }
      if (e.key !== e.key.toUpperCase()) {
        add('warn', 'non-uppercase-key', `${p}:${e.line}`,
          `${e.key} is not UPPER_SNAKE_CASE — many deploy platforms and shells treat env names case-sensitively, so prod may set a different variable than the code reads`,
          'rename to UPPER_SNAKE_CASE everywhere');
      }
    }
  }

  // --- what infrastructure provides ---------------------------------------
  const provided = new Map(); // key -> source description
  for (const p of composePaths) {
    const text = files[p];
    for (const m of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(:?[-?+][^}]*)?\}/g)) {
      if (!provided.has(m[1])) provided.set(m[1], `${p} interpolation`);
      if (!m[2] && !documented.has(m[1])) {
        add('warn', 'compose-var-undocumented', p,
          `compose interpolates \${${m[1]}} with no default and it is not in .env.example — a fresh clone gets an empty string and a container that starts wrong`,
          `document ${m[1]} in .env.example or give it a \${${m[1]}:-default}`);
      }
    }
    for (const m of text.matchAll(/env_file:\s*\n((?:\s+-\s+.+\n?)+)/g)) {
      for (const line of m[1].split('\n')) {
        const f = line.replace(/^\s+-\s+/, '').trim().replace(/^['"]|['"]$/g, '');
        if (f && !f.includes('${') && !(f in files) && !Object.keys(files).some((k) => k.endsWith('/' + f))) {
          add('error', 'missing-env-file', p,
            `env_file points at ${f}, which does not exist in the repo — compose up fails before your app starts`,
            `commit a ${f}.example and document the copy step, or fix the path`);
        }
      }
    }
    for (const m of text.matchAll(/^\s+-?\s*([A-Z][A-Z0-9_]*)=/gm)) {
      if (!provided.has(m[1])) provided.set(m[1], `${p} environment:`);
    }
  }
  for (const p of dockerPaths) {
    for (const m of files[p].matchAll(/^\s*(?:ENV|ARG)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      if (!provided.has(m[1])) provided.set(m[1], `${p}`);
    }
    if (/^\s*(?:COPY|ADD)\s+.*\.env(\s|$)/m.test(files[p])) {
      add('error', 'env-baked-into-image', p,
        'the Dockerfile copies a .env file into the image — secrets in image layers are readable by anyone who can pull the image, forever',
        'pass secrets at runtime (compose environment / orchestrator secrets), never COPY them');
    }
  }
  const ciSecrets = new Set();
  for (const p of workflowPaths) {
    for (const m of files[p].matchAll(/\$\{\{\s*(?:secrets|vars)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) ciSecrets.add(m[1]);
  }

  // --- the contract diff ----------------------------------------------------
  const hasExample = examplePaths.length > 0;
  if (reads.size > 0 && !hasExample) {
    add('error', 'no-env-example', '(repo root)',
      `code reads ${reads.size} env var(s) (${[...reads.keys()].slice(0, 6).join(', ')}${reads.size > 6 ? ', …' : ''}) but there is no .env.example — the contract lives only in the author's shell history`,
      'add .env.example listing every key with placeholder values');
  }
  for (const [key, info] of [...reads.entries()].sort()) {
    if (CLIENT_PREFIX.test(key) && SECRET_NAME.test(key)) {
      add('error', 'client-exposed-secret', [...info.files][0],
        `code reads ${key} — client-prefixed vars are inlined into the browser bundle, so this secret ships to every visitor`,
        'move it server-side under a non-public name');
    }
    if (hasExample && !documented.has(key) && !provided.has(key)) {
      if (info.allDefault) {
        add('warn', 'undocumented-with-default', [...info.files][0],
          `${key} is read (with a fallback) but not documented — the fallback is what prod silently runs when nobody sets it`,
          `add ${key} to .env.example so the choice is explicit`);
      } else {
        add('error', 'used-but-undocumented', [...info.files][0],
          `${key} is read with no fallback and is not in .env.example or provided by compose/Docker — a fresh deploy gets undefined and dies (or worse, runs wrong)`,
          `add ${key}= to .env.example with a placeholder and a comment`);
      }
    }
  }
  if (hasExample) {
    for (const [key, info] of [...documented.entries()].sort()) {
      if (!reads.has(key) && !provided.has(key) && !ciSecrets.has(key)) {
        add('warn', 'documented-but-unused', info.path,
          `${key} is documented but nothing reads it — dead config makes people set values that do nothing, and hides the rename that broke the real one`,
          'delete it, or fix the code that was supposed to read it');
      }
      // Type-shape mismatches between the example value and the name.
      const v = info.value;
      if (v && !PLACEHOLDER.test(v)) {
        if (/(^|_)(PORT|TIMEOUT|LIMIT|COUNT|SIZE|RETRIES|WORKERS|TTL|INTERVAL)(_|$)/.test(key) && !/^\d+$/.test(v)) {
          add('warn', 'non-numeric-example', info.path,
            `${key}=${v} in the example is not a number — copy-pasting the example gives NaN at runtime`,
            'put a realistic numeric placeholder');
        }
        if (/(^|_)(ENABLED|DISABLED|DEBUG|VERBOSE|SECURE|REQUIRED)(_|$)/.test(key) && !/^(true|false|1|0)$/i.test(v)) {
          add('warn', 'non-boolean-example', info.path,
            `${key}=${v} — most code checks === 'true', so this example value behaves as false when copied`,
            'use true/false in the example');
        }
      }
    }
  }

  // --- real .env files ------------------------------------------------------
  const gitignore = files['.gitignore'] ?? '';
  const ignored = /(^|\n)\s*\.env(\*|\s|$)/m.test(gitignore) || /(^|\n)\s*\*\.env\s*$/m.test(gitignore);
  for (const p of envPaths) {
    if (tracked && tracked.has(p)) {
      add('error', 'env-committed', p,
        `${p} is tracked by git — its values are in history even if you delete the file now`,
        'rotate every value in it, git rm --cached it, and add .env to .gitignore');
    } else if (!ignored) {
      add('warn', 'env-not-ignored', p,
        `${p} exists and .gitignore does not cover .env — one git add . away from committing secrets`,
        'add .env (and .env.* with !.env.example) to .gitignore');
    }
  }

  const errors = findings.filter((f) => f.level === 'error').length;
  const warnings = findings.length - errors;
  return {
    findings, errors, warnings,
    stats: {
      codeFiles: codePaths.length, keysRead: reads.size, keysDocumented: documented.size,
      keysProvided: provided.size, ciSecrets: ciSecrets.size, examples: examplePaths.length,
    },
    verdict: errors > 0 ? 'DIES IN PROD' : warnings > 0 ? 'SURVIVES, BARELY' : 'CONTRACT HOLDS',
  };
}

export function auditEnv(root) {
  return auditFiles(collectFiles(root), { tracked: trackedFiles(root) });
}

// ---------------------------------------------------------------------------
// Demo + formatting
// ---------------------------------------------------------------------------

export function makeDemoRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'envdies-demo-'));
  const write = (rel, text) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), text); };
  write('src/server.ts', [
    "const port = process.env.PORT || '3000';", // envdies-ignore (demo fixture)
    'const db = process.env.DATABASE_URL;', // envdies-ignore (demo fixture)
    'const stripe = process.env.STRIPE_SECRET_KEY;', // envdies-ignore (demo fixture)
    'const pub = process.env.NEXT_PUBLIC_STRIPE_SECRET;', // envdies-ignore (demo fixture)
    'const region = process.env.AWS_REGION;', // envdies-ignore (demo fixture)
  ].join('\n'));
  write('.env.example', [
    'PORT=three-thousand',
    'DATABASE_URL=postgres://app:changeme@localhost:5432/app',
    'NEXT_PUBLIC_STRIPE_SECRET=sk_live_51H7examplevalue0000000000',
    'LEGACY_FLAG=true',
    'LEGACY_FLAG=false',
  ].join('\n'));
  write('docker-compose.yml', 'services:\n  app:\n    build: .\n    environment:\n      - AWS_REGION=${AWS_REGION}\n    env_file:\n      - .env.production\n');
  write('.env', 'STRIPE_SECRET_KEY=redacted-in-demo\n');
  return dir;
}

export function formatReport(result, label) {
  const s = result.stats;
  const lines = [`envdies — ${label} · ${s.codeFiles} code file(s), ${s.keysRead} key(s) read, ${s.keysDocumented} documented, ${s.keysProvided} provided by infra`];
  const sorted = [...result.findings].sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1));
  for (const f of sorted) {
    lines.push(`${f.level === 'error' ? '✗' : '⚠'} [${f.code}] ${f.where}`);
    lines.push(`    ${f.message}`);
    lines.push(`    fix: ${f.fix}`);
  }
  if (result.findings.length === 0) lines.push('✓ code, .env.example and infra agree on every key');
  lines.push('', `VERDICT  ${result.verdict}  ·  ${result.errors} error(s), ${result.warnings} warning(s)`);
  return lines.join('\n');
}

export { rmSync };

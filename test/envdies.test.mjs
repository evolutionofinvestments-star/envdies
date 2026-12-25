// envdies-ignore-file — fixtures intentionally contain env reads
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditFiles, looksLikeRealSecret, parseDotenv, scanCode } from '../src/envdies.mjs';

const codes = (r) => r.findings.map((f) => f.code);

test('clean contract holds', () => {
  const r = auditFiles({
    'src/a.js': 'const k = process.env.API_KEY; const p = process.env.PORT || 3000;',
    '.env.example': 'API_KEY=your-key-here\nPORT=3000\n',
    '.gitignore': '.env\n',
  });
  assert.equal(r.errors, 0);
  assert.equal(r.warnings, 0);
  assert.equal(r.verdict, 'CONTRACT HOLDS');
});

test('used but undocumented without fallback is an error', () => {
  const r = auditFiles({ 'a.js': 'process.env.STRIPE_KEY', '.env.example': 'PORT=3000\n' });
  assert.ok(codes(r).includes('used-but-undocumented'));
  assert.equal(r.verdict, 'DIES IN PROD');
});

test('undocumented with fallback is only a warning', () => {
  const r = auditFiles({ 'a.js': "process.env.REGION || 'ap-south-1'", '.env.example': 'PORT=3000\n' });
  const f = r.findings.find((x) => x.code === 'undocumented-with-default');
  assert.equal(f.level, 'warn');
});

test('no .env.example at all is an error naming the keys', () => {
  const r = auditFiles({ 'a.js': 'process.env.A; process.env.B' });
  assert.ok(codes(r).includes('no-env-example'));
});

test('real-looking secret in example is caught and never echoed', () => {
  const secret = 'sk_live_51H7veryrealsecretvalue000';
  const r = auditFiles({ 'a.js': 'process.env.STRIPE_KEY', '.env.example': `STRIPE_KEY=${secret}\n` });
  assert.ok(codes(r).includes('secret-in-example'));
  assert.ok(!JSON.stringify(r).includes(secret));
});

test('placeholder values are not flagged as secrets', () => {
  assert.equal(looksLikeRealSecret('your-api-key-here'), null);
  assert.equal(looksLikeRealSecret('changeme'), null);
  assert.equal(looksLikeRealSecret(''), null);
  assert.ok(looksLikeRealSecret('ghp_1234567890abcdefghijklmnopqrstuv'));
});

test('client-prefixed secret name is an error from code and example', () => {
  const r = auditFiles({
    'a.js': 'process.env.NEXT_PUBLIC_API_SECRET',
    '.env.example': 'NEXT_PUBLIC_API_SECRET=placeholder\n',
  });
  assert.ok(r.findings.filter((f) => f.code === 'client-exposed-secret').length >= 1);
  assert.equal(r.errors >= 1, true);
});

test('documented but unused and duplicate keys warn', () => {
  const r = auditFiles({ 'a.js': 'process.env.A', '.env.example': 'A=1\nOLD=2\nOLD=3\n' });
  assert.ok(codes(r).includes('documented-but-unused'));
  assert.ok(codes(r).includes('duplicate-key'));
});

test('compose interpolation without default or docs warns; missing env_file errors', () => {
  const r = auditFiles({
    'a.js': 'process.env.A',
    '.env.example': 'A=1\n',
    'docker-compose.yml': 'services:\n  app:\n    environment:\n      - REGION=${REGION}\n    env_file:\n      - .env.production\n',
  });
  assert.ok(codes(r).includes('compose-var-undocumented'));
  assert.ok(codes(r).includes('missing-env-file'));
});

test('infra-provided keys satisfy the contract', () => {
  const r = auditFiles({
    'a.js': 'process.env.AWS_REGION',
    '.env.example': 'PORT=3000\n',
    'Dockerfile': 'FROM node:20\nENV AWS_REGION=ap-south-1\n',
  });
  assert.ok(!codes(r).includes('used-but-undocumented'));
});

test('Dockerfile copying .env into the image is an error', () => {
  const r = auditFiles({ 'a.js': 'process.env.A', '.env.example': 'A=1\n', Dockerfile: 'FROM node:20\nCOPY .env .env\n' });
  assert.ok(codes(r).includes('env-baked-into-image'));
});

test('committed .env is an error; unignored .env warns', () => {
  const committed = auditFiles({ 'a.js': 'process.env.A', '.env.example': 'A=1\n', '.env': 'A=real\n' }, { tracked: new Set(['.env']) });
  assert.ok(codes(committed).includes('env-committed'));
  const unignored = auditFiles({ 'a.js': 'process.env.A', '.env.example': 'A=1\n', '.env': 'A=real\n' });
  assert.ok(codes(unignored).includes('env-not-ignored'));
  const ignored = auditFiles({ 'a.js': 'process.env.A', '.env.example': 'A=1\n', '.env': 'A=real\n', '.gitignore': '.env\n' });
  assert.ok(!codes(ignored).includes('env-not-ignored'));
});

test('type-shape mismatches in the example warn', () => {
  const r = auditFiles({
    'a.js': 'process.env.PORT; process.env.DEBUG_ENABLED',
    '.env.example': 'PORT=three-thousand\nDEBUG_ENABLED=yes\n',
  });
  assert.ok(codes(r).includes('non-numeric-example'));
  assert.ok(codes(r).includes('non-boolean-example'));
});

test('multi-language reads: python, go, ruby, destructuring, dynamic', () => {
  const reads = scanCode([
    "os.environ['PY_A']",
    "os.getenv('PY_B', 'fallback')",
    'os.Getenv("GO_A")',
    "ENV.fetch('RB_A', 'x')",
    'const { JS_A, JS_B = "d" } = process.env;',
    'process.env[someVar]',
  ].join('\n'));
  const byKey = Object.fromEntries(reads.filter((r) => r.key).map((r) => [r.key, r.hasDefault]));
  assert.deepEqual(byKey, { PY_A: false, PY_B: true, GO_A: false, RB_A: true, JS_A: false, JS_B: true });
  assert.ok(reads.some((r) => r.dynamic));
});

test('dotenv parser handles export, quotes and comments', () => {
  const entries = parseDotenv('# hi\nexport A=1\nB="two words"\nC=3 # trailing\n\nD=\n');
  assert.deepEqual(entries.map((e) => [e.key, e.value]), [['A', '1'], ['B', 'two words'], ['C', '3'], ['D', '']]);
});

test('suppression: ignore line, ignore file, and comment lines are not reads', () => {
  assert.deepEqual(scanCode('// process.env.IN_COMMENT\nconst a = 1; // process.env.TRAILING is real code context\n'), [
    { key: 'TRAILING', hasDefault: false, dynamic: false },
  ]);
  assert.deepEqual(scanCode('process.env.SKIPPED // envdies-ignore\n'), []);
  assert.deepEqual(scanCode('// envdies-ignore-file\nprocess.env.SKIPPED\n'), []);
});

test('vendored code is not your contract (.vendor-src, third_party)', () => {
  const r = auditFiles({
    'src/a.js': 'process.env.OWN_KEY',
    '.vendor-src/lib/b.rs': 'std::env::var("VENDORED_KEY")',
    'third_party/c.py': 'os.environ["ALSO_VENDORED"]',
    '.env.example': 'OWN_KEY=<redacted>\n',
    '.gitignore': '.env\n',
  });
  assert.equal(r.errors, 0);
  assert.equal(r.stats.keysRead, 1);
});

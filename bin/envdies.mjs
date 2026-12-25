#!/usr/bin/env node
import { auditEnv, formatReport, makeDemoRepo, rmSync } from '../src/envdies.mjs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`envdies — works on your machine, dies in prod.

Usage:
  envdies [path]     audit the env contract of a repo (default: .)
  envdies --demo     watch it catch a contract that dies in prod
  envdies --json     machine-readable output
  envdies --strict   warnings also fail (exit 1)

Exit 1 when errors are found (or warnings, with --strict). Zero dependencies, offline.
Secret values are never printed; suspicious values are reported redacted.`);
  process.exit(0);
}

const json = args.includes('--json');
const strict = args.includes('--strict');
let root = args.find((a) => !a.startsWith('--')) ?? '.';
let label = root;
let demoDir = null;
if (args.includes('--demo')) {
  demoDir = makeDemoRepo();
  root = demoDir;
  label = 'demo repo (undocumented secret, client-exposed key, missing env_file)';
}
try {
  const result = auditEnv(root);
  console.log(json ? JSON.stringify(result, null, 2) : formatReport(result, label));
  process.exit(result.errors > 0 || (strict && result.warnings > 0) ? 1 : 0);
} finally {
  if (demoDir) rmSync(demoDir, { recursive: true, force: true });
}

---
name: envdies
description: Audit a repo's env-var contract (code vs .env.example vs Docker/Compose/CI) before deploy or after adding config. Use when adding process.env reads, debugging "works locally, dies in prod", or reviewing a PR that touches configuration.
---

# envdies

Run `npx envdies` (or `node bin/envdies.mjs <path>`) in the repo root.

- Fix every error before deploy: undocumented keys, secrets in the example (rotate first), client-exposed secrets, missing env_file, committed .env.
- Never print or commit a real secret value; placeholders only in .env.example.
- When you add a new env read in code, add the key to .env.example in the same change.
- Use `--strict` in CI so warnings (dead config, duplicate keys, type-shape lies) cannot accumulate.

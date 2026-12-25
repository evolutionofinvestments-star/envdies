<div align="center">

# envdies
### Works on your machine, dies in prod.

[![tests](https://img.shields.io/badge/tests-17%2F17-brightgreen)](#) [![zero dependencies](https://img.shields.io/badge/dependencies-0-blue)](#) [![license](https://img.shields.io/badge/license-MIT-lightgrey)](#)

**[Try it](#try-it-in-10-seconds) · [What it catches](#what-it-catches) · [How it works](#how-it-works) · [Limitations](#limitations)**

</div>

Every repo has three versions of its configuration: what the **code reads**, what **`.env.example` documents**, and what **Docker/Compose/CI provides**. They drift apart silently — an agent adds `process.env.STRIPE_SECRET_KEY` and never documents it, someone pastes a real key into the example "temporarily", a `NEXT_PUBLIC_` prefix ships a secret to every browser. Nothing fails locally, because your shell already has everything. It fails on the fresh deploy, at 2 a.m., with `undefined`.

`envdies` diffs the three lists offline, before you push. Zero config, zero dependencies, no network, and it **never prints a secret value** — suspicious values are reported redacted.

## Try it in 10 seconds

```sh
npx envdies --demo   # watch it catch a contract that dies in prod
npx envdies          # audit the current repo
npx envdies --strict # warnings fail too (for CI)
npx envdies --json   # machine-readable
```

Real output from the demo (a real temp repo in the exact failure state):

```
envdies — demo repo · 1 code file(s), 5 key(s) read, 4 documented, 1 provided by infra
✗ [secret-in-example] .env.example:3
    NEXT_PUBLIC_STRIPE_SECRET in the committed example looks like an API secret key (sk-…) (value redacted) — everyone who clones this repo now has it
    fix: rotate the credential, then replace the value with a placeholder
✗ [client-exposed-secret] .env.example:3
    NEXT_PUBLIC_STRIPE_SECRET has a client-exposed prefix and a secret-sounding name — its value is bundled into browser JavaScript for anyone to read
    fix: rename it without the public prefix and read it server-side only
✗ [missing-env-file] docker-compose.yml
    env_file points at .env.production, which does not exist in the repo — compose up fails before your app starts
    fix: commit a .env.production.example and document the copy step, or fix the path
✗ [used-but-undocumented] src/server.ts
    STRIPE_SECRET_KEY is read with no fallback and is not in .env.example or provided by compose/Docker — a fresh deploy gets undefined and dies (or worse, runs wrong)
    fix: add STRIPE_SECRET_KEY= to .env.example with a placeholder and a comment
⚠ [non-numeric-example] .env.example
    PORT=three-thousand in the example is not a number — copy-pasting the example gives NaN at runtime
    fix: put a realistic numeric placeholder

VERDICT  DIES IN PROD  ·  5 error(s), 5 warning(s)
```

## What it catches

| Trap | The failure it prevents |
|---|---|
| **Used but undocumented** | Code reads a key with no fallback that `.env.example`/Compose/Docker never mention — fresh deploy gets `undefined` |
| **Secret in the example** | A real-looking key (`sk_live_…`, `ghp_…`, `AKIA…`, PEM, password-in-URL) committed in `.env.example`, redacted in the report |
| **Client-exposed secret** | `NEXT_PUBLIC_`/`VITE_`/`REACT_APP_` + `SECRET`/`TOKEN`/`PRIVATE` — inlined into the browser bundle for anyone to read |
| **Missing `env_file`** | Compose points at `.env.production` that isn't in the repo — `compose up` dies before your app starts |
| **`.env` committed / not ignored** | Tracked by git (rotate everything), or one `git add .` away from it |
| **`.env` baked into image** | `COPY .env` in a Dockerfile — readable in image layers by anyone who can pull, forever |
| **Documented but unused** | Dead config hiding the rename that broke the real key |
| **Duplicate keys** | Loaders take the last, humans read the first |
| **Type-shape lies** | `PORT=three-thousand` (NaN on copy-paste), `DEBUG_ENABLED=yes` (behaves as false under `=== 'true'`) |
| **Compose interpolation gaps** | `${REGION}` with no default and no documentation — empty string, container starts wrong |
| **Dynamic access** | `process.env[someVar]` — flagged because no static contract can cover it |
| **No `.env.example` at all** | The contract lives only in the author's shell history |

## How it works

- **Code reads** are scanned across JS/TS (`process.env`, `import.meta.env`, `Bun.env`, `Deno.env.get`, destructuring), Python (`os.environ`, `os.getenv`), Go (`os.Getenv`), Ruby (`ENV.fetch`), PHP (`getenv`, `$_ENV`) and Rust (`env::var`) — including whether each read site has a fallback default, which decides error vs warning.
- **Documentation** is parsed from `.env.example`/`.sample`/`.template` (export prefixes, quotes, comments), with duplicate, casing, placeholder-vs-real-secret and type-shape checks.
- **Provision** is collected from Compose interpolation/`environment:`/`env_file:`, Dockerfile `ENV`/`ARG`, and GitHub Actions `secrets.*`/`vars.*` references. A key provided by infra satisfies the contract even if undocumented.
- Exit code 1 on errors (or warnings with `--strict`), so it drops into CI or a pre-push hook.

```js
import { auditEnv, auditFiles } from 'envdies';
const result = auditEnv('.');            // { findings, errors, warnings, stats, verdict }
```

## Limitations

- Static analysis: keys built at runtime are flagged as dynamic, not resolved.
- Secret detection is shape-based (known prefixes, entropy-shaped values, embedded URL passwords). It is a safety net, not a substitute for a dedicated scanner or for rotating anything it flags.
- It checks the contract inside the repo; it cannot see what your hosting platform actually has set.

## The dies family

`macdies` (works on your Mac, dies on Linux) · `lockdies` (green locally, dies at `npm ci`) · `wiredies` (CI green, handoff empty) · `envdies` (works on your machine, dies in prod).

MIT © Sai Kaushik

Suppression: a line containing `envdies-ignore` is skipped (fixtures/docs); `envdies-ignore-file` in the first lines skips a file.

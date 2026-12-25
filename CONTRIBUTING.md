# Contributing

Zero dependencies, Node >= 18, tests with the built-in runner:

```sh
node --test
node bin/envdies.mjs --demo
node bin/envdies.mjs . --strict   # self-audit must hold
```

Rules for new checks:

- Every finding must be provable from files in the repo — no API calls, no
  guessing what a `run:` step generates. Generated-file patterns warn, never
  error.
- A false `DIES AT HANDOFF` kills trust faster than a missed trap. When the
  YAML or expression cannot be understood, skip it and say so in the README
  limitations.
- Each check ships with a test that plants the trap and a clean-repo test
  that must stay silent.

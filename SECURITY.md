# Security

envdies is read-only and offline: it parses workflow YAML and lists repo
files (`git ls-files` or a directory walk). It never executes workflow
commands, never calls the GitHub API, and never reads secret values.

To report a vulnerability, open a GitHub issue on the repository (once
published) with a minimal reproducing workflow. Please do not include real
secret values in reports.

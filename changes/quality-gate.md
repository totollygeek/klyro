---
type: feature
---
Klyro now has its own quality gate: before a PR is ready, the worker scans its diff with gitleaks, osv-scanner and semgrep, runs fresh Opus security and code reviews with a verify pass, and records every finding's fix or reason in the PR, and the clerk merges only once the `klyro/security` and `klyro/review` statuses pass on the head (per-track `qualityGate` switch, on by default; `klyro doctor` says which scanners to install).

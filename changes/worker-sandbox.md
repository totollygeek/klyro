---
type: feature
---
Workers now run inside Claude Code's Bash sandbox with deny rules for your credentials and a network allowlist (GitHub and the package registries, plus `sessions.network.allow`), the guard refuses piped installs and token leaks, a PR that adds or changes a dependency waits for your approval (`hold_new_dependencies`), and `klyro doctor` checks each track repo's branch protection.

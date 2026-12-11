---
type: feature
---
Klyro now cleans up after its workers: worktrees of finished tickets, their `klyro/*` branches, leftover session files, and the Docker containers, volumes, networks and images workers made. Work that is not on GitHub is never removed, only listed; `klyro janitor run --dry-run` shows what would go, and the Now page warns when kept worktrees grow large.

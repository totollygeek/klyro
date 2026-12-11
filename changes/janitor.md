---
type: feature
---
Klyro now cleans up after its workers: worktrees of finished tickets, their `klyro/*` branches, leftover session files, and the Docker containers, volumes, networks and images workers made. Work that is not on GitHub, uncommitted, or in local files such as `.env` is never removed, only listed, and the janitor runs no hook or program a worker could have set in a worktree; `klyro janitor run --dry-run` shows what would go, and the Now page warns when kept worktrees grow large.

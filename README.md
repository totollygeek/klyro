# Klyro

Klyro runs Claude Code sessions on your own machine and takes GitHub issues from a brief to a merged pull request. Only the decisions that need you reach you, in one local inbox.

Klyro runs on macOS (launchd) or on a Linux box (systemd user units). [SPEC.md](SPEC.md) describes v1, its platform layer and its build plan.

## Build

The build is a [Zuke](https://github.com/zuke-build/zuke) build in `build.ts`. The `./zuke` launcher needs nothing installed first: it uses Node 26 from `PATH` or downloads a pinned, checksum-verified one.

```bash
./zuke             # full check: audit, typecheck, test, compile, smoke-test
./zuke test        # one target and what it depends on
./zuke --list      # every target
```

CI (`.github/workflows/ci.yml`) is generated from `build.ts`; running any target regenerates it, and CI fails when the committed file is stale.

There are no npm scripts. To try the CLI from a checkout, run `./zuke compile` first, then `node dist/bin.js doctor` or `npm link`.

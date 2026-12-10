# Klyro

Klyro runs Claude Code sessions on your own machine and takes GitHub issues from a brief to a merged pull request. Only the decisions that need you reach you, in one local inbox.

Klyro runs on macOS (launchd) or on a Linux box (systemd user units). [SPEC.md](SPEC.md) describes v1, its platform layer and its build plan.

## Install

You need Node 26 or newer, `git`, the GitHub CLI (`gh`) signed in with `gh auth login`, `tmux`, and Claude Code (`claude`). On Linux you also need systemd.

1. Clone the repo to where it will stay. The scheduled jobs run from this folder, so don't move or delete it.

   ```bash
   git clone https://github.com/totollygeek/klyro.git ~/klyro
   cd ~/klyro
   ```

2. Build it. The first run installs the dependencies.

   ```bash
   ./zuke smoke
   ```

3. Put `klyro` on your `PATH`.

   ```bash
   npm link
   ```

4. Schedule the jobs, then check the setup.

   ```bash
   klyro install
   klyro doctor
   ```

   On Linux, `klyro install` warns if the jobs would stop when you log out. Run `loginctl enable-linger $USER` to keep them running.

Run `klyro install` from the same shell setup you normally use. The jobs keep that shell's `PATH` and the Node that ran the command.

## Update

```bash
klyro update
```

`klyro update` brings the clone up to date with the branch it tracks:

- It refuses to run if the clone has local changes or commits the remote does not have.
- It checks the new version out into a separate folder (`.klyro-update/`) and builds it there. If the build fails, nothing changes.
- If the build passes, it swaps the new `dist/` and `node_modules/` in. If the new version does not start, it puts the old one back.
- It waits until no runner or clerk run is in progress, and keeps new ones from starting while it swaps and re-installs.
- It runs `klyro install` again, which restarts the inbox and records the Node that ran the update. It then runs `klyro doctor`.

`klyro doctor` fetches the branch the clone tracks and warns when the clone is behind it, or when `dist/` was built from a different commit. `klyro update --force` rebuilds even when everything is current.

The re-install restarts the inbox. A `daily` job that is running at that moment is stopped; it does its work on its next hourly run.

If an update is interrupted in the middle of the swap (the Mac sleeps, or you press Ctrl-C), the old `dist/` or `node_modules/` may be left in `.klyro-previous/`, and `klyro` may not start. To recover:

1. Move each folder in `.klyro-previous/` back into the clone, replacing the one there.
2. Or delete `.klyro-previous/` and run `./zuke smoke` in the clone to build the checked-out commit.

`klyro update` refuses to run while `.klyro-previous/` holds anything, and says the same.

## Build

The build is a [Zuke](https://github.com/zuke-build/zuke) build in `build.ts`. The `./zuke` launcher needs nothing installed first: it uses Node 26 from `PATH` or downloads a pinned, checksum-verified one.

```bash
./zuke             # full check: audit, typecheck, test, compile, smoke-test
./zuke test        # one target and what it depends on
./zuke --list      # every target
```

CI (`.github/workflows/ci.yml`) is generated from `build.ts`; running any target regenerates it, and CI fails when the committed file is stale.

There are no npm scripts. To try the CLI from a checkout, run `./zuke compile` first, then `node dist/bin.js doctor`. The compile step writes `dist/build.json` with the commit it built, which `klyro doctor` and `klyro update` read.

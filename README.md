<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
    <img src="docs/assets/logo.png" alt="Klyro" width="360">
  </picture>
</p>

<p align="center">
  <strong>From GitHub issue to merged pull request, with Claude Code on your own machine.</strong><br>
  Only the decisions that need you reach you.
</p>

<p align="center">
  <a href="https://github.com/totollygeek/klyro/actions/workflows/ci.yml"><img src="https://github.com/totollygeek/klyro/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A526-339933.svg" alt="Node 26 or newer">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey.svg" alt="macOS and Linux">
  <a href="https://github.com/zuke-build/zuke"><img src="https://img.shields.io/badge/built%20with-Zuke-orange.svg" alt="Built with Zuke"></a>
</p>

---

Klyro runs Claude Code sessions on your Mac or Linux box and takes GitHub issues from a brief to a merged pull request. Scheduled scripts do the routine work without model calls: claiming tickets, following CI, merging what is green and approved. A manager session per track writes the briefs, and a worker session per ticket delivers one PR. When a session needs you, it posts a decision to a local inbox instead of waiting in a chat, and keeps working on what it can.

<p align="center">
  <img src="docs/assets/mascot.png" alt="The Klyro bee, arms crossed, wearing a tool pack" width="180">
</p>

## Contents

- [Why Klyro](#why-klyro)
- [How it works](#how-it-works)
- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [The web app](#the-web-app)
- [Your phone, over Tailscale](#your-phone-over-tailscale)
- [Safety](#safety)
- [Configuration](#configuration)
- [Update](#update)
- [Build and contribute](#build-and-contribute)
- [Documentation](#documentation)
- [License](#license)

## Why Klyro

- **Your machine, your account.** Klyro runs where your code and your Claude Code sign-in already are. Nothing is hosted, and no other service calls it.
- **GitHub is the board.** A track is a parent issue, its sub-issues are the tickets, and a ticket's status is one `klyro:*` label. There is no other tracker to keep in sync.
- **Cheap to leave running.** Waiting and checking happen in plain code: the runner exits when nothing is startable, and a manager blocks on an event file instead of polling with model calls.
- **You stay in charge.** No session ever merges, approves its own work or answers for you. Risky answers, such as a merge, are signed with your passkey (Touch ID on a Mac).

## How it works

```mermaid
flowchart LR
  I["Track: parent issue<br/>Tickets: sub-issues"] --> M["Manager session<br/>writes and reviews briefs"]
  M -->|klyro:ready| R["Runner<br/>every 15 min"]
  R -->|claims, starts| W["Worker session<br/>one ticket, one PR"]
  W -->|PR + quality gate| C["Clerk<br/>every 10 min"]
  C -->|green, approved, settled| G["Merged"]
  C -->|events| M
  M -.->|questions| D["Decision inbox"]
  D -.->|signed answers| M
  C -->|at most hourly| J["Janitor"]
```

| Piece | Runs as | Job |
| --- | --- | --- |
| `klyro` CLI | on demand | One binary for every command: tracks, tickets, sessions, the inbox, settings, install, update, doctor. |
| Runner | scheduled, every 15 minutes | Claims the top startable ticket of each active track and starts its worker. With nothing startable it exits, no model call made. |
| Clerk | scheduled, every 10 minutes | Follows each PR and its CI, merges what is green, approved and settled, writes events for managers, keeps the ready floor, and runs the janitor at most hourly. |
| Manager | Claude Code under tmux, one per track | Writes each ticket's brief, has it fact-checked and reviewed, answers its workers, asks you through the inbox. |
| Worker | Claude Code under tmux, one per ticket | Delivers the ticket as one PR in its own git worktree, inside a sandbox, and works through review findings. |
| Decision inbox and web app | kept running (`klyro inbox serve`) | The local page where decisions wait, plus the Now, Shipped, Settings and Updates views, on `http://localhost:6767`. |
| Janitor | after a clerk run, at most hourly | Removes what workers leave behind: worktrees, finished branches, session files and Klyro's own Docker resources. |
| Claude Code plugin | inside every session | Klyro's rules, skills, helper agents and the guard hooks. |

## Features

- **Briefs that are checked before work starts.** A ticket moves to ready only after a read-only helper checks the brief's claims about the code and a second one reviews it. A worker refuses a brief that changed after that review.
- **A quality gate before merge.** Each PR gets a secret scan and an independent security and code review, recorded as commit statuses the clerk requires.
- **Per-track switches.** Merge on green or ask first, require a passkey signature, require brief review, pause a track, set its ready floor: `klyro track set`, or the Settings page.
- **Decisions, not chat.** Each decision brings its evidence, two or three concrete options and a recommendation. For important ones, a fresh model that never saw the recommendation picks too, and you see both picks.
- **Away mode.** While you are away, sessions never ask in chat: everything waits in the inbox.
- **Per-role tuning.** Set the model and effort of the manager, the worker, the triage session and each helper agent, and add your own prompt text, from the Settings page or `klyro role`.
- **A janitor.** No more hundreds of gigabytes of abandoned worktrees and `node_modules`. Anything with unpushed work is kept and listed instead.
- **Self-improvement.** Sessions log what slowed them down. Once a day, a triage session groups the entries by cause and opens fixes against Klyro itself.
- **Snapshots and a weekly scorecard.** Throughput, time per stage, decisions, and fixes that did not hold.
- **Remote control.** Read every view and answer decisions from your phone over Tailscale, with its own passkey.

## Requirements

- macOS (launchd) or Linux (systemd user units)
- Node 26 or newer
- `git`, `tmux`, and the GitHub CLI (`gh`) signed in with `gh auth login`
- Claude Code (`claude`) 2.1.314 or newer
- `gitleaks`, for the quality gate's secret scan
- Optional: Tailscale, to reach Klyro from your phone

## Install

Clone the repo to where it will stay, then run the setup wizard. The scheduled jobs run from this folder, so don't move or delete it.

```bash
git clone https://github.com/totollygeek/klyro.git ~/klyro
cd ~/klyro
./zuke setup
```

The wizard builds Klyro, then goes through each step and asks before it changes anything:

1. **Tools:** `git`, the GitHub CLI (`gh`, signed in), `tmux`, Claude Code (`claude`) and `gitleaks`, which the quality gate runs. On macOS it offers to install the missing ones with Homebrew. A linked `klyro` needs Node 26 or newer on `PATH`.
2. **`klyro` on your `PATH`,** with `npm link`.
3. **Settings:** your time zone, how many workers may run at once, and a free port for the inbox page.
4. **Scheduled jobs** with `klyro install`, then a `klyro doctor` check.
5. **Your passkey,** registered on the inbox page with Touch ID.
6. **A first track** (a GitHub issue whose sub-issues are its tickets) and its manager session.
7. **Your phone,** over Tailscale (optional).

Run `./zuke setup` again at any time: it skips what is already done. On Linux, if `klyro install` warns that the jobs would stop when you log out, run `loginctl enable-linger $USER`.

### Without the wizard

With the [requirements](#requirements) in place, from the clone:

1. Build it. The first run installs the dependencies.

   ```bash
   ./zuke smoke
   ```

2. Put `klyro` on your `PATH`.

   ```bash
   npm link
   ```

3. Schedule the jobs, then check the setup.

   ```bash
   klyro install
   klyro doctor
   ```

Run `klyro install` from the same shell setup you normally use. The jobs keep that shell's `PATH` and the Node that ran the command.

## Quick start

The wizard can do the first three steps for you; these are the same steps by hand.

1. Open the inbox and register your passkey. On a Mac this is Touch ID.

   ```bash
   klyro inbox url
   ```

2. Pick a parent issue in a repo you can write to, give it one or two small sub-issues, and run it as a track.

   ```bash
   klyro track add owner/repo#123
   klyro track show owner/repo#123
   ```

3. Start the track's manager. It writes and reviews each ticket's brief and moves it to ready.

   ```bash
   klyro session start manager owner/repo#123
   klyro session list
   ```

   `klyro session attach <name>` opens a session in your terminal; detach with Ctrl-b d. The web app's Sessions page (`http://localhost:6767/sessions`) shows the same terminal in the browser, and you can type into it there.

4. The runner claims ready tickets every 15 minutes. To skip the wait:

   ```bash
   klyro runner
   ```

Then watch the Now page. Questions wait under Decisions, and each PR merges once the clerk finds it green, approved and settled.

## The web app

`klyro inbox serve` runs as a kept-alive job and serves a React app on `http://localhost:6767` (`inbox.port`). It answers only on the loopback address.

| View | What it shows |
| --- | --- |
| **Now** | What needs you, each track's tickets by status with what each worker is doing, sessions and their activity, and health checks. |
| **Decisions** | The inbox. Answer, and sign with your passkey when the decision needs it. |
| **Shipped** | Tickets merged in the last 7 days, by day. |
| **Settings** | Track switches, away hours, time zone, session limits, and each role's model, effort and prompt additions. Each change shows the CLI command it runs. |
| **Updates** | What an update would bring, from each PR's changelog entry, and a button that updates Klyro. |

The same server exposes a versioned JSON API (`/api/v1`) with an OpenAPI document in [`api/openapi.json`](api/openapi.json) and a live event stream, for clients such as a mobile app.

## Your phone, over Tailscale

Remote access is off by default. To reach Klyro from your phone:

```bash
klyro remote setup
klyro remote status
```

`klyro remote setup` reads your existing `tailscale serve` setup first and takes a free HTTPS port (443, else 8443). It never removes or replaces a route it did not add, and never turns on funnel. Open the address it shows on your phone, then run `klyro remote enroll` on the Mac and enter the one-time code on the phone to register its passkey. Requests are accepted only from your own Tailscale login, on an untagged device. Settings changes and updates from the phone need that passkey's signature; role prompts change only on the Mac.

`klyro remote off` turns it off and removes only the route Klyro added.

## Safety

Klyro assumes your machine and every session on it are yours. What it guards against is a session that follows instructions injected through GitHub content, such as an issue, a review comment or a dependency's code.

- **Workers run in a sandbox.** Claude Code's Bash sandbox (Seatbelt on macOS, bubblewrap on Linux) lets a worker write only its worktree, the temp folder and the package managers' caches, and reach only GitHub and the package registries.
- **Credentials stay out of reach.** Deny rules cover SSH, cloud and GitHub credentials, Klyro's config, decisions and passkeys. A few named commands, such as `klyro worker push`, run outside the sandbox with their own sign-in, so the model never sees a token.
- **A guard on every session.** Hooks refuse merges, approvals, force-pushes, pushes to the default branch, hand-set commit statuses, downloads piped into a shell, and printing the GitHub token.
- **Only the clerk merges,** and only what is green, approved by someone other than its author, and settled. With `requireSignature` on, a merge needs your passkey-signed answer.
- **`klyro doctor` checks your branch protection.** It names each repo whose default branch does not require a pull request, an approval and a status check, or lets admins bypass them.

The full threat model is in [SPEC.md](SPEC.md#threat-model).

## Configuration

Settings live in `~/.config/klyro/config.json`, validated on every read. State, events and logs live in `~/.local/state/klyro/`. Both follow the XDG variables, and `KLYRO_CONFIG_DIR` and `KLYRO_STATE_DIR` override them.

```bash
klyro config show                                # every setting, defaults included
klyro config set maxWorkingSessions 2
klyro track set owner/repo#123 autoMerge false
klyro role set worker model opus
```

The Settings page changes the same files through the same service, under a lock, and logs every change to `settings.log`.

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

## Build and contribute

The build is a [Zuke](https://github.com/zuke-build/zuke) build in `build.ts`. The `./zuke` launcher needs nothing installed first: it uses Node 26 from `PATH` or downloads a pinned, checksum-verified one.

```bash
./zuke             # full check: audit, typecheck, test, compile, build the web app, smoke-test
./zuke test        # one target and what it depends on
./zuke --list      # every target
```

CI (`.github/workflows/ci.yml`) is generated from `build.ts`; running any target regenerates it, and CI fails when the committed file is stale. It runs the full check on macOS and Ubuntu.

There are no npm scripts. To try the CLI from a checkout, run `./zuke compile` first, then `node dist/bin.js doctor`. The compile step writes `dist/build.json` with the commit it built, which `klyro doctor` and `klyro update` read.

Before you open a pull request:

- Read [AGENTS.md](AGENTS.md) for the architecture, the code map and the rules every change follows, and [SPEC.md](SPEC.md) for what v1 is. A change beyond the spec updates it first.
- Add a changelog entry under [`changes/`](changes/README.md). CI fails a pull request without one.
- Keep `./zuke` green. Tests never call the real GitHub API, and never sleep for real.

## Documentation

| Document | What it covers |
| --- | --- |
| [SPEC.md](SPEC.md) | What v1 is and why: the pipeline, components, data, threat model and build plan. The source of truth for scope. |
| [AGENTS.md](AGENTS.md) | The architecture, the code map, and the conventions for people and agents working on Klyro. |
| [`plugin/rules/KLYRO-RULES.md`](plugin/rules/KLYRO-RULES.md) | The rules every Klyro session starts with. |
| [`api/openapi.json`](api/openapi.json) | The HTTP API, generated from the server's routes and schemas. |
| [`changes/`](changes/README.md) | One changelog entry per pull request, shown on the Updates page. |

## License

Klyro is released under the [MIT License](LICENSE).

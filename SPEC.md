# Klyro specification

Klyro runs Claude Code sessions on your own machine and takes GitHub issues from a brief to a merged pull request. Scripts handle the routine steps. Only the decisions that need you reach you, and they wait in one local decision inbox.

This document records what v1 is and why. It is the source of truth for scope. A change that goes beyond it updates this file first.

## Goals

- One person and their repos on GitHub. No other tracker.
- Written in TypeScript only. No Python, anywhere.
- Mac first. Built so that a Linux box can run it later with one platform adapter (see "Platform layer").
- Cheap to leave running: shell-level waiting and checking, not model calls.

## Non-goals for v1

- Deploys, release sessions, QA sessions, staging review, production checks. A ticket is done when its PR merges.
- Any tracker other than GitHub Issues.
- GitHub Projects v2. Status lives in labels.
- Several Claude organizations, session sync between organizations.
- A user-programmable flow engine. Klyro has one fixed pipeline with per-track switches.
- A browser extension for PR pages.
- Running sessions inside the Claude desktop app.

## Vocabulary

| Term | Meaning |
| --- | --- |
| Track | A parent GitHub issue. Its sub-issues are the track's tickets. |
| Ticket | A sub-issue of a track, keyed `owner/repo#number`. One ticket becomes one PR. |
| Brief | What a ticket must do and how it is checked, kept in the ticket's issue body. |
| Manager | One Claude Code session per track. It writes briefs, answers what it can, and starts workers. |
| Worker | One Claude Code session per ticket. It delivers one PR and works through review findings. |
| Runner | A scheduled job that claims the top ready ticket and starts a worker for it. |
| Clerk | A scheduled job that follows PRs and CI, merges what is green and approved, and wakes managers. |
| Decision inbox | A local page where questions for the owner wait, so no session blocks on chat. |

## GitHub model

- **Track:** a parent issue in any repo the owner can write to. Klyro marks it with the `klyro:track` label.
- **Ticket:** each sub-issue of the track. A ticket may live in a different repo than its parent.
- **Dependencies:** GitHub's native issue dependencies ("blocked by"). A ticket is startable only when every issue that blocks it is closed.
- **Status:** exactly one label from this set on each ticket:

  | Label | Meaning |
  | --- | --- |
  | `klyro:new` | Not yet briefed. |
  | `klyro:ready` | Briefed and startable once unblocked. |
  | `klyro:working` | A worker has claimed it. |
  | `klyro:review` | PR open, waiting on CI or review. |
  | `klyro:held` | Waiting on the owner (decision or hold). |
  | `klyro:done` | PR merged; the issue is closed. |

- **Brief:** a section of the ticket body between `<!-- klyro:brief -->` and `<!-- /klyro:brief -->`, with `## Goal`, `## Acceptance` (a list of checks), `## Scenario` (optional), `## Out of scope` and `## Accepted edge cases`. Text outside the markers is left alone. `klyro brief write` refuses an incomplete brief, and a ticket moves to `klyro:ready` only with a complete one. A later revision is edited in place and needs a note, which Klyro posts as a comment saying what changed.
- **PR link:** the worker's PR body has `Closes owner/repo#number`, so GitHub closes the ticket on merge.

GitHub is the source of truth. Klyro keeps a local cache of each track for speed and for the web UI, and it rebuilds the cache from GitHub when the two disagree.

Rate limits: every GitHub call goes through one client that serialises searches, keeps the last good answer per query, and backs off on rate-limit responses.

## Pipeline

```
new ──brief──▶ ready ──claim──▶ working ──PR──▶ review ──merge──▶ done
                 ▲                                   │
                 └──────────── held ◀────────────────┘
```

1. **Brief.** The manager writes the brief and moves the ticket to `klyro:ready`.
2. **Claim.** The runner picks the top startable `ready` ticket of an active track, while the number of working sessions stays under `max_working_sessions`. It labels the ticket `klyro:working` and starts a worker.
3. **Work.** The worker works in its own git worktree, opens one PR, and works through the AI reviewer's findings. If the brief has a `## Scenario` and the track's `scenario_before_merge` switch is on, a fresh helper runs it before the PR counts as ready.
4. **Review.** The ticket waits on CI and approvals.
5. **Merge.** The clerk squash-merges a PR that is green and approved: not a draft, its checks passed on the head commit, an approval given on the head commit with no request for changes standing, and GitHub's merge state clean. It counts only PRs the owner's GitHub login opened, and only approvals from reviewers with write access other than the author. It merges only a PR that closes one ticket, only into the repo's default branch, and only after the PR has stayed ready on one head for two minutes. The merge names the head commit, so a later push makes GitHub refuse it. The clerk never updates a branch that is behind; the worker does. On a track with `auto_merge` off, or a ticket labelled `klyro:ask-before-merge`, it asks the owner in the decision inbox first.
6. **Done.** GitHub closes the ticket on merge. The clerk labels it `klyro:done` and tells the manager.

Events go to the track's manager (see "Components"): `claimed`, `claim-failed`, `pr-opened`, `ci-failed`, `changes-requested`, `conflicts`, `merge-needs-approval`, `merge-blocked`, `merge-failed`, `merged`, `pr-closed`, `worker-gone` and `ready-low`. Each is sent once per cause; one about a PR's head is sent again after a new push. A held merge is asked in the decision inbox as a question about the PR at its current head; a new push withdraws it and asks again. On a track with `require_signature` on, only a passkey-signed "merge" answer releases it. Where it is off, a plain answer or `klyro ticket approve-merge owner/repo#n` does.

### Per-track switches

Stored on the track and editable in the Settings view.

| Switch | Default | Effect |
| --- | --- | --- |
| `auto_merge` | `false` | Merge green and approved PRs without asking. |
| `require_signature` | `true` | An "ask me first" answer needs a passkey signature. |
| `scenario_before_merge` | `false` | Run the brief's scenario before the PR counts as ready. |
| `paused` | `false` | The runner claims nothing on this track. |
| `ready_floor` | `2` | The clerk wakes the manager when fewer startable tickets remain. |

## Components

| Component | Runs as | Job |
| --- | --- | --- |
| `klyro` CLI | on demand | One binary with subcommands for every job: `track`, `ticket`, `runner`, `clerk`, `inbox`, `settings`, `status`, `install`, `doctor`. |
| Runner | scheduled, every 15 minutes | A gate step first checks for a startable ticket without a model call. With none, it exits. |
| Clerk | scheduled, every 10 minutes | Follows PRs and CI, merges, keeps the ready floor, writes events for managers. |
| Sessions | `claude` CLI under tmux | Managers and workers are terminal sessions that Klyro starts, messages, and stops. |
| Event bus | files under the state directory | The clerk appends events; a manager waits on them with a cheap blocking wait instead of polling with model calls. |
| Web server | scheduled, kept alive (`klyro inbox serve`) | Serves the web UI and its JSON API on the loopback addresses as `http://localhost:<inbox.port>` (6767). |
| Claude Code plugin | inside each session | `plugin/` in this repo, loaded with `--plugin-dir` (setting `sessions.plugin`). The rules each session starts with, the `klyro:manager`, `klyro:worker`, `klyro:brief` and `klyro:klyro` skills, a `klyro` command on the session's PATH, and a guard that refuses merges, approvals, force-pushes and pushes to the default branch (and, for a worker, edits to its brief or labels). The `klyro:decision-brief` skill says how to ask the owner. Phase 8 adds hooks for away mode and question discipline. |

### Decision inbox

A session that needs the owner posts a decision instead of asking in chat:

- what it checked, each fact with its source;
- two or three concrete options, each with what happens and an example;
- its recommendation first, with the evidence that decides it;
- for decisions marked important, a fresh agent that never saw the recommendation picks too, and both picks are shown.

The session keeps working on other things and picks up the answer when it arrives. Answers that approve a risky action are signed with a passkey (WebAuthn). On a Mac the passkey prompt is Touch ID; on another machine the owner signs from a laptop or phone browser.

- A session posts with `klyro decision post`, waits with `klyro decision wait <id>`, and the track's manager also gets a `decision-answered` event. It acts only on an answer `klyro decision verify` accepts, then records `klyro decision acted`, which freezes the answer.
- An `askFirst` decision (merge, production, delete-data, message-people, loosen-access, breaking-changes) needs a signed answer while the track's `require_signature` is on. The challenge is a random nonce followed by a hash of the decision's digest and the chosen answer, so the signature covers that exact question and option. Challenges are single-use and expire after two minutes. `verify` checks the signature again from the files, so an answer or question changed after signing no longer counts.
- The blind pick runs `claude -p` with no tools, MCP servers, skills or saved session. It gets the question, evidence and options in id order, never the recommendation.
- The page accepts requests only for the Host `localhost`, `127.0.0.1` or `[::1]` on its port. Every API call needs an `X-Klyro: 1` header, and every POST needs the page's own origin and a JSON body. Content Security Policy and no-framing headers are always sent.
- The first passkey is registered on the page; replacing it starts with `klyro passkey remove` in a terminal.

### Web UI

React and Vite, served by the web server. The app lives in `web/`; `./zuke ui` builds it into `dist/ui`, and the server serves that folder. Its addresses are `/now`, `/decisions` (also `/inbox`), `/shipped` and `/settings`.

- **Now:** what needs the owner, each track's tickets in columns by status, working sessions, and the health checks (setup, scheduled jobs, listening managers). A track is read from GitHub at most once a minute, and the setup checks run at most every five minutes, unless the owner presses Refresh.
- **Decisions:** the inbox.
- **Shipped:** tickets merged in the last 7 days, by day in the owner's time zone, from the clerk's `merged` events.
- **Settings:** track switches, away hours, time zone, session limits, models and effort per role. Each change shows the CLI command it runs, before and after saving. The page and the CLI change settings through one service: it takes a lock on the file it changes and appends one line per change to `settings.log`. Turning a track's passkey requirement off, or its merges on without asking, asks once more.

### Remote access

Off by default. When on, a second listener binds only the machine's Tailscale address and admits only the Tailscale login recorded at setup. Phone and other devices get the inbox and the session list. When Klyro runs on a headless box, this is how the owner reaches the full web UI. Nothing ever binds to a public or LAN address.

### Away and night mode

Within the owner's away hours, the runner and the clerk keep starting and merging work, and sessions route every question to the inbox instead of chat.

### Self-improvement loop

- Every session appends what failed and why to `friction.log`.
- A daily triage session groups entries by cause and fixes each one. A fix to Klyro itself goes to this repo as a PR; one it cannot make becomes an issue.
- A weekly scorecard reports throughput, time per stage, and any fix that did not hold.

### Snapshots

A daily job writes `klyro-snapshot-<YYYY-MM-DD>.tar.gz` of the state directory to a folder outside the install, keeps 14 days, and the Now view warns when the newest is over 2 days old.

## Platform layer

Everything that differs between macOS and Linux sits behind `src/platform/`. The rest of the code never calls an OS-specific tool directly.

| Concern | macOS | Linux (later) |
| --- | --- | --- |
| Scheduled jobs | launchd agents | systemd user timers and services |
| Keeping awake while working | `caffeinate -i` | `systemd-inhibit` |
| Paths | XDG layout on both: `~/.config/klyro`, `~/.local/state/klyro` | same |
| Signing | WebAuthn passkeys on both | same |
| Sessions | `claude` CLI under tmux on both | same |

`klyro install` writes the units for the platform it runs on. `klyro doctor` checks them.

## Data and state

- Config: `~/.config/klyro/config.json`, validated against a schema on every read.
- State, events, logs and the local cache: `~/.local/state/klyro/`.
- Config and `tracks.json` are changed under a lock, so the web page and the CLI never overwrite each other's change.
- Sessions: `sessions.json` in the state directory lists the sessions Klyro started. They run on Klyro's own tmux server (`tmux -L klyro`). Each repo is cloned once under `repos/<owner>/<repo>`, apart from any checkout the owner works in. Each worker gets a worktree under `worktrees/<owner>/<repo>/<n>` on branch `klyro/<n>`. Stopping a worker removes its worktree, unless it has uncommitted changes, and keeps the branch.
- Claude Code asks once per repo whether to trust a new folder. Klyro never answers that prompt: it shows the session as `needs-trust` and sends nothing until the owner has answered.
- Events: `events/<owner>__<repo>__<n>.jsonl`, one JSON object per line with an id that counts up. A manager runs `klyro events wait <track>`, which blocks without model calls until an event past its acknowledged cursor arrives, and `klyro events ack <track> <id>` once it has handled them. The log keeps at least the newest 1000 events; `wait` says how many a slow reader missed.
- Settings changes: `settings.log`, one JSON line per change with its time, where it came from (page or CLI) and the command.
- Decisions: `decisions/<id>.json`, one file per decision, changed under one lock and written atomically. The passkey: `passkey.json` (public key and sign counter only).
- `clerk.json` holds what the clerk remembers between runs: events already sent, settle and blocked timers, and merge approvals. Losing it repeats some events, and a ticket the clerk held for a merge approval stays held until the owner sets it back to `klyro:review`.
- None of it lives in the repo. The repo holds code, playbooks, templates and the plugin.

## Threat model

Klyro runs on the owner's own machine, and every session on it is trusted. Findings that need a hostile local process or a hand-forged state file are out of scope. In scope: secrets in the repo or logs, file and network permissions, and anything reachable from outside the machine, including input from GitHub.

## Engineering rules

- TypeScript strict mode, Node 26 or newer, ES modules.
- Octokit for GitHub (GraphQL for sub-issues and dependencies, REST where simpler).
- Vitest for tests. No test calls the real GitHub API or the owner's account; a fake client covers it.
- No real sleeps in tests; use a fake clock.
- One package, one `klyro` binary.
- The whole build runs through Zuke (`build.ts`, run with `./zuke`). CI is generated from the build and runs the same full check on macOS and Ubuntu. There are no npm scripts.

## Build plan

Each phase ends with something that works end to end on a real repo.

1. **Skeleton.** Repo setup, config and paths, the GitHub client with rate-limit handling, the platform layer with launchd, `klyro doctor`.
2. **Tracks and tickets.** Read a track and its sub-issues, labels as status, dependencies, the local cache. `klyro track` and `klyro ticket` commands.
3. **Sessions.** Start, message, list and stop `claude` sessions under tmux. Worktree per worker.
4. **Runner and clerk.** Gate, claim, start a worker; follow PRs and CI, merge, events, ready floor.
5. **Manager and worker playbooks.** The plugin, rules, skills and hooks; briefs in issue bodies.
6. **Decision inbox.** Posting, answering, passkey signing, the second blind pick.
7. **Web UI.** Now, Decisions, Shipped, Settings.
8. **Extras.** Away and night mode, remote access over Tailscale, self-improvement loop, snapshots.
9. **Linux.** systemd adapter and install path.

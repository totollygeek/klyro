# Klyro: context for agents and reviewers

Klyro runs Claude Code sessions on the owner's own machine and takes GitHub issues from a brief to a merged pull request. [README.md](README.md) says how to install and use it. [SPEC.md](SPEC.md) is the source of truth for scope: a change that goes beyond it updates SPEC.md first.

- Build and test only through Zuke: `./zuke` runs the full check CI runs. There are no npm scripts.
- Pin new dependencies to an exact version published more than about 7 days ago.
- Every pull request adds a changelog entry, `changes/<branch-name>.md`, written for the owner: [changes/README.md](changes/README.md) has the format. The `changelog` target fails a pull request without one, and the owner reads the entries on the Updates page before updating.

## What Klyro is

- One person, their repos on GitHub, and their own Mac or Linux box. Nothing is hosted and no other service calls Klyro, except the owner's own devices over Tailscale when remote access is on.
- GitHub Issues is the only tracker. A **track** is a parent issue labelled `klyro:track`; its sub-issues are **tickets**, keyed `owner/repo#number`, and a ticket's status is one `klyro:*` label. A ticket's **brief** is the `<!-- klyro:brief -->` section of its issue body. One ticket becomes one PR.
- One fixed pipeline with per-track switches, not a flow engine. SPEC.md's "Non-goals for v1" lists what is left out on purpose: deploys, release and QA sessions, other trackers, Projects v2, several Claude organizations.
- Written in TypeScript only. No Python, anywhere.

## Architecture

```mermaid
flowchart LR
  subgraph GitHub
    T["Track issue + ticket sub-issues<br/>labels = status"]
    PR["Pull requests, CI, reviews"]
  end
  subgraph Jobs["Scheduled jobs (launchd / systemd)"]
    R["runner · 15 min"]
    C["clerk · 10 min<br/>+ janitor, at most hourly"]
    D["daily · hourly<br/>snapshot, triage, scorecard"]
    S["inbox serve · kept alive<br/>web app + API"]
  end
  subgraph Sessions["Claude Code under tmux -L klyro"]
    M["manager · one per track"]
    W["worker · one per ticket<br/>own worktree, sandboxed"]
  end
  State[("~/.local/state/klyro<br/>events, decisions, sessions, clerk.json")]
  R -->|claims ready ticket, starts| W
  W -->|klyro worker push, gh pr create| PR
  C -->|reads, merges| PR
  C -->|appends events| State
  M -->|klyro events wait| State
  M -->|writes briefs, labels| T
  M & W -->|klyro decision post| State
  S -->|serves decisions, owner answers| State
```

- **Code decides, models judge.** The runner, the clerk, the janitor, the daily job and the web server are plain code and make no model calls. Model work happens only inside sessions: the manager, the workers, the daily triage, and the helper agents they start.
- **Sessions never wait on chat.** A manager blocks on its track's event file (`klyro events wait`) without model calls. A question for the owner becomes a decision in the inbox; the session keeps working on what does not depend on it.
- **Only the clerk merges.** No session merges, enables auto-merge, approves its own work or sets a commit status by hand; the plugin's guard refuses each. The clerk merges a PR once its checks pass, someone other than its author approved the head, it settled, and the track's switches allow it.
- **One CLI.** `src/bin.ts` is the `klyro` binary. The hook commands the plugin runs on every tool call (`klyro hook guard-*` and the activity hooks) load only what they need; everything else loads the commander program in `src/cli.ts`.
- **One context.** `src/context.ts` builds every service from `ContextDeps` (paths, clock, process runner, environment), and commands and the web server get their services from it. Tests build the same services from fakes.

### The ticket pipeline

1. The owner runs a parent issue as a track (`klyro track add`) and starts its manager.
2. The manager writes each ticket's brief. Before a ticket moves from `klyro:new` to `klyro:ready`, the `klyro-premise-checker` helper checks the brief's claims about the code and the `klyro-brief-reviewer` helper reviews it. `klyro brief write --reviewed` stores the review's hash in the brief, and a ready brief counts only while the owner was its last editor.
3. The runner claims the top startable ticket of each active track (`klyro:working`) and starts a worker in `worktrees/<owner>/<repo>/<n>` (owner and repo lowercased) on branch `klyro/<n>`.
4. The worker delivers one PR with `Closes owner/repo#n`, pushes with `klyro worker push`, runs the quality gate (`klyro check scan`, the `klyro-security-reviewer` and `klyro-code-reviewer` helpers, `klyro check report`), and moves the ticket to `klyro:review`.
5. The clerk follows the PR, writes events (`pr-opened`, `ci-failed`, `changes-requested`, `merged` and the rest in SPEC.md "Pipeline") for the manager, asks the owner where a switch says so, and merges. After a run, at most once an hour (`janitor.intervalMinutes`), it runs the janitor.

## Repository map

| Path | What lives there |
| --- | --- |
| `src/bin.ts`, `src/cli.ts` | The `klyro` entry point and the commander program. |
| `src/commands/` | One file per command group: `tracks` (and `ticket`), `briefs` (and `hook`), `sessions` (and `worker`), `pipeline` (runner, clerk, events), `decisions` (decision, inbox, passkey), `checks` (quality gate), `roles`, `remote`, `janitor`, `extras` (away, snapshot, friction, triage, scorecard, daily). One exception: `admin.ts` registers no command; it builds the admin pages' service for `klyro inbox serve`. |
| `src/refusal.ts` | `Refusal` and `InvalidRequest`: errors the CLI prints and the server answers with 409 and 400. |
| `src/context.ts` | Builds services from `ContextDeps`; the one place commands and the server get them. |
| `src/config.ts`, `src/settings.ts`, `src/paths.ts` | The zod config schema, the settings service the CLI and the page share (lock and `settings.log`), and the XDG paths. |
| `src/github/` | Octokit client: issues and sub-issues (GraphQL), pulls, branch protection, the search cache and its rate spacing, `gh auth token`. |
| `src/tracks/`, `src/tickets/` | The track registry (`tracks.json`) and service; ticket refs, statuses, briefs and their review hash. |
| `src/pipeline/` | The runner, the clerk, `clerk.json` state, and dependency checks on PR heads; `actions.ts` holds the runner and clerk runs, merge approval and status moves that the CLI and the page share. |
| `src/sessions/` | Starting, messaging and stopping sessions under tmux; worktrees; the session registry and activity watch; the per-session settings file and sandbox (`sandbox.ts`); git that runs outside the sandbox safely (`safe-git.ts`). |
| `src/plugin/` | The code behind the plugin's hooks: the guard (`hooks.ts`, `guard-hook.ts`) and activity records. |
| `src/decisions/` | The decision store and inbox, the blind pick, local and remote passkeys (WebAuthn). |
| `src/events/` | The per-track event bus (`events/*.jsonl`) with counted ids, wait and ack. |
| `src/quality/` | The quality gate's scanners (gitleaks, osv-scanner, semgrep) and the report that sets `klyro/security` and `klyro/review`. |
| `src/janitor/` | Cleanup of worktrees, finished branches, session files and Klyro's Docker resources. |
| `src/remote/` | Tailscale: `tailscale serve` routes Klyro added, request checks, `whois`; `admin.ts` holds remote setup, off and enroll, shared by the CLI and the page. |
| `src/web/` | The HTTP server, the API route table and zod schemas (`api.ts`, `schemas.ts`, `schemas-admin.ts`), the views' data (`views.ts`), the admin pages' service (`admin.ts`), the owner's actions on the page (`actions.ts`), the types and texts the server and the React app share (`shared-actions.ts`, `shared-admin.ts`), the event stream (`feed.ts`), the remote listener (`remote.ts`). |
| `src/platform/` | Everything OS-specific: launchd, systemd, keep-awake, detached starts. Nothing outside it calls an OS tool directly. |
| `src/setup/` | The `./zuke setup` wizard: its steps (`wizard.ts`), the terminal hand-over to the programs it runs (`terminal.ts`), and its entry point (`main.ts`). It is a build target, not a `klyro` command. |
| `src/install.ts`, `src/update.ts`, `src/updates.ts`, `src/doctor.ts` | Scheduled jobs, the self-update, the Updates page data, and the health checks. |
| `src/away.ts`, `src/friction.ts`, `src/scorecard.ts`, `src/snapshot.ts`, `src/triage-cost.ts`, `src/roles.ts` | Away mode, the friction log, the weekly scorecard, daily snapshots, triage cost, and per-role settings and prompt additions. |
| `web/` | The React and Vite app (Now, Decisions, Sessions, Shipped, Settings with its Roles, All settings, Passkey and Remote access sections, Updates, Health, Improve; Decisions and Sessions over Tailscale), built into `dist/ui`. The owner's actions are in `web/src/`: the route each one calls in `run-action.ts`, the dialog in `action-dialog.tsx`, what it asks per action in `action-specs.tsx` and the button in `action-button.tsx`; the track and ticket controls on Now are in `web/src/views/now/`. The live event stream is in `web/src/live.ts`. |
| `plugin/` | The Claude Code plugin every session loads: `rules/KLYRO-RULES.md`, the skills (`manager`, `worker`, `brief`, `decision-brief`, `triage`, `klyro`), the helper agents in `agents/`, `hooks/hooks.json` and the `bin/klyro` shim. |
| `api/openapi.json` | The API's OpenAPI 3.1 document, generated by `./zuke openapi`; a test fails while it is stale. |
| `test/` | Vitest suites, with `fake-github.ts`, a soft WebAuthn authenticator and shared helpers. |
| `changes/` | One changelog entry per PR. |
| `docs/assets/` | The logo (light and dark) and the mascot, used by the README. |
| `build.ts`, `zuke`, `zuke.json` | The Zuke build, its launcher, and the generated `.github/workflows/ci.yml`. |

## State on disk

None of it lives in the repo. SPEC.md "Data and state" lists every file; the ones a change most often touches:

- `~/.config/klyro/config.json` (schema in `src/config.ts`), `tracks.json`, and `prompts/<role>.md`.
- `~/.local/state/klyro/`: `events/`, `decisions/`, `sessions.json` and `sessions/<name>/`, `clerk.json`, `passkey.json`, `remote-*.json`, `repos/` (one clone per repo) and `worktrees/`, `friction.log`, `janitor.json`, `logs/`.
- Config and `tracks.json` change under a lock, and decisions under one lock with atomic writes. A new state file gets the same care, and an owner-only mode where it holds anything sensitive.

## Security model

SPEC.md "Threat model" and "Session sandbox" are the reference. In short:

- The owner's machine and every session on it are trusted. A finding that needs a hostile local process or a hand-forged state file is out of scope.
- In scope: secrets in the repo or logs, file and network permissions, anything reachable from outside the machine (the Tailscale listener, input from GitHub), and a session that follows instructions injected through GitHub text.
- Workers run in Claude Code's Bash sandbox, writing only their worktree, the temp folder and named package caches, and reaching only GitHub and the package registries. Deny rules keep credentials and Klyro's own state out of every session's reach.
- A command that runs outside a worker's sandbox is named by its subcommand in `EXCLUDED_COMMANDS` (`src/sessions/sandbox.ts`), never as a whole program. Git never runs unsandboxed on the model's command line: Klyro's own git calls name the git folder and work tree, turn off hooks, fsmonitor and filters, and check the clone before every call (`src/sessions/safe-git.ts`).
- The guard hooks fail open, so the sandbox and deny rules are the boundary and the guard is a seatbelt. A change that widens what a session can reach updates SPEC.md and the guard's tests in the same PR.
- The local web server answers only for `localhost` on the loopback; the Tailscale listener answers only requests that arrive through `tailscale serve` from the owner's own login. Every API call needs `X-Klyro: 1`, and every POST a JSON body and, if it sends an Origin, its own. Risky answers, remote settings changes, and changes on the local page that weaken a safety check need a passkey signature over the exact question or action.

## Design

- The web app uses Klyro's own small stylesheet, `web/src/styles.css`: CSS variables for colour (`--bg`, `--panel`, `--text`, `--muted`, `--accent` and the `--good`, `--warn` and `--bad` pairs), a light and a dark set picked by `prefers-color-scheme`, the system font and a monospace stack. No component library and no CSS framework: add a variable before a new hard-coded colour.
- Each settings change on the page shows the CLI command it runs, before and after saving. The page and the CLI change settings through one service, so they never drift.
- Off the Mac, the React app shows only Decisions and Sessions; the mobile client is a Flutter app built on `/api/v1` and its OpenAPI document. A new API route declares its remote rule (served, read-only, signed, or local-only) in the route table.
- Brand assets live in `docs/assets/`: `logo.png` (dark mark, for light backgrounds), `logo-dark.png` (light mark, for dark backgrounds) and `mascot.png`, the Klyro bee. The README picks the logo by colour scheme with a `<picture>` element.

## Writing code here

- TypeScript strict mode (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), Node 26 or newer, ES modules with `.js` import suffixes.
- Run programs through the injected `Runner` (`src/exec.ts`), without a shell. Take the clock from `Clock` (`src/clock.ts`), never `Date.now()` in logic a test covers.
- Validate everything read from disk or the network with zod, and fail with a message that says what to fix.
- Text Klyro writes for the owner is plain and short: what happened and what to do next.
- Keep the code OS-neutral outside `src/platform/`.

## Tests

- Vitest, run by `./zuke test` (happy-dom for the web app's tests). The full check runs on macOS and Ubuntu in CI.
- No test calls the real GitHub API or the owner's account: `test/fake-github.ts` stands in for it.
- No real sleeps: use a fake clock or an event. No real servers or subprocesses only to check how arguments are wired.
- Build a git repo once per suite where the tests can share it, not once per test.
- A security rule (a deny rule, a guard pattern, a sandbox path) gets a test that proves it refuses, not only one that it allows.

## Pull requests

- One change per PR, with its changelog entry. The PR body says what changed and why, what was reviewed, the findings declined or deferred with their reason, and what was not verified on a real machine (real Claude Code, Docker, Tailscale, a phone).
- A change of scope, behaviour or a security boundary updates SPEC.md in the same PR.
- Keep `./zuke` green before pushing; CI runs the same check.
- Every push to a PR starts an AI review that approves the PR or requests changes, so batch the fixes for a review's findings into one push. Comment `@totollybot review` only when there is nothing to push: after answering findings without a code change, or when the review failed to run. After a push it would cancel the review already running and pay for a second one.

## Token cost

Klyro should be lean, efficient and fast: every model token it spends must bring value. All sessions count against the owner's usage limit: managers, workers, the daily triage, and any model step a job starts. A token spent while nothing happens, or on work code could do, is lost to real work.

- Code decides when a model runs: an event, a new input or a threshold, never a clock alone. Anything code can compute, count, match or group, code does.
- A model step that runs on a schedule or repeats (a scheduled job that starts a model, a polling loop) states:
  - its threshold: the new input it needs before it calls a model;
  - its cost report: what it spent against what it found;
  - its stop rule: when its model part turns off because it brought no merged fix or acted-on finding.
  An empty run spends no model tokens.
- Scope narrows the cost; the model does not. Give a model step only the input it needs, never whole files or histories "for context". Pick a smaller model or a lower effort only where it shows no loss in quality.

A reviewer flags a change that:
- calls a model on a timer, or polls through a model;
- calls a model with no new input to act on, or where code would give the same answer;
- adds or changes a scheduled or repeating model step without a threshold, a cost report or a stop rule;
- loads a large always-read file (rules, skills, playbook) with text that only some runs need, where a file read on demand would do.

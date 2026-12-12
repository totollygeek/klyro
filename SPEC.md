# Klyro specification

Klyro runs Claude Code sessions on your own machine and takes GitHub issues from a brief to a merged pull request. Scripts handle the routine steps. Only the decisions that need you reach you, and they wait in one local decision inbox.

This document records what v1 is and why. It is the source of truth for scope. A change that goes beyond it updates this file first.

## Goals

- One person and their repos on GitHub. No other tracker.
- Written in TypeScript only. No Python, anywhere.
- Runs on macOS or on a Linux box, through one platform adapter (see "Platform layer").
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

- **Brief:** a section of the ticket body between `<!-- klyro:brief -->` and `<!-- /klyro:brief -->`, with `## Goal`, `## Acceptance` (a list of checks), `## Scenario` (optional), `## Security`, `## Out of scope` and `## Accepted edge cases`. Text outside the markers is left alone. `## Security` names, as `- <topic>: …` items, the change's inputs and who controls them, trust boundaries crossed, secrets or credentials touched, authorization (who may do what), data at risk, and the threats it must hold against; a change with no security surface writes `None: <reason>` or `N/A: <reason>`, and a bare "None" or "N/A", or one without the colon, is refused; so are items left with the template's text. `klyro brief write` refuses an incomplete brief, and acceptance items that are obviously not checkable: a single word without code, or vague wording ("works well", "is fast", "is secure") with nothing observable. A brief written before `## Security` existed stays readable for the runner, the clerk and workers; its next write, or readying it, needs the section. A later revision is edited in place and needs a note, which Klyro posts as a comment saying what changed.
- **Brief review:** before a ticket moves from `klyro:new` to `klyro:ready`, the manager checks the brief's factual claims about the code with the `klyro-premise-checker` helper and reviews it with the `klyro-brief-reviewer` helper, both read-only Opus agents it starts on a new brief or a revision with only the claims, or the brief, the ticket and the line ranges it names. It records the result in a JSON file (each claim's verdict, each finding fixed or declined with a reason) that names the sha256 of the ticket's ref and the brief as resolved (`klyro brief hash <ticket>`), so a reviewed block copied to another issue does not match there. `klyro brief write --reviewed <file>` validates the record, refuses it when the brief text differs, and keeps the hash as a `<!-- klyro:reviewed sha256=… -->` line inside the brief block, so it survives a fresh install and goes stale when the brief changes. Anyone who can edit the issue can recompute that hash, so a brief counts as reviewed only when the issue body's last editor (GitHub's `editor`, which must match the newest of the issue's `userContentEdits`; the author when `lastEditedAt` is null because nobody edited the body) is the owner, whose token Klyro writes with; it is read in the same GraphQL request as the body, and an unknown login counts as not reviewed. A worker's `klyro brief show` refuses a brief that changed after its review or that someone else edited, and tells it to ask its manager. `--ready`, `klyro ticket status <ticket> ready` on a new ticket, and a revision of a ready ticket need a current review. The record itself stays in the manager's folder: review findings can describe weaknesses and are not posted to the issue.
- **PR link:** the worker's PR body has `Closes owner/repo#number`, so GitHub closes the ticket on merge.

GitHub is the source of truth. Klyro keeps a local cache of each track for speed and for the web UI, and it rebuilds the cache from GitHub when the two disagree.

Rate limits: every GitHub call goes through one client that serialises searches, keeps the last good answer per query, and backs off on rate-limit responses.

## Pipeline

```
new ──brief──▶ ready ──claim──▶ working ──PR──▶ review ──merge──▶ done
                 ▲                                   │
                 └──────────── held ◀────────────────┘
```

1. **Brief.** The manager writes the brief, checks its facts and reviews it with the two helpers (see "Brief review"), fixes or declines each finding, and moves the ticket to `klyro:ready` with the review record.
2. **Claim.** The runner picks the top startable `ready` ticket of an active track whose brief is complete and, with `require_brief_review` on, reviewed as it stands (a ready label set by hand or a brief edited after its review is skipped), while the number of working sessions stays under `max_working_sessions`. It labels the ticket `klyro:working` and starts a worker. `klyro runner --ticket <issue>` (the page's Start worker on a ready ticket) claims that one ticket now, with the same checks, and says which one refused it.
3. **Work.** The worker works in its own git worktree, opens one PR, and works through the AI reviewer's findings. If the brief has a `## Scenario` and the track's `scenario_before_merge` switch is on, a fresh helper runs it before the PR counts as ready. On a track with `quality_gate` on, the worker passes the quality gate (see "Quality gate") before it marks the PR ready.
4. **Review.** The ticket waits on CI and approvals.
5. **Merge.** The clerk squash-merges a PR that is green and approved: not a draft, its checks passed on the head commit, an approval given on the head commit with no request for changes standing, GitHub's merge state clean, and, on a track with `quality_gate` on, the `klyro/security` and `klyro/review` commit statuses passed on the head and set by the owner's own login. It counts only PRs the owner's GitHub login opened, and only approvals from reviewers with write access other than the author. It merges only a PR that closes one ticket, only into the repo's default branch, and only after the PR has stayed ready on one head for two minutes. The merge names the head commit, so a later push makes GitHub refuse it. The clerk never updates a branch that is behind; the worker does. On a track with `auto_merge` off, a ticket labelled `klyro:ask-before-merge`, or (with `hold_new_dependencies` on) a PR whose head adds or changes a dependency, it asks the owner in the decision inbox first. Dependencies are read once per head from the PR's files and patches: `package.json` dependency sections (inline ones too) and `scripts`, every `package-lock.json` entry whose version, `resolved` or `integrity` changes (nested ones too, and a `resolved` host other than the npm and Yarn registries), `requirements*.txt`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `Gemfile` and workflow `uses:` lines. Any change to another lockfile (`yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `Cargo.lock`, `Gemfile.lock`, `poetry.lock`, `uv.lock`, `Pipfile.lock`, `go.sum`, `composer.lock`) or to registry config (`.npmrc`, `.yarnrc`, `.yarnrc.yml`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `bunfig.toml`) counts as "changed, check by hand". A manifest whose diff GitHub does not send counts as changed, and the question lists each package and version, up to 50 lines and how many more.
6. **Done.** GitHub closes the ticket on merge. The clerk labels it `klyro:done` and tells the manager.

Events go to the track's manager (see "Components"): `claimed`, `claim-failed`, `pr-opened`, `ci-failed`, `changes-requested`, `conflicts`, `merge-needs-approval`, `merge-blocked`, `merge-failed`, `merged`, `pr-closed`, `worker-gone`, `ready-low`, `decision-answered`, `brief-not-reviewed` (the runner skipped a ready ticket whose brief is not reviewed as it stands; once per ticket and brief text), `quality-gate-missing` (a ready, green PR whose head lacks a passed `klyro/security` or `klyro/review` status), `worktree-kept` (see "Janitor"), and the session watch's `worker-question`, `worker-waiting`, `worker-idle` and `worker-quiet` (see "Session watch"). Each is sent once per cause; one about a PR's head is sent again after a new push. A held merge is asked in the decision inbox as a question about the PR at its current head; a new push withdraws it and asks again. On a track with `require_signature` on, only a passkey-signed "merge" answer releases it. Where it is off, a plain answer or `klyro ticket approve-merge owner/repo#n` does.

### Session watch

No worker may sit stuck while the portal shows it as working. Code watches every session; no model runs for it.

- **Activity.** The plugin's hooks record each session's last step in `sessions/<session>/activity.json`: SessionStart (with the transcript's path), UserPromptSubmit, Notification (a permission prompt, an idle prompt, a question dialog), AskUserQuestion, Stop and SessionEnd. Liveness between hooks is the newest write to the transcript or to its subagents' transcripts, and a change of the screen since Klyro last looked (a digest without the status line, digits and spinner glyphs, kept in `sessions/<session>/screen.json`); no activity hook runs on every tool call. A worker's open question stays on its record until a typed message answers it.
- **State.** From tmux, the screen, that record and the transcript's age, each session is `working`, `waiting-permission` (only while the screen shows the menu), `waiting-input`, `waiting-manager`, `idle` (its turn ended), `quiet` (no write and no screen change for 10 minutes with no turn end), `needs-trust`, `exited` or `gone`. A record counts while it is no more than 15 seconds older than the transcript's last write. `klyro session list`, the Now page and the Sessions page show it with how long it has lasted.
- **Workers ask through code.** `klyro worker ask "<question>"`, run only inside a worker session, appends a `worker-question` event to the track's events and records the worker as waiting on its manager. A worker's `AskUserQuestion` is always refused with that instruction: the owner never answers a worker in its chat. The manager answers with `klyro session send`.
- **Reports.** Each clerk run checks every worker session, with each ticket's status as last read from GitHub (kept in `clerk.json`), so it runs even when GitHub cannot be reached. One that has waited on a prompt, ended its turn while its ticket is still `working` and has no PR whose checks are running, or gone quiet, for at least 2 minutes, gets one `worker-waiting`, `worker-idle` or `worker-quiet` event per cause (the session and the time the state began). The manager clears a menu with `klyro session choose <session> <n>`, which presses that option's digit only while the screen shows a menu listing it, and never on the folder-trust prompt.
- **Escalation.** When the cause still stands 20 minutes after the event (for a question, after it was asked), or the track's manager is not running or itself waits on a prompt (a quiet manager still counts as listening: its events wait for it, and its health check warns the owner), the clerk raises it to the owner: it shows in the Now page's "Needs you" with what to do, for as long as the worker stays in that state. A manager or the triage session that waits on a prompt or went quiet shows there at once.
- Stuck workers still hold their working slot: they own a ticket, and the runner does not start another worker on top of them.

### Quality gate

No PR merges on a track with `quality_gate` on until its head passed Klyro's own security gate and code review, each recorded on the PR. GitHub's external AI reviewer still reviews too; this does not replace it.

- **Scan (code only).** `klyro check scan`, run in the worker's worktree, scans what the branch changes since its merge-base with the base branch: gitleaks over those commits (secrets; their values are never stored), osv-scanner over the lockfiles the diff touches (known-vulnerable dependencies), and semgrep (`qualityGate.semgrepConfig`, default `p/default`, metrics off) over the changed files, keeping findings on changed lines. Each runs through the Runner with a timeout. Results share one shape (tool, rule, severity, file, line, message) and are kept in `checks/<owner>__<repo>/<head>.json`. A scanner that is not installed or fails is recorded so, never as a pass. `klyro doctor` warns which are missing, with install hints.
- **Reviews (model).** The worker starts two plugin helpers on Opus with only Read, Grep and Glob (no shell, since they read text others wrote), `klyro-security-reviewer` and `klyro-code-reviewer`. Each gets only a file holding the diff, and the brief, and treats all repo and issue text as data. Security checks authn and authz, injection, secrets, input validation, SSRF, deserialization, crypto, permissions, dependency changes, sensitive logging and the brief's security notes. Code review hunts correctness bugs and checks that each `## Acceptance` item has a test that fails without the change, flagging weak tests. A fresh helper of the same type then verifies each finding; only confirmed and plausible ones are kept.
- **Record.** `klyro check report --kind security|review --file <findings.json>` validates the file: every finding has a disposition, `fixed` (with a commit in the head), `declined` (with a reason), `deferred` (with a reason and a follow-up issue) or, only and always for a gitleaks finding, `rotated` (with where the secret was revoked). It writes the findings into the PR body's `## Security and review` section, between Klyro's markers, and sets the `klyro/security` or `klyro/review` commit status on the head: success only when all is settled and, for security, the head was scanned from the PR's merge-base with its base branch (or earlier) on a clean worktree, no high or critical scanner finding is unrecorded, and no scanner in `qualityGate.requiredScanners` (default `gitleaks`) is missing. An optional scanner that is missing is written in the status and the body as a gap. A diff that changes a scanner's config or ignore file, or adds a `gitleaks:allow` or `nosemgrep` suppression, is itself a high finding that needs a disposition. A scanner whose output is missing or names files it could not scan counts as failed. Sessions never set these statuses by hand: the guard refuses `gh api …/statuses/` and the same call through curl, wget or httpie.
- **The clerk** counts a status only when the owner's login set it, and tells the manager once per head with `quality-gate-missing` while CI is green and a status has not passed, but only once the worker is not running or has ended its turn, or the head has waited 20 minutes, so a push the worker is still checking wakes no one.
- **New heads.** A push leaves the statuses on the old head. The worker scans again and reports again. The reviewers run again only when a commit since the reviewed head (merged base-branch commits aside; a merge counts by its conflict resolution) deletes a test or changes a file that is not a test, other than a named fix commit touching only its findings' files. After a rebase, the PR's files whose content changed since the reviewed head need review; `klyro check report` checks this from git and says which commit needs review. They then read only that change.
- **Token cost** (AGENTS.md "Token cost"). Threshold: the reviewers run only for a PR head whose non-test change no helper has read, never on a timer; the scans and every check around them are code. Cost report: each PR records what each review found and what became of it in its `## Security and review` section; the helpers' spend is part of the worker's session. Stop rule: it is not a scheduled step, so it ends with the PR; the owner turns it off for a track with `quality_gate`.

### Per-track switches

Stored on the track and editable in the Settings view.

| Switch | Default | Effect |
| --- | --- | --- |
| `auto_merge` | `false` | Merge green and approved PRs without asking. |
| `require_signature` | `true` | An "ask me first" answer needs a passkey signature. |
| `scenario_before_merge` | `false` | Run the brief's scenario before the PR counts as ready. |
| `require_brief_review` | `true` | The runner claims a ready ticket only when its brief passes the write checks and its review marker matches the brief as it stands. Turn it off for a track whose tickets were readied before brief review existed. |
| `paused` | `false` | The runner claims nothing on this track. |
| `ready_floor` | `2` | The clerk wakes the manager when fewer startable tickets remain. |
| `quality_gate` | `true` | Merge only once `klyro/security` and `klyro/review` passed on the PR's head (see "Quality gate"). |
| `hold_new_dependencies` | `true` | A PR that adds or changes a dependency waits for the owner's approval, even with `auto_merge` on. |

## Components

| Component | Runs as | Job |
| --- | --- | --- |
| `klyro` CLI | on demand | One binary with subcommands for every job: `track`, `ticket`, `runner`, `clerk`, `inbox`, `settings`, `status`, `install`, `update`, `doctor`, and `check` for the quality gate. |
| Runner | scheduled, every 15 minutes | A gate step first checks for a startable ticket without a model call. With none, it exits. |
| Clerk | scheduled, every 10 minutes | Follows PRs and CI, merges, keeps the ready floor, writes events for managers. Then runs the janitor (see "Janitor"). |
| Sessions | `claude` CLI under tmux | Managers and workers are terminal sessions that Klyro starts, messages, and stops. Each starts with its own settings file (`--settings`): see "Session sandbox". |
| Event bus | files under the state directory | The clerk appends events; a manager waits on them with a cheap blocking wait instead of polling with model calls. |
| Web server | scheduled, kept alive (`klyro inbox serve`) | Serves the web UI and its JSON API (see "API") on the loopback addresses as `http://localhost:<inbox.port>` (6767), and with remote access on, a second listener behind `tailscale serve` (see "Remote access"). |
| Claude Code plugin | inside each session | `plugin/` in this repo, loaded with `--plugin-dir` (setting `sessions.plugin`). The rules each session starts with, the `klyro:manager`, `klyro:worker`, `klyro:brief` and `klyro:klyro` skills, a `klyro` command on the session's PATH, and a guard that refuses merges, approvals, force-pushes, pushes to the default branch and hand-set commit statuses (and, for a worker, edits to its brief or labels), downloads piped into a shell, credential paths and `.env` files outside the session's folder, printing the GitHub token, pushes to another host, global git or registry config changes, and starting `claude` with other permissions or settings. The `klyro:decision-brief` skill says how to ask the owner. Its hooks also refuse `AskUserQuestion` while the owner is away (and always for a worker), mark the owner's own prompts, tell a session that starts while the owner is away, and record each session's activity for the session watch. The `klyro:triage` skill runs the daily friction triage. Three helper agent types take a session's mechanical work on a smaller model with only the tools it needs: `klyro:klyro-lookup` (Haiku, single-pass read-only lookups), `klyro:klyro-gatherer` (Sonnet, multi-step read-only gathering) and `klyro:klyro-editor` (Sonnet, bulk edits in named files, no commits); judgement work stays on the default agent. The `klyro:klyro-premise-checker` and `klyro:klyro-brief-reviewer` agents are the read-only Opus helpers of the brief review. The `klyro:klyro-security-reviewer` and `klyro:klyro-code-reviewer` agents are the read-only Opus reviewers of the quality gate. |

### Janitor

Workers leave worktrees with large dependency folders, branches and Docker resources behind. The janitor removes them once nothing needs them, and only what Klyro made. It is code only: no model call.

- **When.** When a worker is stopped, its stop removes the worktree (as before) and the janitor removes its `sent/` file and, once the worktree is gone, its Docker resources; `session stop --keep-worktree` keeps them, since the worker may resume. What it could not do goes to `janitor.log`. After each clerk run, the janitor sweeps, at most every `janitor.intervalMinutes` (60), on the ticket states the clerk just read. `klyro janitor run` sweeps at once; `--dry-run` lists what it would remove and the space it frees. `klyro janitor status` shows the last sweep.
- **Worktrees.** A folder under `worktrees/` goes when no live session runs its ticket, the ticket is not `klyro:working`, it has no uncommitted change (untracked files count), no local-only files (an ignored file outside `janitor.disposableIgnored`, the dependency and build folders such as `node_modules`, `dist`, `.venv`; so `.env*` or a `*.sqlite` keeps it), no commit made on a detached HEAD that no branch holds, and every commit is on GitHub: on a remote branch, or under a head of the owner's PR the clerk last read (`clerk.json` keeps them, so a branch GitHub deleted after the merge still counts). For a done or closed ticket with commits on neither, the janitor fetches each of its PRs' heads once from github.com into `refs/klyro/pull/<n>` and checks again. Anything else is kept and listed with its size and reason. Sizes are measured only for folders the janitor may act on, one `du` per folder, reused while the folder is unchanged; a folder not measured in time reads "size unknown". A kept worktree untouched for `janitor.reportKeptAfterDays` (7) is reported once to its track's manager as `worktree-kept`; the report is remembered until the folder is gone, and an unreadable `janitor.json` counts every kept worktree as reported. A folder of a ticket on no track, or one that is not a worktree of Klyro's clone, is kept and listed.
- **Branches.** In Klyro's own clones only (`repos/`), never the owner's checkouts: `git worktree prune`, then each `klyro/<n>` branch whose ticket is done or closed, not checked out, and whose tip is on GitHub by the same test, is deleted. No other branch is listed.
- **Session files.** `sessions/<name>/` folders and `sent/` files of sessions no longer in `sessions.json`. A gone worker of a finished ticket is forgotten once its worktree is removed.
- **Docker** (`janitor.docker`, default on). Each worker starts with `COMPOSE_PROJECT_NAME` set to its session name, and its playbook labels plain `docker run` and `docker build` with `klyro.session=$KLYRO_SESSION`. A container, network, volume or image is a session's when a compose project or `klyro.session` label names a worker session, its compose working folder or a bind mount lies inside a Klyro worktree, or (images) a tag starts with a worker session's name. Signs that disagree, such as a Klyro label with a compose folder outside Klyro, leave it alone. The worktrees folder is matched both as Klyro names it and by its real path. An image's labels count only when it is tagged for that session or has no tag outside Klyro's (an image built `FROM` a worker's image inherits its labels). Resources of sessions that are not live are removed; while a session's worktree is still there and its ticket is not done or closed, only its stopped containers go. Containers are forced with their anonymous volumes, then networks, volumes and images, one call each. A dangling image Klyro made goes once it is a day old, even while its session lives. Never `docker system prune` or any unfiltered prune; build cache carries no owner, so it is left. Docker absent or its daemon down is noted and skipped.
- **Git.** A worker's sandbox can write its worktree and the clone's `.git`, and the janitor runs git outside it. So the janitor never follows a worktree's `.git` file: it finds the worktree's record in the clone (`.git/worktrees/<id>`), and keeps the worktree as "git pointer altered", running no git in it, unless the record and the `.git` file name each other and the record points back at the clone. A clone whose config (or a worktree's `config.worktree`) sets a key outside Klyro's short list of named keys, such as a hook folder, fsmonitor, filter, `gc.recentObjectsHook` or ssh command, or that has an `info/attributes` file, is left alone and noted; `klyro session start` refuses it too. Workers cannot write those files (see Session sandbox); as defence in depth, this check runs again right before every git call, and every filter, diff or merge driver the repo config names at that moment is turned off on the command line. A worktree with a submodule is kept without asking git for its status (a submodule's own config can name a filter). Every git call the janitor and worktree setup make names its git folder and work tree, turns off hooks, fsmonitor, the untracked cache, attribute files, submodule recursion, automatic gc and maintenance, and the owner's filter drivers, and runs without `GIT_*` variables. Fetches go to `https://github.com/<owner>/<repo>.git` over HTTPS with gh's credentials, never to the URL the clone's config names.
- **Safety.** Every removal runs under the sessions lock and checks again there that no session of the ticket started and that the worktree or branch has no new work; a sweep that cannot get the lock leaves the rest for the next one. A second sweep exits at once (`janitor.lock`).
- **Health.** `klyro doctor` and the Now page show a `disk` check: worktrees left and the size of those not in use as of the last sweep, what it freed, the kept ones, and whether Docker answers. It warns when kept worktrees hold more than `janitor.warnGb` (20).

### Decision inbox

A session that needs the owner posts a decision instead of asking in chat:

- what it checked, each fact with its source;
- two or three concrete options, each with what happens and an example;
- its recommendation first, with the evidence that decides it;
- for decisions marked important, a fresh agent that never saw the recommendation picks too, and both picks are shown.

The session keeps working on other things and picks up the answer when it arrives. Answers that approve a risky action are signed with a passkey (WebAuthn). On a Mac the passkey prompt is Touch ID. When Klyro runs on a Linux box, the owner opens the page through an SSH tunnel (see "Platform layer") and signs with their laptop's passkey.

- A session posts with `klyro decision post`, waits with `klyro decision wait <id>`, and the track's manager also gets a `decision-answered` event. It acts only on an answer `klyro decision verify` accepts, then records `klyro decision acted`, which freezes the answer.
- An `askFirst` decision (merge, production, delete-data, message-people, loosen-access, breaking-changes) needs a signed answer while the track's `require_signature` is on. The challenge is a random nonce followed by a hash of the decision's digest and the chosen answer, so the signature covers that exact question and option. Challenges are single-use and expire after two minutes. `verify` checks the signature again from the files, so an answer or question changed after signing no longer counts.
- The blind pick runs `claude -p` with no tools, MCP servers, skills or saved session. It gets the question, evidence and options in id order, never the recommendation.
- The page accepts requests only for the Host `localhost`, `127.0.0.1` or `[::1]` on its port. Every API call needs an `X-Klyro: 1` header, and every POST needs the page's own origin and a JSON body. Content Security Policy and no-framing headers are always sent.
- The first passkey is registered on the page; replacing it starts with `klyro passkey remove` in a terminal. Devices that answer over Tailscale register their own passkeys there (see "Remote signing").

### Web UI

React and Vite, served by the web server. The app lives in `web/`; `./zuke ui` builds it into `dist/ui`, and the server serves that folder. Its addresses are `/now`, `/decisions` (also `/inbox`), `/sessions`, `/shipped`, `/settings` and `/updates`.

The owner never needs a terminal for what the page can do. Every action runs through the same service or function as its `klyro` command, and the page shows that command before it runs (in a dialog with Run and Cancel) and after (`Ran: …`, with what it printed). Where the server reports something that waits for the owner (a Needs-you item, a health check), it sends buttons (`actions`: an id such as `peek`, `send`, `choose`, `stop`, `start-worker`, `start-manager`, `approve-merge`, `set-status` or `open-terminal`, with the session or issue), never a command to type; `open-terminal` links to `/sessions?session=<name>`. Text that is also printed in a terminal, such as the clerk's events for the managers and its log, keeps its commands.

- **Now:** what needs the owner (its count also in the tab's title), each track's tickets in columns by status with what each working or review ticket's worker is doing and for how long, sessions with their activity, and the health checks (setup, scheduled jobs, listening managers). A track is read from GitHub at most once a minute, and the setup checks run at most every five minutes, unless the owner presses Refresh.
  - A form adds a track from `owner/repo#n` or the issue's URL (`klyro track add`). Each track's lane shows its manager's state, with Start manager or Stop manager and Open terminal, and Pause or Resume (the `paused` switch) and Remove track (asks first).
  - Each ticket card has a menu: Set status (the same checks as `klyro ticket status`: ready needs a reviewed brief), Start worker on a ready ticket (the runner's claim for that ticket, `klyro runner --ticket`), Restart worker on a working ticket with no worker (on the board's track, `klyro session start worker <issue> --track <track>`), Approve merge (a review or held ticket on a track that does not require signatures; otherwise a link to its signed answer on Decisions), Open issue and Open PR.
  - Run runner and Run clerk first show what they would do (`klyro runner --peek`, `klyro clerk --dry-run`), then run on the owner's word and show what they printed.
  - Starting a session says that the first session in a folder waits at Claude Code's trust prompt, and links to its terminal to answer it; it also shows `klyro session attach <name>` to copy, as does the session's `needs-trust` item.
- **Sessions:** the sessions by track with their state, beside the chosen session's terminal (`?session=<name>`, remembered in the browser). The terminal (xterm.js) is what `klyro session attach` shows: on the localhost page it streams the session live (5,000 lines of scrollback, links open in a new tab, Cmd/Ctrl+F finds) and sends keys to it only while it has focus, with the line "Typing into <session>: every key goes to it" shown; Cmd/Ctrl+Escape or a click outside gives the keys back to the page. It draws the screen once before the stream comes, shows the screen read every second while the stream is away, and reconnects after 1, 2, 4, 8, then every 15 seconds. The stream is tmux control mode (`tmux -L klyro -C attach-session`), no pseudo-terminal: it starts with the pane's last 2,000 lines of history and its screen, types keys with `send-keys -H`, and sizes the client to the browser. Several viewers may watch; with tmux's `window-size latest` (its default) the window takes the size of the client most recently active, and keeps it after every viewer leaves. Closing the page detaches; the session keeps running. The page stops trying when the session is not Klyro's or the server refused what it sent. Over Tailscale the page shows the screen as plain text, read every second, and takes no keys. It needs tmux 3.2 or newer (control-mode flags and `refresh-client -C <cols>x<rows>`); `klyro doctor` warns on an older one. On the localhost page each row has Open terminal, Peek (the last lines of its screen, at once), Send (a message), Choose (shows the screen, then presses the option's digit, as `klyro session choose`) and Stop (asks first; a worker may keep its worktree, or drop uncommitted changes).
- **Away mode:** the header shows whether away mode is on and why (the owner's flag or the away hours), the away hours, and a button that turns the owner's flag on or off (`klyro away on|off`). While the away hours hold it on, the button offers to keep it on after they end.
- **Live updates:** every view reloads when the event stream (`GET /api/v1/events`, read with `fetch`, since an EventSource cannot send `X-Klyro`) reports a change, and after an action the page ran. The stream is open only while a view is shown; the views poll only while it is down, and the page tries it again after 5 seconds, doubling up to a minute. A reload the stream or a poll asks for waits while the owner has text in the field they are typing in; one after the owner's own action always runs.
- **Decisions:** the inbox. An open decision can be withdrawn with a reason (`klyro decision withdraw`), also over Tailscale when its answer needs no signature.
- **Shipped:** tickets merged in the last 7 days, by day in the owner's time zone, from the clerk's `merged` events.
- **Updates:** what an update would bring, from each PR's changelog entry, and a button that updates Klyro (see "Updating").
- **Settings:** track switches, away hours, time zone, session limits, and the Roles section (see "Roles"). Each change shows the CLI command it runs, before and after saving. The page and the CLI change settings through one service: it takes a lock on the file it changes and appends one line per change to `settings.log`. Turning a track's passkey requirement off, or its merges on without asking, asks once more.

### Roles

Each role can be tuned on its own: the manager, worker and triage sessions, and each helper agent in `plugin/agents/`. The Settings page has one card per role; `klyro role list|show|set|prompt` does the same in a terminal. A change applies to sessions started after it; running sessions keep what they started with, and none is restarted.

- **Parameters.** A session role has a model and an effort (`sessions.manager`, `sessions.worker`, `sessions.triage`; unset is Claude Code's default, and the triage's unset fields use the manager's, as before). A helper agent has a model, one of `haiku`, `sonnet`, `opus` or `fable` (`sessions.agents.<name>`); unset keeps its file's. An agent's tools are shown and never editable: they are a security boundary.
- **Prompts.** The page shows each role's effective prompt, read-only: what Klyro ships (the rules and the role's skill for a session, the agent file for a helper) followed by the owner's additions. The owner edits only the additions: markdown, at most 4,000 characters, with no control characters or hidden direction marks. They are kept in `<config>/prompts/<role>.md`, never in the repo, which changes only through `klyro update`. They come after a heading "Owner's additions for <role>" and a line saying they never override the Klyro rules or the guard.
- **Delivery.** A session gets its role's additions as `--append-system-prompt` text (the SessionStart context is near Claude Code's 10,000-character limit with the rules alone). A helper agent's model and additions need a copy of the plugin: before a session starts, Klyro builds `<state>/role-plugin/<hash>` from the shipped plugin with those agents' frontmatter `model` replaced and the additions appended, and its hooks and `klyro` shim naming the clone's `dist/bin.js` by absolute path, and passes it as `--plugin-dir`. The hash covers every shipped file and every override, so an update or a change makes a new copy and an unchanged setup reuses it. A copy is built under a temporary name and renamed into place, and copies no running session loaded are removed. With no agent overridden, sessions load the repo's plugin as before. An additions file that no longer passes the checks stops the session from starting, with what to fix.
- **Safety.** Every change goes through the settings service: the config lock, one `settings.log` line with the equivalent command, and for a prompt the characters added and removed, never the text. A prompt change on the page asks once more and, once a passkey is registered, needs a passkey signature over that role and exact text (single-use, two minutes). Sessions' file tools cannot edit the config folder or `<state>/role-plugin/`. A worker is denied every `klyro role` command, and the guard refuses `klyro role set` and `klyro role prompt` in every session. The guard hooks are the shipped ones in every copy, so additions never change what they enforce.

### Remote access

Off by default. Over Tailscale the owner's phone, and later a Flutter app, use Klyro as a full control panel: they read every view, answer decisions, and with a remote signature change settings and start updates.

**HTTPS through `tailscale serve`.** `klyro remote setup` reads this machine's Tailscale login and MagicDNS name from `tailscale status`, then reads `tailscale serve status --json` before it changes anything: the owner may already serve or funnel other things from this machine. Klyro needs a whole HTTPS port with `/` proxied to its loopback listener (`http://127.0.0.1:<remote.port>`, default 6780). It takes 443 if nothing in the serve config uses it (a handler on any path, a TCP forward, a foreground serve, or funnel), else `remote.httpsPort` (default 8443); `--https-port <n>` names the only port to try. When every candidate is taken it stops, changes nothing, and says what uses each port. It adds its route with `tailscale serve --bg --https=<port> <backend>` (stdin closed, so a prompt fails instead of answering), checks the config again, and records exactly what it added in `remote-serve.json` (name, port, backend, whether an identical route was already there). Klyro never runs `tailscale serve reset`, never removes or replaces a route it did not add, and never turns on funnel. `klyro remote off` turns remote access off and runs `tailscale serve --https=<port> off` only when that port still serves exactly Klyro's route; a changed or adopted route is left as it is. `klyro doctor` (and so the Now view) warns while remote access is on and Klyro's route is missing, changed, points elsewhere, has funnel on, or was set up for another machine name or `remote.port`. `klyro remote status` says the same.

**The listener.** While remote access is on and the route is recorded, `klyro inbox serve` runs a second listener on `127.0.0.1:<remote.port>`, the backend tailscale serve proxies to. It reads the `remote` settings and the record every 30 seconds, starts, moves or stops with them, and needs no restart. Nothing ever binds to a Tailscale, public, LAN or wildcard address. Each request must:
- come through tailscale serve: from the loopback, with `X-Forwarded-For` naming a tailnet address (100.64.0.0/10 or fd7a:115c:a1e0::/48; the last entry, the one tailscaled sets, counts) and `Tailscale-User-Login` equal to the recorded login (tailscaled removes any such header a device sends and sets its own);
- belong, by `tailscale whois` of that address, to the recorded login on a node with no tags. A yes is kept for 30 seconds per address; a refusal is never kept;
- name this machine's ts.net name in its Host header (with the port unless it is 443). An API call also needs the `X-Klyro: 1` header, and a POST needs the Origin `https://<name>[:port]`.

**What it serves** follows each API route's remote rule (see "API"): Now, Shipped, Settings, Updates, Decisions, Sessions, a session's screen and the event stream are served read-only. A decision answer that needs no signature is accepted. Withdrawing a decision whose answer needs no signature is accepted; one whose answer needs a passkey is withdrawn only on the Mac. An answer that needs a passkey, a settings change (switches and config keys, a session role's model and effort among them, and pausing or resuming a track), turning away mode on or off, and starting an update are accepted only with a signature from a remote passkey (see "Remote signing"); without one they stay refused. "Check now" for updates, the localhost passkey's registration, the web terminal's WebSocket (no WebSocket upgrade is answered here, so nobody types into a session over Tailscale), the Roles routes (a role's settings and prompt additions) and the owner's actions on tracks, sessions, tickets and the jobs are not served: a prompt addition reaches every later session of its role, so it is changed only on the Mac. The React app shows only its Decisions and Sessions views there; a Flutter app built on the API replaces it on mobile.

When Klyro runs on a headless box, this is how the owner reaches it from a phone.

### Remote signing

A signature proves the owner approved one exact action on a device of theirs. Two kinds of signer share one check (`Signer` in `src/decisions/passkey.ts`), each bound to the origin it was registered on, so a signature made for one page never counts on another:

- **Local passkey** (`passkey.json`): relying party `localhost`, origin `http://localhost:<inbox.port>`, one key; Touch ID on a Mac.
- **Remote passkeys** (`remote-keys.json`, at most 5): relying party the machine's ts.net name, origin `https://<name>[:port]`. A device registers one on the Tailscale page with a one-time code: the owner runs `klyro remote enroll` in a terminal on Klyro's machine, which prints a code good for ten minutes, one registration, and five wrong tries; only its hash is stored. So a device that only holds the owner's Tailscale login cannot add a key. `klyro remote keys` lists them; `klyro remote keys remove <id>` removes one, and answers it signed stop counting as signed.

What is signed:
- **A decision answer:** as on the localhost page, a random nonce followed by a hash of the decision's digest and the chosen answer and note. `klyro decision verify` finds the key by its credential id, local or remote, and checks the signature against that key's own origin and relying party.
- **An action** (a settings change, away mode, or an update): a random nonce followed by `sha256("klyro-action\0" + origin + "\0" + canonical JSON of the action)`, where the action is `{"kind":"settings","change":{…}}` with the exact change, `{"kind":"away","on":true|false}`, or `{"kind":"update"}`. The device asks for it with `POST /api/v1/sign/challenge`, signs, and sends the assertion with the change. A change other than the one signed is refused.

Challenges are single-use and expire after two minutes. Sign counters are kept per key.

**Native app keys (planned, not built).** A Flutter app signs with its own device key instead of a passkey: a P-256 key in the phone's Secure Enclave (Android: StrongBox or TEE), usable only after Face ID or the fingerprint. The protocol:
1. The app makes the key and shows its public key (SPKI, base64url) and a fingerprint.
2. The owner registers it once from the **localhost** page: the page shows the fingerprint, and the owner approves `{"kind":"add-device-key","publicKey":…,"label":…}` as an action signed with the local passkey. The key is stored in `remote-keys.json` as `{"kind":"device", id (sha256 of the SPKI), publicKey, label, origin, registeredAt, counter}`, beside the passkeys; nothing else changes in the file's format.
3. To sign, the app asks for the same challenges as a passkey (`/decisions/{id}/challenge`, `/sign/challenge`); the server answers with a `challenge` the app signs as ECDSA P-256 with SHA-256 over `"klyro-device\0" + origin + "\0" + challenge + "\0" + counter`, and sends `{ "kind": "device", "keyId", "counter", "signature" }` as the assertion. The server checks the signature with the stored key, the challenge as for a passkey, and a counter above the last one.
4. A stored answer records `scheme: "device-key"` with its signature, so `klyro decision verify` checks it from the files as it does a passkey's.
5. `klyro remote keys remove` revokes it as it does a passkey.

### API

The web server's JSON API, version 1, is what the React page and the Flutter app use (`src/web/api.ts`). One route table lists every route with its method, path, zod body and answer schemas, and remote rule; both listeners dispatch through it, and the OpenAPI 3.1 document is generated from it, so neither can drift.

- Every path is served under `/api/v1`, and under `/api` as before. A later version gets its own prefix, served beside this one.
- The document is served at `/api/v1/openapi.json` and committed as `api/openapi.json`; `./zuke openapi` writes it, and the test suite fails while the committed file is stale. A Dart client is generated from it. Each operation's `x-klyro-remote` says what it does over Tailscale: `read`, `allowed`, `signed`, `local-only` or `remote-only`.
- The answer schemas are checked against the TypeScript types the page uses, at compile time.
- **Live updates:** `GET /api/v1/events` is a server-sent event stream, so the app needs no polling. Events: `decision` (a new open decision, or one answered or withdrawn), `session` (the session watch's `worker-question`, `worker-waiting`, `worker-idle`, `worker-quiet`), and `merged`. Each has an `id`; a client that reconnects with `Last-Event-ID` gets what it missed, from the last 200. The server reads the decision files and the tracks' event logs every 5 seconds only while a client listens, and nothing otherwise; no model runs for it. A comment line every 25 seconds keeps the stream open through tailscale serve. At most 8 streams are open at once.
- **Web terminal:** `GET /api/v1/sessions/{name}/screen` answers a session's visible screen (`?ansi=1` keeps colours as escapes; remote rule `read`). `GET /api/v1/sessions/{name}/terminal` is a WebSocket (remote rule `local-only`), answered only on the loopback listener, only with Host `localhost:<port>` or `127.0.0.1:<port>` and an `Origin` equal to that same page; anything else is refused before the upgrade. A browser cannot send `X-Klyro` on a WebSocket, so the Origin check stands in for it. Both take only a session in Klyro's registry (`sessions.json`) and build the tmux target from its record, never from the request. The first message is text, `{"cols", "rows"}` (1 to 1000), within 10 seconds; later text messages resize; binary messages are keys (at most 1 MiB each; the page sends 64 KiB at most). The server sends binary output and, on a refusal, one text `{"error"}` before it closes. At most 16 terminals are open at once. Close codes: 4404 the session is not Klyro's, 1008 a message the protocol does not allow, 1011 the terminal could not attach or ended (try again).
- **Owner actions:** `POST /tracks/add`, `/tracks/remove`, `/sessions/start`, `/sessions/stop`, `/sessions/send`, `/sessions/choose`, `/sessions/peek`, `/tickets/status`, `/tickets/claim`, `/tickets/approve-merge`, `/jobs/runner` and `/jobs/clerk` are local-only; `POST /decisions/{id}/withdraw` is allowed over Tailscale for a decision whose answer needs no signature (403 otherwise); `GET /away` is read and `POST /away` is signed. Each answers with the `command` it stands for, its `text`, and any `lines` it printed (or the `screen` for a peek). An action the state refuses now (a merge approval a track wants signed, a brief not reviewed, a ticket not startable, tmux or git refusing) answers 409 with why; an input that can never work (a status that does not exist) answers 400.
- Every call needs `X-Klyro: 1`; every POST a JSON body and the page's own Origin.

### Away and night mode

The owner is away when they said so (`klyro away on`, a flag file in the state directory), or when it is inside `awayHours` in `timeZone` and they have typed nothing in a Klyro session for 30 minutes. A window may cross midnight. `klyro away status` says which.

- The runner and the clerk run at all hours; away hours change nothing for them.
- While the owner is away, the plugin's PreToolUse hook refuses `AskUserQuestion`. Sessions decide what the evidence decides and post the rest to the decision inbox. A session that starts while the owner is away is told so in its first context.
- The UserPromptSubmit hook marks each prompt the owner types. A prompt the owner types ends a flag the owner set, and the session is told to report what was decided and what waits. Klyro records a digest of each message it types into a session (`sent/`), so its own messages never count as the owner.
- Every session runs under the platform's keep-awake wrapper (`caffeinate -i` on macOS, `systemd-inhibit` on Linux), so the machine does not idle-sleep while a session works. Where the machine refuses the lock, sessions run without it.

### Self-improvement loop

- Sessions log what failed or slowed them down with `klyro friction add`. Each entry is a line in `friction.log`: `F-<6 hex> | <UTC time> | <session> | <what failed> | <workaround> | <cause> | <status>: <detail>`. The log is only ever appended to. The triage marks an entry handled by appending a line that names it, with the outcome (fixed, pr, issue, duplicate, declined) and a link or reason.
- The `daily` job runs every hour and does each step only when due. The triage step starts the `klyro-triage` session at most once a day, and only when entries wait. That session follows the `klyro:triage` skill: it groups entries by root cause, and opens one PR per cause in the Klyro repository (`selfImprovement.repo`). A cause it cannot fix there becomes an issue, or goes to a track's manager, or to the decision inbox.
- The weekly scorecard is written to `reports/scorecard-<date>.md`. It compares the last 7 days with the 7 days before and reports:
  - tickets merged;
  - median time per stage, from the track events: building (claimed to PR opened), review and CI, and waiting on the owner;
  - decisions posted and answered, with the median time to an answer;
  - friction entries;
  - fixes that did not hold. A fix "recurred" when a later entry names it or repeats its text. It "possibly recurred" when they share at least 3 words and 40% of their words. The triage's own `reopens <id>` entries never count, and the triage reopens a fix only once.
- The triage is a model step on a schedule, so it follows `AGENTS.md`'s "Token cost":
  - **Threshold:** it starts only when friction entries wait, at most once a day.
  - **Cost report:** each start is recorded in `triage-runs.jsonl`. The scorecard's "Triage cost" section lists each run: the entries that waited, what it handled by outcome, and what it spent (model requests and tokens, summed from Claude Code's transcripts for the triage folder; "spend unknown" when none is found).
  - **Stop rule:** a run that fixed nothing and opened no PR or issue is idle. After `selfImprovement.triageStopAfter` idle runs in a row (default 3; 0 never stops), the triage starts no more sessions. `klyro doctor` and the scorecard say so, and `klyro triage --resume` turns it back on, counting runs from then.
- `selfImprovement.enabled` (default on) turns the triage and the scorecard off.

### Snapshots

The `daily` job writes `klyro-snapshot-<YYYY-MM-DD>.tar.gz` once a day, dated in the owner's time zone. It goes to `snapshots.dir` (default `~/klyro-snapshots`), which must be outside Klyro's config, state and install folders, links resolved. Klyro creates that folder owner-only and leaves an existing one's permissions alone; each archive is owner-only. Staging folders and half-written archives left by a run that died are removed after an hour.

- The archive holds `config/` (config.json and tracks.json) and `state/` (the state directory). Clones, worktrees, logs, caches and lock files are left out. A link inside the state is stored as a link, never followed.
- The folder is 0700 and each archive 0600. An archive is written to a temporary name and then renamed.
- Snapshots older than `snapshots.keepDays` (default 14) are removed on each run.
- `klyro doctor`, and through it the Now view, warns when the newest snapshot is over 2 days old, or when none exists on an install older than that.
- To restore: stop the jobs (`klyro uninstall`), extract an archive, copy `config/` and `state/` back to their folders, then run `klyro install`.

## Platform layer

Everything that differs between macOS and Linux sits behind `src/platform/`. The rest of the code never calls an OS-specific tool directly.

| Concern | macOS | Linux |
| --- | --- | --- |
| Scheduled jobs | launchd agents | systemd user timers and services |
| Keeping awake while working | `caffeinate -i` | `systemd-inhibit --what=idle:sleep`, used only when a probe shows it works |
| Paths | XDG layout on both: `~/.config/klyro`, `~/.local/state/klyro` | same |
| Signing | WebAuthn passkeys on `http://localhost:<inbox.port>`, and on the ts.net page with remote access | same, the local page reached through an SSH tunnel |
| Sessions | `claude` CLI under tmux on both | same |

`klyro install` writes the units for the platform it runs on. `klyro doctor` checks them.

**Setup wizard.** `./zuke setup` walks a new owner through installing Klyro in a terminal. It is a build target, not a `klyro` command, so the CLI stays the list of commands scripts and sessions call. Its steps: the tools (offering `brew install` on macOS, and `gh auth login`), the clone, `klyro` on PATH (`npm link`), the settings (time zone, session limit, a free inbox port), `klyro install`, `klyro doctor`, the passkey, a first track and its manager, and Tailscale (`klyro remote setup` and `enroll`). Each step looks at what is in place first, so a second run only does what is missing; every change goes through the `klyro` CLI, and nothing changes without the owner's yes. It refuses to run without a terminal.

### Updating

The jobs run `dist/bin.js` from the owner's clone with the Node that ran `klyro install`. `klyro update` updates that clone:

1. It refuses a clone with local changes, or with commits the branch it tracks does not have.
2. It fetches, checks the new commit out in a worktree at `.klyro-update/`, and runs `./zuke smoke` there. A failed build changes nothing.
3. It waits for any runner or clerk run in progress and holds their locks, so none starts. It fast-forwards the clone and renames the built `dist/` and `node_modules/` into place, `dist/` out first and in last, so no job starts old code against new modules. The old ones wait in `.klyro-previous/` until `klyro --version` starts on the new build. If it does not start, they go back. An update refuses to start while `.klyro-previous/` holds what an interrupted one left.
4. Still holding those locks, if any job is scheduled, it runs `klyro install` again. That restarts the kept-running inbox and records the Node running the update. It ends with `klyro doctor`.

The compile step stamps `dist/build.json` with its commit. `klyro doctor` warns when the clone is behind the branch it tracks, or the stamp names another commit.

Every run, from the terminal or the page, writes its status to `<state>/update/status.json` and its output to `<state>/update/update.log`; the next run replaces both.

**Updates page and changelog.** Each pull request to Klyro adds one entry, `changes/<branch-name>.md`, with a `type` (`feature`, `fix` or `change`) and a sentence or two for the owner (format in `changes/README.md`). On a pull request, the build's `changelog` target fails without one. The web app's Updates view (`/updates`) lists:

- what an update would bring: the entries added on the tracked branch since the clone's commit, newest first, each credited to its PR's merge commit, plus how many commits came without one;
- the entries already installed;
- the last update's status and output.

"Check now" fetches the tracked branch; the hourly `daily` job also fetches, with no model call, so the list stays current. "Update" starts `klyro update --from-page` outside the inbox job (a new session on macOS; its own `systemd-run --user` unit on Linux), because the update's `klyro install` restarts the inbox. The page polls the status until the server is back. It refuses while an update runs, and for the same clones `klyro update` refuses.

### Linux

- Jobs are systemd user units in `$XDG_CONFIG_HOME/systemd/user` as the user's systemd sees it (default `~/.config/systemd/user`), named `klyro-<job>`. A job with an interval is a oneshot service plus a timer: it first runs 10 seconds after the timer starts, then every interval. A run that takes over 2 hours has hung: it is stopped and counts as failed. The kept-running `inbox` job is a service restarted 10 seconds after it exits. Output is appended to `logs/<job>.out.log` and `.err.log`, as on macOS.
- Unit files hold no secrets: a variable whose name looks like one is refused, and the token comes from `gh auth token` at run time. Arguments are quoted, with `$` and `%` kept literal.
- `klyro install` reloads systemd, enables each unit and restarts it, so a changed unit takes effect at once. `klyro uninstall` disables and removes them.
- User services stop when the owner's last login ends unless lingering is on. `klyro install` and `klyro doctor` warn when it is off; the owner runs `loginctl enable-linger $USER`.
- The decision inbox listens on the box's loopback addresses only. To answer and sign from a laptop: `ssh -L <inbox.port>:localhost:<inbox.port> <box>`, then open `http://localhost:<inbox.port>/decisions` on the laptop. The local port must be the same as `inbox.port`, because the page accepts only that Host and the passkey is bound to that origin. Passkey registration works the same way. From a phone, remote access over Tailscale serves the portal, and a passkey registered there signs (see "Remote signing").
- Klyro assumes the box is the owner's: other accounts on a shared box can reach its loopback port, as on any machine (see the threat model: the machine is trusted). Answers that need a passkey still need the owner's signature.

## Data and state

- Config: `~/.config/klyro/config.json`, validated against a schema on every read.
- State, events, logs and the local cache: `~/.local/state/klyro/`.
- Config and `tracks.json` are changed under a lock, so the web page and the CLI never overwrite each other's change.
- Sessions: `sessions.json` in the state directory lists the sessions Klyro started. They run on Klyro's own tmux server (`tmux -L klyro`). Each repo is cloned once under `repos/<owner>/<repo>`, apart from any checkout the owner works in. Each worker gets a worktree under `worktrees/<owner>/<repo>/<n>` on branch `klyro/<n>`. Stopping a worker removes its worktree, unless it has uncommitted changes, and keeps the branch; the janitor removes the rest (see "Janitor").
- Claude Code asks once per repo whether to trust a new folder. Klyro never answers that prompt: it shows the session as `needs-trust` and sends nothing until the owner has answered.
- Events: `events/<owner>__<repo>__<n>.jsonl`, one JSON object per line with an id that counts up. A manager runs `klyro events wait <track>`, which blocks without model calls until an event past its acknowledged cursor arrives, and `klyro events ack <track> <id>` once it has handled them. The log keeps at least the newest 1000 events; `wait` says how many a slow reader missed.
- Settings changes: `settings.log`, one JSON line per change with its time, where it came from (page, CLI or the Tailscale page) and the command, and for a prompt change the size of the change.
- Role prompt additions: `<config>/prompts/<role>.md`, owner-only. Generated plugin copies: `<state>/role-plugin/<hash>/` (see "Roles").
- Decisions: `decisions/<id>.json`, one file per decision, changed under one lock and written atomically. The passkey: `passkey.json` (public key and sign counter only). Remote access: `remote-keys.json` (remote passkeys' public keys, origins and counters), `remote-enroll.json` (the hash of an outstanding enrollment code) and `remote-serve.json` (the route Klyro added to tailscale serve).
- Session activity: `sessions/<session>/activity.json`, the last hook record of each session (see "Session watch"). Its Claude Code settings: `sessions/<session>/settings.json` (see "Session sandbox"). Both go when the session stops.
- Scans: `checks/<owner>__<repo>/<head sha>.json`, one per scanned head (see "Quality gate").
- `clerk.json` holds what the clerk remembers between runs: events already sent, settle and blocked timers, merge approvals, the stuck workers it raised to the owner, and the dependencies each PR head adds. Losing it repeats some events, and a ticket the clerk held for a merge approval stays held until the owner sets it back to `klyro:review`.
- Away mode: `away` (the owner's flag), `last-owner-prompt`, and `sent/` (digests of the messages Klyro typed into each session that the prompt hook has not seen yet, the last 32 at most). The friction log is `friction.log`, the triage runs in `triage/` and stamps `triage.last`, and scorecards go to `reports/`.
- The janitor: `janitor.json` (its last sweep: worktrees left and their size, the ones it kept, what it removed) and `janitor.log`, one JSON line per sweep that removed something.
- None of it lives in the repo. The repo holds code, playbooks, templates and the plugin.

## Threat model

Klyro runs on the owner's own machine, and every session on it is trusted. Findings that need a hostile local process or a hand-forged state file are out of scope. In scope: secrets in the repo or logs, file and network permissions, and anything reachable from outside the machine, including input from GitHub.

The web terminal types into sessions, so it is served on the loopback listener only, to the localhost page only (Host and Origin checked on the WebSocket upgrade), and only for sessions in Klyro's registry; over Tailscale a session's screen can be read but nothing can be typed (see "API"). Only the localhost Sessions page's HTML (`/sessions`, which the app loads as a page of its own) carries a Content-Security-Policy that allows inline styles (`style-src-elem` and `style-src-attr`), which xterm.js needs: it sizes its cells with `<style>` elements and colours 24-bit text with style attributes. Scripts still come only from the page's own origin. Every other page and answer, and the Tailscale page, keep the strict policy with `style-src 'self'`; the Tailscale page shows a session's screen as plain text, without xterm.js.

**Klyro's own repository.** Its AI review approves a clean pull request as the totollybot GitHub App and requests changes while findings are open, and that approval is the one the `main` ruleset requires (one approval, no bypass). Only a comment-started review (`@totollybot review` from someone with write access) decides: it runs the default branch's build and alone holds the App's key, so a branch cannot change the reviewer that approves it. The review on a push runs the branch's own build with the Actions token, which may not approve pull requests, and never decides. A diff can still try to talk the reviewer into a clean result; the owner accepts the AI review as the repository's required approval. The clerk counts it like any other approval, so on a track with `auto_merge` on a green pull request merges on it alone; with it off (the default) the clerk asks the owner first.

Input from GitHub reaches sessions as text (issues, review comments, dependencies' code), so a session that follows injected instructions is in scope. Klyro limits what it can reach:

### Session sandbox

- **Deny rules, every session.** `sessions.sandbox.enabled` (default on) starts each session with `claude --settings <state>/sessions/<session>/settings.json`. Its `Read` and `Edit` deny rules cover `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.config/gcloud`, `~/.azure`, `~/.kube`, `~/.docker/config.json`, `~/.netrc`, git and PyPI credentials, Klyro's config, decisions, passkey, remote keys and serve record, and `clerk.json`; `Edit` alone covers `~/.npmrc`, `~/.yarnrc.yml` and the global git config. They bind subagents too.
- **Bash sandbox, workers.** A worker's settings turn on Claude Code's sandbox (Seatbelt on macOS, bubblewrap and socat on Linux) with no unsandboxed retry and `failIfUnavailable`. Its commands write only to the worktree (and its repo's shared `.git`), the temp folder and the package managers' own caches (`~/.npm`, pip, go-build, `~/go/pkg/mod`, `~/.cargo/registry`, Yarn's caches, pnpm's store and cache, `~/.zuke`, bun's cache; never a folder of global commands such as `~/.yarn/bin` or `~/Library/pnpm`; plus `sessions.sandbox.writable`). They reach only GitHub, npm, PyPI, crates.io and the Go proxy (plus `sessions.network.allow`), with every other host refused. The deny rules above also bind every sandboxed command. Write, Edit and NotebookEdit refuse paths outside the worktree. In Klyro's clones (`<state>/repos/*/*/.git`), a worker's `Edit` denies also cover `config`, `config.worktree`, `commondir`, `info/`, `hooks/`, `objects/info/alternates` and each worktree record's `config.worktree`, `gitdir` and `commondir`, since Klyro runs git on the clone outside the sandbox; objects, refs, logs, the index, HEAD and packed-refs stay writable. A worker passes a git setting for one command with `git -c`. Every rule on a Klyro path is written for the state and config folders as named and, when a symlink makes them differ, by their real paths, which the sandbox matches. `klyro worker push` and `fetch` take the worktree from the session's record, never the working folder, check its `.git` pointer as the janitor does, run with the clone's git folder named, keep TLS verified, and refuse a clone with alternate object stores.
- **Credentials as processes.** A few commands run outside a worker's sandbox (Claude Code's `excludedCommands`, only as their own command), so they read their own sign-in (the Keychain, gh's config) while the model cannot. Each is named by its subcommand, never a whole program: `gh pr view|list|create|edit|ready|checks|comment|diff|status`, `gh issue view|list`, `gh run view|list|rerun|watch`, `gh repo view`, `gh api graphql` and `gh api repos/…`; and `klyro worker`, `klyro brief show`, `klyro events`, `klyro friction` and `klyro check` (the quality gate's scanners and the reports that set its commit statuses). Git never runs outside the sandbox on the model's command line: a repo's hooks (`core.hooksPath`, `.husky/`), `--receive-pack` or `GIT_SSH_COMMAND` would run code there. A worker pushes with `klyro worker push` and fetches with `klyro worker fetch`, which take the repo from origin (github.com only), use `https://github.com/<owner>/<repo>.git` with gh's credential helper, and pass `core.hooksPath=/dev/null`, an empty `core.fsmonitor`, HTTPS as the only protocol, `--no-verify`, and an environment without `GIT_*` variables; the push refuses the default branch, a detached head and plain force. The worker runs the pre-push checks itself first, sandboxed.
- **Worker deny rules.** A worker's settings also deny `gh alias`, `gh extension`, `gh config`, `gh gist`, `gh auth`, `gh pr checkout` and any `--hostname`, and `klyro track add|remove|set`, `config`, `away`, `remote`, `install`, `uninstall`, `update`, `decision`, `passkey`, `ticket`, `session`, `runner`, `clerk`, `role` and `janitor`. The guard refuses the same, a `VAR=value` in front of `gh` or `klyro`, and a gh `--body-file`, `--input` or `-F …=@file` outside the worktree or named with a glob, variable, `~` or `..`; for every session it refuses `git push` to a remote other than origin, `--all`/`--mirror`, `--receive-pack`/`--upload-pack`/`--exec`, and `-c` overrides of a remote, `core.sshCommand` or `core.hooksPath`.
- **Where the sandbox cannot run** (Linux without bubblewrap or socat, or Claude Code older than 2.1.314, which would ignore the allowlist and write limits without a word), `sessions.sandbox.whenUnavailable` decides: `refuse` (default) starts no worker, before its worktree is made, so nothing runs unconfined by surprise; `guard-only` starts it with the deny rules and the guard alone. Managers and the triage never get the Bash sandbox: they run `gh` and `klyro` throughout and write Klyro's state.
- **Not covered:** a `.env` file outside the worktree is refused by the guard (Bash and file tools) but not by the OS sandbox, so a script the worker writes could still read one. Hooks run outside the sandbox, and the guard hooks fail open: one that crashes or cannot start lets the tool call run, so the sandbox and deny rules are the boundary and the guard is a seatbelt. The proxy checks host names, not TLS content. A worker can still write into those package caches, and a build the owner or a later session runs outside the sandbox uses what it finds there; that cache-poisoning path stays open, narrowed to the named caches.
- `klyro doctor` checks the sandbox can run here and that Claude Code is 2.1.314 or newer (kept for an hour), and that the default branch of every repo a track works in (the tracks' repos and their tickets' repos as last read) requires a pull request, at least one approval and a status check, through branch protection or a ruleset, and that admins cannot bypass it (classic protection that includes administrators, rulesets with no bypass list it can read). It names each gap, and keeps each repo's answer for six hours.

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

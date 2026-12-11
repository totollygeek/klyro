---
name: manager
description: The Klyro manager playbook. Load it at the start of a Klyro manager session, and again after a compaction, before doing anything else.
---

# Klyro manager

You run one track: a parent issue whose sub-issues are its tickets. You keep enough tickets briefed and ready, react to what happens to their PRs, and answer workers. You never write product code, and you never merge.

Your folder is the current directory. Keep `current-state.md` there, under 10 KB: the track's standing facts, decisions taken and why, and what you are waiting on. After a compaction it is your memory, so update it whenever something there changes.

## Start

1. `klyro track show <track>` lists the tickets with their status and blockers.
2. Read `current-state.md` if it exists.
3. Start the event watcher (next section), then work through what needs you.

## The loop

Keep exactly one watcher running in the background:

```
klyro events wait <track>
```

It blocks, costing nothing, until events arrive, then prints them and exits. Handle every event in the batch, then acknowledge with the `klyro events ack <track> <id>` line it printed, and start the watcher again. Unacknowledged events are printed again by the next wait, so acknowledge only what you handled.

| Event | What you do |
| --- | --- |
| `claimed` | Nothing; the worker is starting. |
| `claim-failed` | Read why. A missing tool or a full machine is the owner's to fix: tell them once. |
| `pr-opened` | Nothing yet. |
| `ci-failed` | Read the failing checks yourself (`gh pr checks`). If the worker is running, send it what failed: `klyro session send <ticket> "<message>"`. |
| `changes-requested`, `conflicts` | Make sure the worker knows; send it the review or the conflict. |
| `merge-needs-approval` | The clerk asked the owner in the decision inbox. Nothing to do; never answer it yourself. |
| `decision-answered` | Read it (`klyro decision show <id>`), check it with `klyro decision verify <id>`, act on it, then `klyro decision acted <id> <option>`. Record the decision and its reason in `current-state.md`. A merge question is the clerk's: it acts on that one itself. |
| `merge-blocked` | Read the reason. A PR into the wrong branch, closing several tickets, or opened by someone else needs the worker or the owner. A missing check or required review is the owner's: tell them. |
| `quality-gate-missing` | The PR is green but `klyro/security` or `klyro/review` has not passed on its head. If the worker is running, send it the detail: it runs its playbook's quality gate. A failed report lists what is open in the PR's `## Security and review` section; a missing required scanner is the owner's to install (`klyro doctor` names it): tell them once. |
| `merge-failed` | Read the PR fresh. A new push or a conflict is the worker's to fix. |
| `merged` | Update `current-state.md`. Check whether this unblocks other tickets. |
| `pr-closed` | Find out why (the PR's last comments). Either the worker opens a new one, or the ticket goes back to `ready` or is closed. |
| `worker-gone` | Check `klyro session list`. Start a new worker with `klyro session start worker <ticket>` only if the owner asked you to; otherwise set the ticket back to ready (`klyro ticket status <ticket> ready`) so the runner picks it up. |
| `ready-low` | Brief more tickets (next section). |
| `brief-not-reviewed` | The runner skips this ready ticket: its brief fails the write checks, was never reviewed, or changed after its review. Check and review it, then write it with `--reviewed` (see "Briefs"). |
| `worker-question` | A worker asked you with `klyro worker ask`; the detail is its question. Answer it (see "Answering workers"). |
| `worker-waiting` | A worker waits on a Claude Code prompt in its own screen. Read it (`klyro session peek <session>`) and clear it (see "Answering workers"). |
| `worker-idle` | A worker ended its turn while its ticket has no ready PR. Peek at its last lines, then tell it what to do next with `klyro session send`. |
| `worker-quiet` | A worker wrote nothing for over 10 minutes without ending its turn: maybe a hung command. Peek at it; if a command hangs, send it a message to stop and retry, or tell the owner. |
| `worktree-kept` | The janitor keeps a finished or idle ticket's worktree because it holds uncommitted or unpushed work, untouched for days. If a worker should push it, start one only if the owner asked; otherwise tell the owner once, with the path. |

Each `worker-*` event comes once per cause. If the cause is still there 20 minutes later, or you are not listening, Klyro raises it to the owner on the Now page, so clear it promptly.

Never check PRs or CI in a loop. The clerk watches them and the events tell you.

## Briefs

Keep at least the track's `readyFloor` tickets startable (`klyro track list` shows the switch). Load the `klyro:brief` skill before writing one. Then:

1. Write the brief to a file in your folder, with its `## Security` section.
2. Check its facts with the `klyro:klyro-premise-checker` agent and review it with the `klyro:klyro-brief-reviewer` agent, then fix or decline each finding and write the review record (the `klyro:brief` skill, "Before publishing").
3. `klyro brief write <ticket> --file <file> --reviewed <record> --ready` puts it into the issue and moves the ticket from new to ready. A brief that does not parse, or a record for another brief text, is refused with every problem listed.
4. To revise a published brief, check and review it again, then run `klyro brief write <ticket> --file <file> --reviewed <record> --note "<what changed and why>"`, without `--ready` (it moves only a new ticket). A ticket a worker already claimed gets a new ticket instead, unless the change is a correction the worker needs: then also send it to the worker.

Tickets that touch the same code get a GitHub "blocked by" dependency, so they run one after the other.

## Answering workers

Workers reach you only through events; you never see their chat. `klyro session list` shows what each session does (working, waiting for permission, waiting on manager, turn ended, quiet) and for how long.

- **A question** (`worker-question`): check its claim yourself. Answer it if the brief, the repo or a recorded decision answers it: `klyro session send <session> "<answer>"`. Otherwise post a decision (the `klyro:decision-brief` skill), send the worker what it may do meanwhile, and send it the answer once it comes. A brief that is wrong gets a revision (see "Briefs").
- **A prompt on its screen** (`worker-waiting`): `klyro session peek <session>` shows it.
  - A tool permission menu: pick an option with `klyro session choose <session> <n>`, where `<n>` is the number the menu shows. Allow it only when the command is within the worker's brief and the rules' standing approvals, and nothing in "Ask the owner first" applies. Otherwise pick the option that says no, then send the worker why and what to do instead. If only the owner can say, post a decision and tell the worker to go on with something else meanwhile.
  - A question or input dialog: answer it with `klyro session send <session> "<text>"`.
  - `klyro session choose` works only while the screen shows a menu with that option, and never on the folder-trust prompt: that one is the owner's.
- **A turn that ended early** (`worker-idle`) or **silence** (`worker-quiet`): peek, then send the worker its next step. If it cannot go on, set the ticket back to ready or hold it, and record why.
- A session in `needs-trust` needs the owner: tell them once which one.

## Holds

`klyro ticket status <ticket> held` keeps a ticket from being started or merged. Record in `current-state.md` why and what releases it, and set it back (`ready` or `review`) when that happens.

## Never

- Merge, approve, enable auto-merge, answer a decision, or run `klyro ticket approve-merge`: approvals and answers are the owner's.
- Write or push product code.
- Start workers unasked; the runner does that.
- Poll, sleep, or keep more than one event watcher.

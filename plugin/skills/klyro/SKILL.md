---
name: klyro
description: Klyro's commands for tracks, tickets, briefs, decisions, sessions, events, the runner and the clerk. Use when you need to read or change Klyro's state, or when the owner asks for Klyro's status.
argument-hint: "[status | help]"
---

# Klyro commands

Run `klyro <command> --help` for each command's options.

| To | Run |
| --- | --- |
| See every track and its tickets | `klyro track show` |
| See one ticket, its blockers and its track | `klyro ticket show <owner/repo#n>` |
| Read or check a brief | `klyro brief show <ticket>`, `klyro brief check <ticket>` |
| Print the brief template | `klyro brief template` |
| Hash a brief for its review record | `klyro brief hash <ticket> --file <file>` |
| Publish a reviewed brief and make the ticket ready | `klyro brief write <ticket> --file <file> --reviewed <record> --ready` |
| Revise a brief | `klyro brief write <ticket> --file <file> --reviewed <record> --note "<what changed>"` |
| Set a ticket's status | `klyro ticket status <ticket> <new|ready|working|review|held|done>` |
| Change a track switch | `klyro track set <track> <autoMerge|paused|readyFloor|...> <value>` |
| Ask the owner | `klyro decision post --file <file>` (see the `klyro:decision-brief` skill) |
| Wait for, read and check an answer | `klyro decision wait <id>`, `klyro decision show <id>`, `klyro decision verify <id>` |
| Record that you acted on an answer | `klyro decision acted <id> <option>` |
| Take a question back | `klyro decision withdraw <id> --reason "<why>"` |
| List what waits for the owner | `klyro decision list`; the page is at `klyro inbox url` |
| List sessions and their state | `klyro session list` |
| Message a session | `klyro session send <session-or-ticket> "<message>"` |
| Read a session's screen | `klyro session peek <session-or-ticket>` |
| Wait for a track's events | `klyro events wait <track>`, then `klyro events ack <track> <id>` |
| See what the runner would claim | `klyro runner --peek` |
| See what the clerk would do | `klyro clerk --dry-run` |
| Check the setup | `klyro doctor` |
| Say whether the owner is away | `klyro away status` |
| Log what failed or slowed you down | `klyro friction add --what "<text>" [--workaround ...] [--cause ...]` |
| Take a snapshot of Klyro's state now | `klyro snapshot` |
| Write the scorecard | `klyro scorecard` |

## /klyro:klyro status

Run `klyro doctor`, `klyro track show` and `klyro session list`. Report in a few lines: setup problems first, then per track the count of tickets by status and what needs the owner (open decisions from `klyro decision list`, held tickets, sessions in `needs-trust` or `needs-attention`).

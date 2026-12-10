# Klyro: context for agents and reviewers

Klyro runs Claude Code sessions on the owner's own machine and takes GitHub issues from a brief to a merged pull request. [README.md](README.md) says how to install and build it. [SPEC.md](SPEC.md) is the source of truth for scope: a change that goes beyond it updates SPEC.md first.

- Build and test only through Zuke: `./zuke` runs the full check CI runs. There are no npm scripts.
- Pin new dependencies to an exact version published more than about 7 days ago.
- Every pull request adds a changelog entry, `changes/<branch-name>.md`, written for the owner: [changes/README.md](changes/README.md) has the format. The `changelog` target fails a pull request without one, and the owner reads the entries on the Updates page before updating.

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

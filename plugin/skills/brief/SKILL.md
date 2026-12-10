---
name: brief
description: How to write a Klyro ticket brief that a worker can deliver without asking. Load it before writing or revising a brief.
---

# Writing a brief

A brief tells a worker what to build and how it is checked, so it can finish without asking anyone. It lives in the ticket's issue body; `klyro brief write` puts it there.

## Format

```markdown
## Goal

What changes for whom, and why, in a few sentences. Name the files or modules involved
when you know them.

## Acceptance

- Each check the PR must pass, one per item, concrete enough to test.
- "`klyro x --y` prints Z" beats "x works".

## Scenario

Optional. Steps a fresh helper runs against the branch before the PR counts as ready:
the setup, each step, and what it must see.

## Out of scope

What the worker must not do in this PR, each with one line of why. `None.` if nothing.

## Accepted edge cases

Cases the PR may leave unhandled, each with one line of why. `None.` if nothing.
```

`klyro brief template` prints this. Every section but `## Scenario` is required, and `## Acceptance` must be a list.

## Before publishing

1. **Check the facts.** List every factual claim the brief makes about the code (a function exists, a file does X, a flag defaults to Y). Give only those claims to a fresh read-only helper agent and have it answer each with confirmed, wrong or cannot tell, citing `file:line`. Fix every wrong claim.
2. **Check the size.** One brief, one PR, reviewable in one sitting. Split anything larger into several tickets, with "blocked by" dependencies where order matters.
3. **Check it answers the worker's questions.** If a worker would have to ask which approach, which name, or whether X is in scope, the brief decides it.

## Revising

`klyro brief write <ticket> --file <file> --note "<what changed and why>"`. The note becomes a comment on the issue, so the worker sees what moved. Revise in place only while the ticket is new or ready, or to correct something the worker needs; otherwise write a new ticket.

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

## Security

- Inputs: what the change reads, and who controls it.
- Trust boundaries: where data crosses from a less trusted side, or none.
- Secrets: credentials or tokens touched, and where they must never appear.
- Authorization: who may do what, and what stops anyone else.
- Data at risk: what could be lost, leaked or corrupted.
- Threats: what the change must hold against; each gets an acceptance check.

## Out of scope

What the worker must not do in this PR, each with one line of why. `None.` if nothing.

## Accepted edge cases

Cases the PR may leave unhandled, each with one line of why. `None.` if nothing.
```

`klyro brief template` prints this. Every section but `## Scenario` is required, and `## Acceptance` must be a list.

- `## Security` names all six topics as `- <topic>: …` items. Replace each line's text with what applies to this change; the template's own words are refused. A change with no security surface (docs, a comment) writes `None: <why>` (or `N/A: <why>`) instead; a bare `None` or `N/A`, or one without the colon, is refused.
- `klyro brief write` refuses acceptance items no test could decide: a single word without code, or only vague praise ("works well", "is fast", "is secure") with nothing observable. Name the command or input and what it must show.
- Briefs written before `## Security` existed stay readable for workers; `klyro brief check` flags them, and their next write adds the section.

## Before publishing

Run these on every new brief and every revision; a revision needs a new review.

1. **Check the facts.** List every factual claim the brief makes about the code (a function exists, a file does X, a flag defaults to Y). Start the `klyro:klyro-premise-checker` agent with only that numbered list. It answers each TRUE, FALSE or UNCLEAR with `file:line` evidence. Fix every FALSE claim; settle or remove every UNCLEAR one.
2. **Check the size.** One brief, one PR, reviewable in one sitting. Split anything larger into several tickets, with "blocked by" dependencies where order matters.
3. **Check it answers the worker's questions.** If a worker would have to ask which approach, which name, or whether X is in scope, the brief decides it.
4. **Review it.** Start the `klyro:klyro-brief-reviewer` agent with the brief, the ticket's own text, and the file and line ranges the brief names, never whole files. Fix each finding in the brief, or decline it with a reason (an owner decision, or why it does not apply). Every finding is fixed or declined before `--ready`.
5. **Record it.** `klyro brief hash <ticket> --file <file>` prints the hash of the brief as resolved, for that ticket (a record does not carry over to another issue). Write the record next to the brief:

   ```json
   {
     "briefSha256": "<the hash>",
     "premise": [{ "claim": "…", "verdict": "TRUE", "evidence": "src/x.ts:12 …" },
                 { "claim": "…", "verdict": "FALSE", "evidence": "…", "resolution": "goal now says …" }],
     "findings": [{ "severity": "high", "finding": "…", "disposition": "fixed" },
                  { "severity": "low", "finding": "…", "disposition": "declined", "reason": "…" }]
   }
   ```

   A FALSE or UNCLEAR claim needs a `resolution`; a declined finding needs a `reason`. Then `klyro brief write <ticket> --file <file> --reviewed <record> --ready`. Klyro refuses the record when the brief changed after the hash, so edit, hash and record again.

## Revising

`klyro brief write <ticket> --file <file> --note "<what changed and why>"`, with `--reviewed <record>` from a new check and review (steps 1 to 5); a ticket that is ready refuses a revision without one. The note becomes a comment on the issue, so the worker sees what moved. Revise in place only while the ticket is new or ready, or to correct something the worker needs; otherwise write a new ticket.

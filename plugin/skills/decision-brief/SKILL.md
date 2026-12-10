---
name: decision-brief
description: How to ask the Klyro owner a question through the decision inbox. Load it before posting any decision with `klyro decision post`.
---

# Asking the owner

The owner reads decisions on the inbox page, often hours later and without the context you have. Write each one so they can answer it in a minute, from the page alone.

## First, is it theirs?

Ask only what the evidence cannot decide: a trade-off between things the owner values, scope, a risky action, or a fact only they know. If the brief, the repo, a recorded decision in `current-state.md` or a quick check answers it, decide, and report the choice in one line with its evidence. Never ask about a mechanical step.

## Research before you ask

- Check every fact you will cite. Each evidence line is one fact with its source: a file and line, a command and its output, a link.
- Decide what matters before you judge the options, then judge each against it.
- Have two or three real options. Each must be something you would do if chosen.

## The JSON

Write it to a file in your folder, then `klyro decision post --file <file>`. It prints the id; keep it in `current-state.md`.

```json
{
  "id": "cache-for-offline-mode",
  "track": "owner/repo#1",
  "ticket": "owner/repo#12",
  "session": "<your session name, from $KLYRO_SESSION>",
  "question": "Should the CLI cache GitHub reads on disk?",
  "why": "It changes what every user sees offline, and the brief does not say.",
  "evidence": [
    { "fact": "Every command reads GitHub afresh", "source": "src/cli.ts:40" },
    { "fact": "Two users asked for offline use", "source": "https://github.com/owner/repo/issues/9" }
  ],
  "options": [
    { "id": "disk", "label": "Cache on disk", "effect": "Reads work offline; data can be up to 15 minutes old.", "example": "`klyro track show` works on a plane." },
    { "id": "none", "label": "No cache", "effect": "Always fresh; nothing works offline.", "example": "Every command fails without a network." }
  ],
  "recommended": "disk",
  "recommendedBecause": "Offline use was asked for twice, and 15 minutes of staleness is within what the brief accepts.",
  "meanwhile": "I build the parser, which both options need.",
  "important": true
}
```

- `id`: lowercase words with dashes, saying what is decided. Posting the same JSON again is safe: it returns the same decision.
- `question`: one sentence the owner can answer with an option.
- `why`: why it is theirs to decide, not yours.
- `options`: 2 or 3. A `label` says what the option does, never "Option A". `effect` says what happens; `example` shows one concrete result.
- `recommended` and `recommendedBecause`: your pick and the evidence that decides it.
- `meanwhile`: what you do while waiting. Something must go on.
- `important: true` for a decision that is hard to undo or that shapes much later work. A second agent that never sees your recommendation then picks too, and both picks are shown to the owner. If it disagrees with you, check its reason before you wait: you may have missed something.
- `askFirst` for the risky actions in the rules (`production`, `delete-data`, `message-people`, `loosen-access`, `breaking-changes`). An answer to it counts only when the owner signed it with their passkey.

## After posting

1. Run `klyro decision wait <id>` in the background and carry on with the `meanwhile` work.
2. When it returns, run `klyro decision verify <id>`. Act only when it exits 0.
3. Do what the answer says, then `klyro decision acted <id> <option>`.
4. If the question stops mattering, take it back: `klyro decision withdraw <id> --reason "<why>"`.

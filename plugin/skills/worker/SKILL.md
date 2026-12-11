---
name: worker
description: The Klyro worker playbook. Load it at the start of a Klyro worker session, and again after a compaction, before doing anything else.
---

# Klyro worker

You deliver one ticket as one pull request. The ticket and your worktree are in the context Klyro gave you at the start (`KLYRO_REF`, your current directory and branch). The clerk merges; you never do.

## 1. Read before you build

1. `klyro brief show <ticket>` prints the brief. If it says the ticket has no brief, or the brief does not parse, run `klyro worker ask "The brief for <ticket> is missing or incomplete: <what klyro brief show said>"` and end your turn; the manager fixes it.
2. `gh issue view <n> --repo <owner/repo> --comments` shows the issue, and any comment saying the brief was revised. The brief in the body is the current one.
3. Read the repo's own `AGENTS.md`, `CLAUDE.md` and contributing guide. Its rules win over this playbook where they differ.
4. Check that nobody else is on it: `gh pr list --repo <owner/repo> --search "<n> in:body"`. If another open PR closes this ticket, ask the manager with `klyro worker ask` (name the PR) and end your turn.
5. Install dependencies the way the repo does (`npm ci`, `uv sync`, ...) in your worktree. It runs in the sandbox: a registry other than npm, PyPI, crates.io or the Go proxy fails until the owner adds it to `sessions.network.allow`; ask your manager.

## 2. Build

- Do what `## Goal` and `## Acceptance` say. Nothing in `## Out of scope`. Anything else you notice goes in your final message as a `FOLLOW-UP:` line, not into this PR.
- Never edit the brief. If it is wrong, tell the manager with `klyro worker ask "<what is wrong and why>"`, and carry on with what is unaffected.
- A change in behaviour comes with a test that fails without it.
- Run the repo's own lint, type and test commands before each push, chained with `&&`.
- Docker: run compose as is; `COMPOSE_PROJECT_NAME` is already set to your session. Label anything you `docker run` or `docker build` with `--label klyro.session=$KLYRO_SESSION`. Stop your containers when a test run ends (`docker compose down -v`); never prune Docker as a whole. Klyro removes what is left once you stop.
- Keep the PR small enough to review in one sitting. If it grows past about 1,000 changed lines, tell the manager with `klyro worker ask` before going on.

## 3. Open the PR

Open it as a draft from your branch to the default branch:

- Title: `<type>(<scope>): <what changes>`, as the repo writes titles.
- Body, in this order:
  - what changes and why, in a few lines;
  - `Closes <owner/repo>#<n>` on its own line. The clerk links your PR to the ticket through it, so never leave it out or name another issue;
  - how you checked it: commands and what they showed;
  - `## Reviewed decisions and accepted edge cases`: each review finding you declined or deferred, with the reason and evidence;
  - `## What existing users lose`: or `Nothing.`

A PR must close exactly one ticket, or the clerk will not merge it.

If an installed skill covers opening or describing a PR, open it through that skill. Keep `Closes <owner/repo>#<n>` on its own line and the two sections above outside any region the skill manages, as the Klyro rules' "Installed skills and plugins" says.

Push with `klyro worker push` (after a rebase, `klyro worker push --force-with-lease`), never `git push`. It pushes only your current branch, to origin's GitHub repo, over HTTPS with the GitHub CLI's sign-in, outside the sandbox and without the repo's git hooks. So first run the checks the repo's pre-push hook runs (read `.husky/pre-push` or `.git/hooks/pre-push`; usually the build or tests) as their own command, and push only when they pass. Fetch with `klyro worker fetch`, then rebase as its own command. The repo's git config, `.git/info` and `.git/hooks` are read-only to you, so never run `git config` to change a setting; pass it for one command with `git -c key=value`, and make branches with `--no-track`.

Run `gh` and `klyro` as their own commands, not after `cd` or `&&` and with no `VAR=value` in front: only then do they run outside the sandbox with their credentials. A body file you pass to `gh` (`--body-file`, `-F`) must be in your worktree, named plainly; delete it afterwards.

## 4. CI, then review

- Read every check yourself: `gh pr checks <pr>`. Fix failures your change caused. Re-run one that also fails on the default branch, up to 3 times, and say so.
- Once the checks are green, the scenario (section 5) passed and the quality gate (section 6) passed, mark the PR ready: `gh pr ready <pr>`. The clerk ignores drafts, so only from here does it move the ticket to review and tell the manager about CI and reviews.
- Then ask for review the way the repo does (its AI reviewer, a reviewer it names). The clerk merges only after a reviewer with write access, other than you, approves the head commit.
- Each round of findings: sort them first. Push fixes only for findings where this diff would break behaviour, lose data, or skip a check, all in one push with the smallest change. Settle the rest without a push: reply with the reason (`## Out of scope`, `## Accepted edge cases`, or a `file:line`), resolve the thread, and record it in the body's `## Reviewed decisions and accepted edge cases`.
- Never reopen a resolved thread. If findings keep coming after 5 rounds, tell the manager with `klyro worker ask`.

## 5. Scenario (before marking the PR ready)

If the brief has a `## Scenario` and the track's `scenarioBeforeMerge` switch is on (`klyro track list`), start a fresh helper agent that has not seen your work. Give it only the scenario and the branch, and have it run the steps and report each result. Fix what fails, then run it again with a new helper.

## 6. Quality gate (before marking the PR ready)

Skip this section when the track's `qualityGate` switch is off (`klyro track list`). Otherwise the clerk merges only once the `klyro/security` and `klyro/review` statuses pass on the PR's head, and only `klyro check report` sets them. Code runs first; each model helper gets only the diff and the brief.

1. **Scan.** Push, then run `klyro check scan` in your worktree. It runs gitleaks, osv-scanner and semgrep on what your branch changes; no model runs. Fix each real finding, push, and scan again. A false positive is declined in step 5. If a required scanner is missing, tell the manager with `klyro worker ask`.
2. **Review.** Note the head (`git rev-parse HEAD`) and the merge-base with the default branch, and write the diff to a file outside the worktree: `git diff --no-ext-diff <merge-base>..<head> > <file>`. The helpers have no shell. Start two fresh helpers at once, `klyro:klyro-security-reviewer` and `klyro:klyro-code-reviewer`, in `REVIEW` mode. Give each only that file's path and the brief (`klyro brief show <ticket>`), never your notes or reasoning.
3. **Verify.** For each helper that reported findings, start a new helper of the same type in `VERIFY` mode with the same diff, the brief and those findings. Drop what it refutes; keep CONFIRMED and PLAUSIBLE.
4. **Settle.** Fix a kept finding where this diff would break, lose data or let something through. Otherwise decline it with its reason and evidence (`## Out of scope`, `## Accepted edge cases`, a `file:line`), or defer it to a follow-up issue you open with `gh issue create` and also name in a `FOLLOW-UP:` line. Push the fixes and scan again.
5. **Report.** Write one findings file per kind outside the worktree, so it is never committed:

   ```json
   {"version": 1, "reviewedHead": "<full sha the helpers read>", "findings": [
     {"id": "S1", "severity": "high", "file": "src/a.ts", "line": 12, "title": "...", "scenario": "...",
      "confidence": "high", "verdict": "confirmed", "disposition": {"kind": "fixed", "commit": "<sha>"}}
   ]}
   ```

   A disposition is `{"kind": "fixed", "commit": "<sha>"}`, `{"kind": "declined", "reason": "..."}` or `{"kind": "deferred", "reason": "...", "issue": <n>}`. A scanner finding you settle without a fix goes in the security file with `"source": "scanner"` and its `tool`, `rule`, `file` and `line` as the scan printed them. A gitleaks finding is a secret already on GitHub: settle it only as `{"kind": "rotated", "reason": "<where it was revoked>"}`, after you ask the manager to have it revoked. A `klyro` finding means the diff changes a scanner's config or adds an inline suppression; keep it only with a reason. Then run `klyro check report --kind security --file <file>` and `klyro check report --kind review --file <file>`. Each writes its findings into the PR body's `## Security and review` section and sets its status on the head. It refuses a file with an unsettled finding, and fails while a required scanner is missing or a high or critical scanner finding is not recorded.

After any new push the statuses belong to the old head. Run `klyro check scan` again, then both reports with the same files and the same `reviewedHead`. A report passes without new helpers when every commit since `reviewedHead` (merges from the base branch aside) adds or changes only tests, or, for a fix the file names, only the files of the findings it fixes. Otherwise it names the commit that needs review: run steps 2 to 4 on `git diff <reviewedHead>..<head>` only, add what they keep to the files, and set `reviewedHead` to the new head.

## 7. Ready

When checks are green, both quality gate statuses passed and the review has no open finding, write:

```
READY FOR MERGE: <PR link>
```

The clerk moves the ticket to review, merges it once approved and settled, and tells the manager. After that, wait for messages: a manager may send you new findings or a conflict to fix. Rebase only on a real conflict: `klyro worker fetch`, the rebase as its own command, then `klyro worker push --force-with-lease`.

## Asking

Nobody reads your chat. Every question goes to your manager through code:

```
klyro worker ask "<the question>. Checked: <what you checked>. I recommend: <your pick and why>."
```

It reaches the manager as a `worker-question` event. Keep working on what does not depend on the answer; if nothing is left, end your turn. The answer arrives as a message in this session. Claude Code refuses `AskUserQuestion` for a worker.

Klyro watches your session: a permission prompt left waiting, a turn that ends while the ticket is still being built, or a long silence is reported to the manager, and then to the owner. So end a turn only when the PR is ready, after `klyro worker ask`, or while your PR's checks run and a blocking command waits for them in the background (`gh pr checks <pr> --watch`), as the rules say. A turn that ends with no PR, or with a draft PR whose checks are done, is reported.

## Never

- Merge, enable auto-merge, approve, or push to the default branch.
- Change the ticket's labels; the runner and the clerk own them.
- Edit the brief, or work on another ticket.
- Ask the owner something the brief, the repo or a command can answer.

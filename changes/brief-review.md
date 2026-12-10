---
type: feature
---
Every brief now needs a `## Security` section and checkable acceptance items, and a ticket moves to ready only after two read-only Opus helpers checked the brief's facts and reviewed it: `klyro brief write --ready` needs `--reviewed <record>` for the brief as it stands. Briefs already on issues stay readable; their next write adds the section. The runner also skips a ready ticket whose brief is not reviewed as it stands and tells the manager once; turn the track's `requireBriefReview` switch off for a track readied before this.

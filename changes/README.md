# Changelog entries

Every pull request adds one file here, named after its branch: `changes/<branch-name>.md`. The `changelog` target fails a pull request that adds none, and the test suite checks each entry's format.

```
---
type: feature
---
What changed for the owner, in a sentence or two.
```

- `type` is `feature` (something new), `fix` (something that was broken works) or `change` (something works differently).
- Write the text for the owner who decides whether to update, not for a reviewer: what they will notice, not how it was built. Keep it under 600 characters.
- Never edit or delete another PR's entry. The web app's Updates page lists the entries an update would bring, credited to each PR's merge commit.

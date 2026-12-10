/** A complete decision for tests; override any field. */
export function sampleDecision(overrides: Record<string, unknown> = {}) {
  return {
    track: "o/r#1",
    ticket: "o/r#2",
    session: "klyro-manager-o-r-1",
    question: "Which cache should the CLI use?",
    why: "It changes what every user sees offline; the brief does not say.",
    evidence: [{ fact: "The CLI reads GitHub on every command", source: "src/cli.ts:40" }],
    options: [
      { id: "disk", label: "Cache on disk", effect: "Works offline", example: "klyro track show works on a plane" },
      { id: "none", label: "No cache", effect: "Always fresh", example: "Every command calls GitHub" },
    ],
    recommended: "disk",
    recommendedBecause: "Offline use was asked for in o/r#2.",
    meanwhile: "I keep working on the parser.",
    ...overrides,
  };
}

/**
 * A ticket's brief: what it must do and how it is checked, kept in the issue
 * body between a `<!-- klyro:brief -->` line and a `<!-- /klyro:brief -->`
 * line (SPEC "GitHub model"). Text outside the markers belongs to whoever
 * wrote the issue and is never changed.
 */

export const BRIEF_START = "<!-- klyro:brief -->";
export const BRIEF_END = "<!-- /klyro:brief -->";

export const SECTIONS = ["Goal", "Acceptance", "Scenario", "Out of scope", "Accepted edge cases"] as const;
export type SectionName = (typeof SECTIONS)[number];

const REQUIRED: readonly SectionName[] = ["Goal", "Acceptance", "Out of scope", "Accepted edge cases"];

export interface Brief {
  /** Each section's text as the manager wrote it; a missing Scenario is "". */
  readonly sections: Readonly<Record<SectionName, string>>;
  /** The acceptance checks, one per list item, for reading; the text above is what is published. */
  readonly acceptance: readonly string[];
}

export class BriefError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`the brief is not complete:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    this.name = "BriefError";
  }
}

/**
 * Tracks code fences line by line. A fence closes only with the same
 * character it opened with, as in CommonMark.
 */
class Fences {
  private openMark: { char: string; length: number } | undefined;
  /** True when this line is a fence line or inside a fence. */
  step(line: string): boolean {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (this.openMark === undefined) {
      if (fence === undefined || fence === null) return false;
      const marks = fence[1] ?? "";
      const info = fence[2] ?? "";
      // A backtick fence's info string cannot hold a backtick: that line is inline code.
      if (marks.startsWith("`") && info.includes("`")) return false;
      this.openMark = { char: marks[0] ?? "`", length: marks.length };
      return true;
    }
    // Closes only with the same character, at least as long, and nothing after it.
    const marks = fence?.[1] ?? "";
    if (marks[0] === this.openMark.char && marks.length >= this.openMark.length && (fence?.[2] ?? "").trim() === "") {
      this.openMark = undefined;
    }
    return true;
  }
  get open(): boolean {
    return this.openMark !== undefined;
  }
}

/** Where the brief sits in a body, as line indexes of its two marker lines. */
type Block = { readonly start: number; readonly end: number } | { readonly start: number; readonly end?: undefined };

/**
 * Finds the marker lines. A marker counts only as a line of its own, outside
 * code fences, so a marker quoted in prose or an example is ignored.
 */
function findBlock(lines: readonly string[]): Block | undefined {
  const fences = new Fences();
  let start: number | undefined;
  for (const [i, line] of lines.entries()) {
    if (fences.step(line)) continue;
    const text = line.trim();
    if (start === undefined && text === BRIEF_START) start = i;
    else if (start !== undefined && text === BRIEF_END) return { start, end: i };
  }
  return start === undefined ? undefined : { start };
}

export type ExtractedBrief =
  | { readonly kind: "none" }
  | { readonly kind: "unterminated" }
  | { readonly kind: "found"; readonly text: string };

/** The text between the markers. */
export function extractBrief(body: string): ExtractedBrief {
  const lines = body.split(/\r?\n/);
  const block = findBlock(lines);
  if (block === undefined) return { kind: "none" };
  if (block.end === undefined) return { kind: "unterminated" };
  return { kind: "found", text: lines.slice(block.start + 1, block.end).join("\n").trim() };
}

/**
 * Reads a brief from markdown with `## <Section>` headings, in any order.
 * Throws BriefError listing every problem, so one fix pass covers them all.
 */
export function parseBrief(text: string): Brief {
  const sections = new Map<SectionName, string>();
  const problems: string[] = [];
  if (text.includes(BRIEF_START) || text.includes(BRIEF_END)) {
    problems.push("the brief must not contain Klyro's markers; write them as `klyro:brief` without the comment");
  }
  let current: SectionName | undefined;
  let seenHeading = false;
  let lines: string[] = [];
  const close = () => {
    if (current === undefined) return;
    if (sections.has(current)) problems.push(`"## ${current}" appears twice`);
    sections.set(current, lines.join("\n").trim());
  };
  const fences = new Fences();
  for (const line of text.split(/\r?\n/)) {
    const heading = fences.step(line) ? null : /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading !== null) {
      close();
      seenHeading = true;
      const name = SECTIONS.find((s) => s.toLowerCase() === (heading[1] ?? "").toLowerCase());
      if (name === undefined) problems.push(`"## ${heading[1]}" is not a brief section; use ${SECTIONS.join(", ")}`);
      current = name;
      lines = [];
    } else if (current !== undefined) {
      lines.push(line);
    } else if (!seenHeading && line.trim() !== "") {
      if (!problems.some((p) => p.startsWith("text before"))) problems.push("text before the first section would be lost; put it under a section");
    }
  }
  close();
  if (fences.open) problems.push("a code fence is never closed; close it, or the brief cannot be found in the issue later");
  for (const name of REQUIRED) {
    if ((sections.get(name) ?? "") === "") problems.push(`"## ${name}" is missing or empty`);
  }
  const acceptance = listItems(sections.get("Acceptance") ?? "");
  if ((sections.get("Acceptance") ?? "") !== "" && acceptance.length === 0) {
    problems.push(`"## Acceptance" must list each check as a list item ("- " or "1. ")`);
  }
  if (problems.length > 0) throw new BriefError(problems);
  const all = Object.fromEntries(SECTIONS.map((name) => [name, sections.get(name) ?? ""])) as Record<SectionName, string>;
  return { sections: all, acceptance };
}

/** The brief as it goes between the markers: each section's text as written. */
export function renderBrief(brief: Brief): string {
  return SECTIONS.filter((name) => name !== "Scenario" || brief.sections.Scenario !== "")
    .map((name) => `## ${name}\n\n${brief.sections[name]}`)
    .join("\n\n");
}

export class BriefMarkerError extends Error {
  constructor() {
    super(`the issue body has a ${BRIEF_START} line without a ${BRIEF_END} line after it; fix the body on GitHub first, so no text is lost`);
    this.name = "BriefMarkerError";
  }
}

/**
 * Puts `brief` into `body`: replaces the existing brief in place, or appends
 * one after the issue's own text. Text outside the markers is kept as it is.
 * Refuses a body with a start marker but no end marker.
 */
export function withBrief(body: string, brief: Brief): string {
  const blockLines = [BRIEF_START, renderBrief(brief), BRIEF_END];
  const lines = body.split(/\r?\n/);
  const block = findBlock(lines);
  if (block === undefined) {
    const block = blockLines.join("\n");
    return checked(body.trim() === "" ? `${block}\n` : `${body.trimEnd()}\n\n${block}\n`);
  }
  if (block.end === undefined) throw new BriefMarkerError();
  return checked([...lines.slice(0, block.start), ...blockLines, ...lines.slice(block.end + 1)].join("\n"));
}

/** Refuses a body whose brief could not be found again, such as one after an unclosed code fence. */
function checked(body: string): string {
  if (extractBrief(body).kind !== "found") {
    throw new Error("the brief would not be readable in this issue body: the issue's own text has an unclosed code fence; close it on GitHub first");
  }
  return body;
}

function listItems(text: string): string[] {
  const items: string[] = [];
  const fences = new Fences();
  for (const line of text.split(/\r?\n/)) {
    if (fences.step(line)) continue;
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line);
    if (item?.[1] !== undefined) items.push(item[1].trim());
    // A wrapped line continues the item above it.
    else if (line.trim() !== "" && items.length > 0 && /^\s+/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
}

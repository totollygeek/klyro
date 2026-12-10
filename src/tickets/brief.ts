/**
 * A ticket's brief: what it must do and how it is checked, kept in the issue
 * body between a `<!-- klyro:brief -->` line and a `<!-- /klyro:brief -->`
 * line (SPEC "GitHub model"). Text outside the markers belongs to whoever
 * wrote the issue and is never changed.
 */

import { createHash } from "node:crypto";
import { formatIssueRef, type IssueRef } from "./ref.js";

export const BRIEF_START = "<!-- klyro:brief -->";
export const BRIEF_END = "<!-- /klyro:brief -->";
/**
 * The line Klyro puts right after BRIEF_START when the brief was reviewed:
 * the sha256 of the brief text the review covered (see briefHash). A brief
 * edited after its review no longer matches, so it counts as not reviewed.
 */
const REVIEWED = /^<!-- klyro:reviewed sha256=([0-9a-f]{64}) -->$/;
const REVIEWED_PREFIX = "<!-- klyro:reviewed";

export const SECTIONS = ["Goal", "Acceptance", "Scenario", "Security", "Out of scope", "Accepted edge cases"] as const;
export type SectionName = (typeof SECTIONS)[number];

/** Sections every brief needs to be read. Security is required only to write (see parseBrief). */
const REQUIRED: readonly SectionName[] = ["Goal", "Acceptance", "Out of scope", "Accepted edge cases"];
/** Sections left out of the rendered brief when empty. */
const OPTIONAL: readonly SectionName[] = ["Scenario", "Security"];

/**
 * What a `## Security` section names, one labelled list item each, such as
 * `- Inputs: …`. Briefs written before the section existed have none; they
 * stay readable, and their next write adds it.
 */
export const SECURITY_TOPICS = [
  { label: "Inputs", aliases: ["inputs", "input"], placeholder: "what the change reads, and who controls it." },
  { label: "Trust boundaries", aliases: ["trust boundaries", "trust boundary"], placeholder: "where data crosses from a less trusted side, or none." },
  { label: "Secrets", aliases: ["secrets", "secrets and credentials", "credentials"], placeholder: "credentials or tokens touched, and where they must never appear." },
  { label: "Authorization", aliases: ["authorization", "authz", "who may do what"], placeholder: "who may do what, and what stops anyone else." },
  { label: "Data at risk", aliases: ["data at risk"], placeholder: "what could be lost, leaked or corrupted." },
  { label: "Threats", aliases: ["threats"], placeholder: "what the change must hold against; each gets an acceptance check." },
] as const;

/** The `## Security` list as the template prints it; written back unchanged it is refused. */
export const SECURITY_TEMPLATE = SECURITY_TOPICS.map((t) => `- ${t.label}: ${t.placeholder}`).join("\n");

/**
 * `read` accepts every brief a worker can deliver, including ones written
 * before `## Security` existed, so the runner, the clerk and the views never
 * break on them. `write` is what `klyro brief write` and readying a ticket
 * need: a specific `## Security` section and checkable acceptance items.
 */
export type BriefMode = "read" | "write";

export interface Brief {
  /** Each section's text as the manager wrote it; a missing Scenario or Security is "". */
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
  | { readonly kind: "found"; readonly text: string; readonly reviewed?: string };

/** The text between the markers, and the hash of the reviewed brief when Klyro recorded a review. */
export function extractBrief(body: string): ExtractedBrief {
  const lines = body.split(/\r?\n/);
  const block = findBlock(lines);
  if (block === undefined) return { kind: "none" };
  if (block.end === undefined) return { kind: "unterminated" };
  const inner = lines.slice(block.start + 1, block.end);
  const first = inner.findIndex((line) => line.trim() !== "");
  const reviewed = first === -1 ? undefined : REVIEWED.exec((inner[first] ?? "").trim())?.[1];
  if (reviewed === undefined) return { kind: "found", text: inner.join("\n").trim() };
  return { kind: "found", text: inner.slice(first + 1).join("\n").trim(), reviewed };
}

/**
 * The sha256 of the brief as Klyro writes it into `ref`; a review record
 * names it, and the issue body keeps it. The issue is part of the input, so
 * a reviewed block copied into another issue does not match there.
 */
export function briefHash(brief: Brief, ref: IssueRef): string {
  return createHash("sha256").update(`${formatIssueRef(ref).toLowerCase()}\n${renderBrief(brief)}`).digest("hex");
}

/**
 * Reads a brief from markdown with `## <Section>` headings, in any order.
 * Throws BriefError listing every problem, so one fix pass covers them all.
 * `mode` says how strict to be (see BriefMode).
 */
export function parseBrief(text: string, mode: BriefMode = "read"): Brief {
  const sections = new Map<SectionName, string>();
  const problems: string[] = [];
  if (text.includes(BRIEF_START) || text.includes(BRIEF_END) || text.includes(REVIEWED_PREFIX)) {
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
  if (mode === "write") {
    problems.push(...securityProblems(sections.get("Security") ?? ""));
    problems.push(...acceptanceProblems(acceptance));
  }
  if (problems.length > 0) throw new BriefError(problems);
  const all = Object.fromEntries(SECTIONS.map((name) => [name, sections.get(name) ?? ""])) as Record<SectionName, string>;
  return { sections: all, acceptance };
}

/** Why a `## Security` section would not tell a worker and a reviewer what the change must hold against. */
function securityProblems(text: string): string[] {
  if (text === "") {
    return [
      `"## Security" is missing or empty; list ${SECURITY_TOPICS.map((t) => t.label).join(", ")} as "- <topic>: …" items, or write "None: <why this change has no security surface>"`,
    ];
  }
  const none = /^(none|n\/a|na)\b(?!\s+of\b)\s*([\s\S]*)$/i.exec(text);
  if (none !== null) {
    const rest = (none[2] ?? "").trim();
    if (rest === "" || rest === "." || rest === ":") return [`"## Security" says none without a reason; write "None: <why this change has no security surface>"`];
    if (!rest.startsWith(":")) return [`"## Security": None needs a colon and a reason; write "None: <why this change has no security surface>"`];
    const reason = rest.slice(1).trim();
    if (words(reason) < 4 || TRIVIAL_REASON.test(reason)) {
      return [`"## Security" gives no real reason for none ("${reason}"); say why nothing here crosses a trust boundary, touches a secret or changes who may do what`];
    }
    return [];
  }
  const found = new Map<string, string>();
  for (const item of listItems(text)) {
    const labelled = /^([^:]+):\s*(.*)$/.exec(item.replace(/\*\*|__/g, "").trim());
    if (labelled === null) continue;
    const label = (labelled[1] ?? "").trim().toLowerCase();
    const topic = SECURITY_TOPICS.find((t) => (t.aliases as readonly string[]).includes(label));
    if (topic !== undefined) found.set(topic.label, (labelled[2] ?? "").trim());
  }
  const problems: string[] = [];
  const missing = SECURITY_TOPICS.filter((t) => !found.has(t.label)).map((t) => t.label);
  if (missing.length > 0) problems.push(`"## Security" does not cover ${missing.join(", ")}; add a "- <topic>: …" item for each`);
  for (const [label, value] of found) {
    const placeholder = SECURITY_TOPICS.find((t) => t.label === label)?.placeholder ?? "";
    if (PLACEHOLDER.test(value)) problems.push(`"## Security" leaves "${label}" without an answer ("${value}"); say what applies, or "none" and why`);
    else if (normal(value) === normal(placeholder)) problems.push(`"## Security" still has the template's text for "${label}"; say what applies to this change`);
  }
  return problems;
}

function normal(text: string): string {
  return text.trim().toLowerCase().replace(/[.\s]+$/, "");
}

/** A reason for "None" that says nothing. */
const TRIVIAL_REASON = /^(n\/?a|none|nothing|not applicable|no (security )?(impact|surface|risk|issues?|concerns?)( here)?)\.?$/i;
/** A security item value that is a placeholder, not an answer. */
const PLACEHOLDER = /^(|n\/?a|tbd|todo|\?+|-+|\.{3}|…)\.?$/i;

/**
 * Acceptance wording no test could check: vague praise of the result. An
 * item that names something observable (code, a number, a quoted string, a
 * printed or refused result, a condition such as "when …" or "twice") is
 * never flagged; the review helper judges the rest. Words that are checkable
 * under a condition ("stable", "safe", "correct", "handles errors") are left
 * to the review helper.
 */
const VAGUE =
  /\b(?:works?|working|runs?)\s+(?:well|correctly|properly|fine|as expected|smoothly|great|nicely|ok(?:ay)?)\b|\b(?:is|are|be|stays?|feels?)\s+(?:fast|faster|quick|secure|robust|clean|good|better|performant|scalable|intuitive|user[- ]friendly|nice|maintainable|readable)\b|\bhandles?\s+(?:all\s+)?(?:edge cases|everything)\b|\bno\s+regressions?\b|\bas expected\b|\blooks?\s+(?:good|fine|right|nice)\b/i;
const OBSERVABLE =
  /[`"\d<>]|\b(?:prints?|returns?|exits?|shows?|displays?|refuses?|rejects?|throws?|contains?|equals?|matches|logs?|writes?|creates?|deletes?|removes?|lists?|responds?|status code|error message|within|less than|more than|at most|at least|when|whenever|after|before|across|if|unless|while|once|twice|times|one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand)\b/i;

/** Acceptance items that are obviously not checkable by code, each with why. */
function acceptanceProblems(items: readonly string[]): string[] {
  const problems: string[] = [];
  for (const item of items) {
    if (words(item) < 2 && !item.includes("`")) {
      problems.push(`acceptance item "${item}" is too short to check; say what is run and what it must see`);
    } else if (VAGUE.test(item) && !OBSERVABLE.test(item)) {
      problems.push(`acceptance item "${item}" is not checkable by a test; name the command, input or measure and the result it must show`);
    }
  }
  return problems;
}

function words(text: string): number {
  return text.split(/\s+/).filter((w) => w !== "").length;
}

/** The brief as it goes between the markers: each section's text as written. */
export function renderBrief(brief: Brief): string {
  return SECTIONS.filter((name) => !OPTIONAL.includes(name) || brief.sections[name] !== "")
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
 * Refuses a body with a start marker but no end marker. `reviewed`, the
 * brief's hash from a matching review record, is kept as a marker line; a
 * write without one drops any old marker.
 */
export function withBrief(body: string, brief: Brief, reviewed?: string): string {
  const blockLines = [BRIEF_START, ...(reviewed !== undefined ? [`${REVIEWED_PREFIX} sha256=${reviewed} -->`] : []), renderBrief(brief), BRIEF_END];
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

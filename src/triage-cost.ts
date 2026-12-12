import { appendFile, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type FrictionEntry, OUTCOMES, type Outcome } from "./friction.js";
import { ensurePrivateDir } from "./fsutil.js";
import type { Env } from "./paths.js";

/** The triage session's name, as tmux and `klyro friction handle` know it. */
export const TRIAGE_SESSION = "klyro-triage";
/** `<state>/triage-runs.jsonl`: one line per triage run. */
export function triageRunsFile(stateDir: string): string {
  return join(stateDir, "triage-runs.jsonl");
}

/** `<state>/triage.resumed`: when the owner last resumed triage. */
export function triageResumedFile(stateDir: string): string {
  return join(stateDir, "triage.resumed");
}
/** Outcomes that count as acting on a finding: a fix, a PR or an issue. Duplicates and declines do not. */
const ACTED: ReadonlySet<Outcome> = new Set(["fixed", "pr", "issue"]);

export interface TriageUsage {
  /** Model requests the session made. */
  readonly requests: number;
  /** Input tokens, cached ones included. */
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface TriageRun {
  readonly startedAt: number;
  /** Entries that waited when it started. */
  readonly pending: number;
  readonly handled: Readonly<Record<Outcome, number>>;
  /** Entries it fixed or sent as a PR or an issue. */
  readonly acted: number;
  /** What it spent, from Claude Code's transcripts; missing when none was found. */
  readonly usage?: TriageUsage;
}

export async function recordTriageStart(stateDir: string, at: number, pending: number): Promise<void> {
  await ensurePrivateDir(stateDir);
  await appendFile(triageRunsFile(stateDir), `${JSON.stringify({ at, pending })}\n`, { mode: 0o600 });
}

/** Where Claude Code keeps its transcripts. */
export function claudeProjectsDir(env: Env, home: string = homedir()): string {
  return join(env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "projects");
}

/**
 * Every recorded triage run with what it did and spent. A friction line the
 * triage session wrote belongs to the latest run that started before it; a
 * transcript belongs to the latest run that started before its first message.
 */
export async function readTriageRuns(deps: {
  readonly stateDir: string;
  readonly friction: readonly FrictionEntry[];
  readonly projectsDir: string;
  /** Read what each run spent; off where only the stop rule is needed, since transcripts can be large. */
  readonly usage?: boolean;
  /** Read only transcripts changed since this time. */
  readonly usageSince?: number;
}): Promise<TriageRun[]> {
  const starts = await readStarts(deps.stateDir);
  if (starts.length === 0) return [];
  const owner = (at: number): number => {
    let index = -1;
    for (let i = 0; i < starts.length && (starts[i]?.at ?? Infinity) <= at; i++) index = i;
    return index;
  };
  const handled = starts.map(() => Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>);
  for (const entry of deps.friction) {
    if (entry.handles === undefined || entry.session !== TRIAGE_SESSION) continue;
    const outcome = entry.status as Outcome;
    const run = handled[owner(Date.parse(`${entry.at.replace(" ", "T")}Z`))];
    if (run !== undefined && (OUTCOMES as readonly string[]).includes(outcome)) run[outcome] += 1;
  }
  const usage = new Map<number, TriageUsage>();
  const transcripts = deps.usage === false ? [] : await readTranscripts(deps.projectsDir, join(deps.stateDir, "triage"), deps.usageSince ?? 0);
  for (const transcript of transcripts) {
    const index = owner(transcript.firstAt);
    if (index === -1) continue;
    const kept = usage.get(index);
    usage.set(index, {
      requests: (kept?.requests ?? 0) + transcript.requests,
      inputTokens: (kept?.inputTokens ?? 0) + transcript.inputTokens,
      outputTokens: (kept?.outputTokens ?? 0) + transcript.outputTokens,
    });
  }
  return starts.map((start, i) => {
    const counts = handled[i] ?? (Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>);
    const spent = usage.get(i);
    return {
      startedAt: start.at,
      pending: start.pending,
      handled: counts,
      acted: OUTCOMES.filter((o) => ACTED.has(o)).reduce((sum, o) => sum + counts[o], 0),
      ...(spent !== undefined ? { usage: spent } : {}),
    };
  });
}

export interface TriagePause {
  readonly paused: boolean;
  /** Runs in a row, newest last, that acted on nothing since the last resume. */
  readonly idleRuns: number;
}

/**
 * The stop rule: after `stopAfter` runs in a row that fixed nothing and sent
 * no PR or issue, the triage stops starting sessions until the owner resumes
 * it. `stopAfter` 0 never stops. Runs before the last resume do not count.
 */
export function triagePause(runs: readonly TriageRun[], stopAfter: number, resumedAt: number, newestInFlight = false): TriagePause {
  let idleRuns = 0;
  // A run still working has not had its chance to act yet.
  const finished = newestInFlight ? runs.slice(0, -1) : runs;
  for (const run of [...finished].reverse()) {
    if (run.startedAt <= resumedAt || run.acted > 0) break;
    idleRuns += 1;
  }
  return { paused: stopAfter > 0 && idleRuns >= stopAfter, idleRuns };
}

export async function readResumedAt(stateDir: string): Promise<number> {
  const text = await readFile(triageResumedFile(stateDir), "utf8").catch(() => "");
  const at = Number(text.trim());
  return Number.isFinite(at) && text.trim() !== "" ? at : Number.NEGATIVE_INFINITY;
}

export async function resumeTriage(stateDir: string, at: number): Promise<void> {
  await ensurePrivateDir(stateDir);
  await writeFile(triageResumedFile(stateDir), `${at}\n`, { mode: 0o600 });
}

/** One line per run, for the scorecard: what it handled against what it spent. */
export function describeRun(run: TriageRun, timeZoneDate: (ms: number) => string): string {
  const handled = OUTCOMES.filter((o) => run.handled[o] > 0).map((o) => `${run.handled[o]} ${o}`);
  const spent =
    run.usage === undefined
      ? "spend unknown (no transcript found)"
      : `${run.usage.requests} model requests, ${thousands(run.usage.inputTokens)} input and ${thousands(run.usage.outputTokens)} output tokens`;
  return `- ${timeZoneDate(run.startedAt)}: ${run.pending} waited; handled ${handled.length === 0 ? "none" : handled.join(", ")}; ${spent}.`;
}

function thousands(n: number): string {
  return n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);
}

async function readStarts(stateDir: string): Promise<Array<{ at: number; pending: number }>> {
  const text = await readFile(triageRunsFile(stateDir), "utf8").catch(() => "");
  const starts: Array<{ at: number; pending: number }> = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value = JSON.parse(line) as { at?: unknown; pending?: unknown };
      if (typeof value.at === "number" && typeof value.pending === "number") starts.push({ at: value.at, pending: value.pending });
    } catch {
      // A torn last line from a crash: skip it.
    }
  }
  return starts.sort((a, b) => a.at - b.at);
}

interface TranscriptUsage extends TriageUsage {
  readonly firstAt: number;
}

/** What each transcript summed to, kept until the file changes: the Improve page asks on every load, and a transcript can be large. */
const summed = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly usage: TranscriptUsage | undefined }>();

async function transcriptUsage(file: string, since: number): Promise<TranscriptUsage | undefined> {
  const info = await stat(file).catch(() => undefined);
  if (info === undefined || info.mtimeMs < since) {
    summed.delete(file);
    return undefined;
  }
  const kept = summed.get(file);
  if (kept !== undefined && kept.mtimeMs === info.mtimeMs && kept.size === info.size) return kept.usage;
  const text = await readFile(file, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  const usage = summarise(text);
  summed.set(file, { mtimeMs: info.mtimeMs, size: info.size, usage });
  return usage;
}

/**
 * Sums the usage in Claude Code's transcripts for the triage folder. Claude
 * Code names a project's folder after its path with every other character
 * than a letter or digit turned into `-`. One response can span several lines
 * with the same request id; each request counts once.
 */
async function readTranscripts(projectsDir: string, cwd: string, since: number): Promise<TranscriptUsage[]> {
  const names = new Set([cwd, await realpath(cwd).catch(() => cwd)].map((p) => p.replace(/[^A-Za-z0-9]/g, "-")));
  const found: TranscriptUsage[] = [];
  for (const name of names) {
    for (const file of await transcriptFiles(join(projectsDir, name))) {
      const usage = await transcriptUsage(file, since);
      if (usage !== undefined) found.push(usage);
    }
  }
  return found;
}

/** A session's transcript, and those of the subagents it started (`<session>/subagents/*.jsonl`). */
async function transcriptFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(join(dir, entry.name));
    if (entry.isDirectory()) {
      const sub = join(dir, entry.name, "subagents");
      for (const name of await readdir(sub).catch(() => [] as string[])) if (name.endsWith(".jsonl")) files.push(join(sub, name));
    }
  }
  return files;
}

function summarise(text: string): TranscriptUsage | undefined {
  const seen = new Set<string>();
  let firstAt = Number.POSITIVE_INFINITY;
  let requests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const line of text.split("\n")) {
    let record: TranscriptLine;
    try {
      record = JSON.parse(line) as TranscriptLine;
    } catch {
      continue;
    }
    const at = Date.parse(record.timestamp ?? "");
    if (Number.isFinite(at)) firstAt = Math.min(firstAt, at);
    const usage = record.message?.usage;
    if (record.type !== "assistant" || usage === undefined) continue;
    const id = record.requestId ?? record.message?.id ?? `${line.length}:${at}`;
    if (seen.has(id)) continue;
    seen.add(id);
    requests += 1;
    inputTokens += (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
    outputTokens += usage.output_tokens ?? 0;
  }
  return Number.isFinite(firstAt) ? { firstAt, requests, inputTokens, outputTokens } : undefined;
}

interface TranscriptLine {
  readonly type?: string;
  readonly timestamp?: string;
  readonly requestId?: string;
  readonly message?: {
    readonly id?: string;
    readonly usage?: {
      readonly input_tokens?: number;
      readonly cache_creation_input_tokens?: number;
      readonly cache_read_input_tokens?: number;
      readonly output_tokens?: number;
    };
  };
}

import type { Env } from "../paths.js";
import type { Runner } from "../exec.js";
import type { BlindPick, Decision } from "./model.js";

/** How long the second agent may think. */
export const BLIND_TIMEOUT_MS = 5 * 60_000;

/**
 * What the second agent reads: the question, why it matters, the facts and
 * the options, in a fixed order that does not hint at the recommendation.
 * It never sees the recommendation, its reason, or what the asker does
 * meanwhile.
 */
export function blindPrompt(decision: Decision): string {
  const p = decision.posted;
  const options = [...p.options].sort((a, b) => (a.id < b.id ? -1 : 1));
  return [
    "You are helping an owner decide a question about their software project. Another agent will also pick;",
    "your pick must be your own. Use only what is written below. Do not use tools.",
    "",
    `Question: ${p.question}`,
    "",
    `Why it needs a decision: ${p.why}`,
    "",
    "What was checked:",
    ...p.evidence.map((e) => `- ${e.fact} (source: ${e.source})`),
    "",
    "Options:",
    ...options.flatMap((o) => [`- id: ${o.id}`, `  label: ${o.label}`, `  what happens: ${o.effect}`, `  example: ${o.example}`]),
    "",
    "Reply with exactly two lines and nothing else:",
    "PICK: <one option id from the list>",
    "REASON: <one or two sentences on what decides it>",
  ].join("\n");
}

export function parseBlindReply(reply: string, decision: Decision): BlindPick {
  const pick = /^\s*PICK:\s*(\S+)\s*$/im.exec(reply)?.[1];
  const reason = /^\s*REASON:\s*(.+)$/im.exec(reply)?.[1]?.trim();
  if (pick === undefined || reason === undefined) return { state: "failed", error: "the second agent did not answer in the asked form" };
  if (!decision.posted.options.some((o) => o.id === pick)) return { state: "failed", error: `the second agent picked "${pick}", which is not an option` };
  return { state: "done", picked: pick, reason: reason.slice(0, 1000) };
}

export interface BlindPickDeps {
  readonly run: Runner;
  readonly env: Env;
  /** The Claude Code CLI, as in `sessions.claude`. */
  readonly claude: string;
  readonly model: string | null;
}

/**
 * Asks a fresh Claude, with no tools, no MCP servers, no skills and no saved
 * session, to pick. It runs outside any Klyro session's environment so
 * Klyro's plugin hooks stay out of it.
 */
export async function runBlindPick(decision: Decision, deps: BlindPickDeps): Promise<BlindPick> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(deps.env)) {
    if (value !== undefined && !name.startsWith("KLYRO_SESSION") && name !== "KLYRO_ROLE" && name !== "KLYRO_REF") env[name] = value;
  }
  const args = [
    "-p",
    "--tools",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(deps.model !== null ? ["--model", deps.model] : []),
    "--",
    blindPrompt(decision),
  ];
  const result = await deps.run(deps.claude, args, { timeoutMs: BLIND_TIMEOUT_MS, env, input: "" });
  if (result.code !== 0) {
    return { state: "failed", error: `${deps.claude} exited ${result.code}: ${result.stderr.trim().split("\n").at(-1) ?? ""}`.slice(0, 500) };
  }
  return parseBlindReply(result.stdout, decision);
}

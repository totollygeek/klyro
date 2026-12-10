import { createHash } from "node:crypto";
import { z } from "zod";
import { parseIssueRef } from "../tickets/ref.js";

/**
 * A question for the owner, posted by a session (or the clerk) instead of
 * asked in chat (SPEC "Decision inbox"). The owner answers it on the inbox
 * page; an answer to an "ask first" decision is signed with a passkey.
 */

/** Risky actions whose answer needs the owner's passkey, unless the track turned signatures off. */
export const ASK_FIRST = ["merge", "production", "delete-data", "message-people", "loosen-access", "breaking-changes"] as const;
export type AskFirst = (typeof ASK_FIRST)[number];

export const DECISION_ID = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const OPTION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

const issueRef = z.string().refine(
  (text) => {
    try {
      parseIssueRef(text);
      return true;
    } catch {
      return false;
    }
  },
  { message: "must be owner/repo#number" },
);

const text = (max: number) => z.string().trim().min(1).max(max);

export const optionSchema = z.strictObject({
  id: z.string().regex(OPTION_ID, "use lowercase letters, digits and dashes"),
  label: text(120).refine((label) => !/^option\s*[a-z0-9]?$/i.test(label), { message: 'say what the option does, not "Option A"' }),
  /** What happens if the owner picks it. */
  effect: text(2000),
  /** A concrete example of the result. */
  example: text(2000),
});

export const postSchema = z
  .strictObject({
    id: z.string().regex(DECISION_ID, "use lowercase letters, digits, dots, dashes and underscores").optional(),
    /** The track the decision belongs to; its manager hears the answer. */
    track: issueRef,
    ticket: issueRef.optional(),
    pr: issueRef.optional(),
    /** Who asks: a session name, or "clerk". */
    session: text(120),
    kind: z.enum(["decision", "approval"]).default("decision"),
    question: text(300),
    /** Why the owner has to decide this, and not the session. */
    why: text(2000),
    /** What the session checked, each fact with where it comes from. */
    evidence: z.array(z.strictObject({ fact: text(1000), source: text(500) })).min(1).max(12),
    options: z.array(optionSchema).min(2).max(3),
    recommended: z.string(),
    recommendedBecause: text(2000),
    /** What the session does while it waits. */
    meanwhile: text(1000),
    askFirst: z.enum(ASK_FIRST).optional(),
    /** A second agent that never sees the recommendation picks too, and both picks are shown. */
    important: z.boolean().default(false),
  })
  .superRefine((value, ctx) => {
    const ids = value.options.map((o) => o.id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup !== undefined) ctx.addIssue({ code: "custom", path: ["options"], message: `option id "${dup}" appears twice` });
    if (!ids.includes(value.recommended)) {
      ctx.addIssue({ code: "custom", path: ["recommended"], message: `must be one of the option ids: ${ids.join(", ")}` });
    }
  });

export type PostedDecision = z.infer<typeof postSchema> & { readonly id: string };

const signatureSchema = z.strictObject({
  credentialId: z.string(),
  /** The random part of the challenge; the rest is derived from the decision and the answer. */
  nonce: z.string(),
  /** The WebAuthn assertion as the browser returned it (JSON). */
  assertion: z.record(z.string(), z.unknown()),
});
export type AnswerSignature = z.infer<typeof signatureSchema>;

const blindPickSchema = z.union([
  z.strictObject({ state: z.literal("pending") }),
  z.strictObject({ state: z.literal("done"), picked: z.string(), reason: z.string() }),
  z.strictObject({ state: z.literal("failed"), error: z.string() }),
]);
export type BlindPick = z.infer<typeof blindPickSchema>;

export const decisionSchema = z.strictObject({
  version: z.literal(1),
  status: z.enum(["open", "answered", "withdrawn"]),
  postedAt: z.iso.datetime(),
  /** sha256 of the posted content; an answer and its signature are bound to it. */
  digest: z.string(),
  posted: z.record(z.string(), z.unknown()),
  blindPick: blindPickSchema.optional(),
  answer: z
    .strictObject({
      chosen: z.string(),
      note: z.string(),
      at: z.iso.datetime(),
      by: z.enum(["page", "cli", "remote"]),
      signature: signatureSchema.optional(),
    })
    .optional(),
  /** Set when the asker acted on the answer; the answer cannot change after it. */
  acted: z.strictObject({ chosen: z.string(), at: z.iso.datetime() }).optional(),
  withdrawn: z.strictObject({ reason: z.string(), at: z.iso.datetime() }).optional(),
});

export interface Decision extends Omit<z.infer<typeof decisionSchema>, "posted"> {
  readonly posted: PostedDecision;
}

/** Reads a decision file; throws when it is not one. */
export function parseDecision(value: unknown): Decision {
  const decision = decisionSchema.parse(value);
  const posted = postSchema.parse(decision.posted) as PostedDecision;
  return { ...decision, posted: { ...posted, id: String(decision.posted.id) } };
}

/** Problems with a decision a session wants to post, one line each. */
export function postProblems(input: unknown): string[] {
  const parsed = postSchema.safeParse(input);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`);
}

/** JSON with keys sorted at every level, so equal content always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function digestOf(posted: PostedDecision): string {
  return createHash("sha256").update(canonicalJson(posted)).digest("hex");
}

/** A default id: the UTC minute and the start of the question. */
export function defaultId(question: string, now: Date): string {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const slug = question
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return `${stamp}-${slug || "decision"}`;
}

/** Whether an answer to this decision needs the owner's passkey. */
export function needsSignature(decision: Decision, requireSignature: boolean): boolean {
  return decision.posted.askFirst !== undefined && requireSignature;
}

export function optionLabel(decision: Decision, id: string): string {
  return decision.posted.options.find((o) => o.id === id)?.label ?? id;
}

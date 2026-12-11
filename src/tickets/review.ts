import { z } from "zod";

/**
 * What the manager records after the brief's premise check and review (the
 * `klyro:brief` skill): each factual claim with the premise checker's
 * verdict, and each reviewer finding with what the manager did about it.
 * `klyro brief write --reviewed <file>` reads it, and refuses it unless it
 * names the sha256 of the brief being written (`klyro brief hash`), so a
 * brief changed after its review needs a new one.
 */

const text = (max: number) => z.string().trim().min(1).max(max);

const claimSchema = z
  .strictObject({
    claim: text(1000),
    verdict: z.enum(["TRUE", "FALSE", "UNCLEAR"]),
    /** `file:line` and what it shows. */
    evidence: text(2000),
    /** For a FALSE or UNCLEAR claim: how the brief now handles it. */
    resolution: text(2000).optional(),
  })
  .refine((c) => c.verdict === "TRUE" || c.resolution !== undefined, {
    message: "a FALSE or UNCLEAR claim needs a resolution: how the brief was fixed, or why it stands",
    path: ["resolution"],
  });

const findingSchema = z
  .strictObject({
    severity: z.enum(["high", "medium", "low"]),
    finding: text(2000),
    disposition: z.enum(["fixed", "declined"]),
    /** Why a declined finding does not change the brief. */
    reason: text(2000).optional(),
  })
  .refine((f) => f.disposition === "fixed" || f.reason !== undefined, { message: "a declined finding needs a reason", path: ["reason"] });

export const reviewSchema = z.strictObject({
  /** The sha256 of the brief as resolved after the review; `klyro brief hash --file <file>` prints it. */
  briefSha256: z.string().regex(/^[0-9a-f]{64}$/, "must be the 64-character hex sha256 `klyro brief hash` prints"),
  premise: z.array(claimSchema).max(200),
  findings: z.array(findingSchema).max(200),
});

export type ReviewRecord = z.infer<typeof reviewSchema>;

export class ReviewRecordError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`the review record is not valid:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    this.name = "ReviewRecordError";
  }
}

/** Reads a review record from JSON text; throws ReviewRecordError listing every problem. */
export function parseReviewRecord(json: string): ReviewRecord {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new ReviewRecordError([`not JSON (${(error as Error).message})`]);
  }
  const parsed = reviewSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new ReviewRecordError(parsed.error.issues.map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`));
}

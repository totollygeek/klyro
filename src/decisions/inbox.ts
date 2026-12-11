import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import type { EventBus } from "../events/bus.js";
import { parseIssueRef, sameIssue } from "../tickets/ref.js";
import type { TrackRegistry } from "../tracks/registry.js";
import { BLIND_TIMEOUT_MS } from "./blind.js";
import { type BlindPick, type Decision, needsSignature, optionLabel } from "./model.js";
import { checkSignedAnswer, type PasskeyStore, type SignatureCheck, type Signer } from "./passkey.js";
import type { RemoteKeyStore } from "./remote-keys.js";
import { DecisionError, type DecisionStore } from "./store.js";

export interface InboxDeps {
  readonly store: DecisionStore;
  readonly passkeys: PasskeyStore;
  /** Passkeys registered over Tailscale; their signatures count too, each on its own origin. */
  readonly remoteKeys?: RemoteKeyStore;
  readonly registry: Pick<TrackRegistry, "list">;
  readonly events: Pick<EventBus, "append">;
  /** Runs the second, blind pick on an important decision. */
  readonly blindPick: (decision: Decision) => Promise<BlindPick>;
  /** Where the owner answers, for messages. */
  readonly url: string;
  /** Milliseconds since the epoch. */
  readonly now: () => number;
}

export interface DecisionView {
  readonly decision: Decision;
  /** Whether an answer must be signed with the owner's passkey. */
  readonly needsSignature: boolean;
  readonly signature: SignatureCheck;
  /** Answered, and signed when it must be: the asker may act on it. */
  readonly settled: boolean;
}

export interface AnswerRequest {
  readonly chosen: string;
  readonly note?: string;
  readonly digest?: string;
  readonly by: "page" | "cli" | "remote";
  /** A passkey assertion for the challenge `signer` issued; the page sends it. */
  readonly assertion?: AuthenticationResponseJSON;
}

/**
 * The decision inbox: posting, answering, and checking answers, for the
 * CLI, the page and the clerk alike.
 */
export class Inbox {
  constructor(private readonly deps: InboxDeps) {}

  get store(): DecisionStore {
    return this.deps.store;
  }

  /** The local passkey's record; the Tailscale page reads it so a remote key never takes its id. */
  get passkeys(): PasskeyStore {
    return this.deps.passkeys;
  }

  /** Where the owner answers. */
  get url(): string {
    return this.deps.url;
  }

  /** Posts a decision; an important one then gets its blind pick, which can take a few minutes. */
  async post(input: unknown, options: { fresh?: boolean } = {}): Promise<{ decision: Decision; created: boolean }> {
    const result = await this.deps.store.post(input, options);
    // Only the post that created it runs the pick; a repeated post leaves it alone.
    if (result.created && result.decision.blindPick?.state === "pending") {
      let pick: BlindPick;
      try {
        pick = await this.deps.blindPick(result.decision);
      } catch (error) {
        pick = { state: "failed", error: (error as Error).message };
      }
      return { decision: await this.deps.store.setBlindPick(result.decision.posted.id, pick), created: result.created };
    }
    return result;
  }

  async view(id: string): Promise<DecisionView> {
    return this.viewOf(await this.deps.store.get(id));
  }

  async viewOf(stored: Decision): Promise<DecisionView> {
    // A pick still pending long after posting was cut off (its poster stopped); show it as failed.
    const decision: Decision =
      stored.blindPick?.state === "pending" && Date.parse(stored.postedAt) + BLIND_TIMEOUT_MS + 60_000 < this.deps.now()
        ? { ...stored, blindPick: { state: "failed", error: "the second pick was cut off before it finished" } }
        : stored;
    const required = needsSignature(decision, await this.requireSignature(decision));
    const signature = await checkSignedAnswer(decision, this.deps.passkeys, this.deps.remoteKeys);
    const settled = decision.status === "answered" && (!required || signature.state === "signed");
    return { decision, needsSignature: required, signature, settled };
  }

  /**
   * Records the owner's answer. One that must be signed is refused without
   * a valid passkey signature, so from the terminal only unsigned answers
   * go through. The track's manager hears of it.
   */
  async answer(id: string, request: AnswerRequest, signer?: Signer): Promise<{ view: DecisionView; told: boolean }> {
    const decision = await this.deps.store.get(id);
    const note = request.note?.trim() ?? "";
    const required = needsSignature(decision, await this.requireSignature(decision));
    let signature;
    if (required) {
      if (request.assertion === undefined || signer === undefined) {
        throw new DecisionError(
          request.by === "remote"
            ? `${id} asks before "${decision.posted.askFirst}"; sign the answer with a passkey registered for this page`
            : `${id} asks before "${decision.posted.askFirst}"; answer it on the inbox page, where your passkey signs it: ${this.deps.url}`,
        );
      }
      signature = await signer.verifyAnswer(decision, request.chosen, note, request.assertion);
    }
    const answered = await this.deps.store.answer(id, {
      chosen: request.chosen,
      note,
      by: request.by,
      ...(request.digest !== undefined ? { digest: request.digest } : {}),
      ...(signature !== undefined ? { signature } : {}),
    });
    let told = true;
    try {
      await this.deps.events.append(parseIssueRef(answered.posted.track), [
        {
          type: "decision-answered",
          ...(answered.posted.ticket !== undefined ? { ticket: answered.posted.ticket } : {}),
          ...(answered.posted.pr !== undefined ? { pr: answered.posted.pr } : {}),
          detail: `${id}: the owner chose "${request.chosen}" (${optionLabel(answered, request.chosen)})${note !== "" ? `, noting: ${note}` : ""}${signature !== undefined ? "; signed with the owner's passkey" : ""}. Read it with \`klyro decision show ${id}\`; mark it with \`klyro decision acted ${id} ${request.chosen}\` once done.`,
        },
      ]);
    } catch {
      // The answer is saved; the asker still finds it with `klyro decision wait` or `show`.
      told = false;
    }
    return { view: await this.viewOf(answered), told };
  }

  private async requireSignature(decision: Decision): Promise<boolean> {
    const track = parseIssueRef(decision.posted.track);
    const entry = (await this.deps.registry.list()).find((e) => sameIssue(e.ref, track));
    // Signing stays on unless the track turned it off.
    return entry?.switches.requireSignature !== false;
  }
}

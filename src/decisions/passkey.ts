import { createHash, randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import type { AnswerSignature, Decision } from "./model.js";

/**
 * Passkey signing for "ask first" answers (SPEC "Decision inbox"). The
 * challenge the owner signs is a random nonce followed by a hash of the
 * decision's digest and the chosen answer, so a signature proves the owner
 * saw that exact question and picked that exact option. On a Mac the
 * prompt is Touch ID.
 *
 * WebAuthn needs a secure context, and an IP address cannot be a relying
 * party, so the page is always served as http://localhost:<port>.
 */
export const RP_ID = "localhost";
const CHALLENGE_TTL_MS = 120_000;
/** The most challenges kept at once. */
export const MAX_ISSUED = 32;
const ORIGIN = /^http:\/\/localhost(?::\d{1,5})?$/;

const recordSchema = z.strictObject({
  id: z.string(),
  /** COSE public key, base64url. */
  publicKey: z.string(),
  counter: z.number().int().min(0),
  transports: z.array(z.string()).optional(),
  registeredAt: z.iso.datetime(),
});
export type PasskeyRecord = z.infer<typeof recordSchema>;

export class SignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignatureError";
  }
}

/** The owner's one passkey, in `<state>/passkey.json`. */
export class PasskeyStore {
  constructor(private readonly file: string) {}

  async read(): Promise<PasskeyRecord | undefined> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    return recordSchema.parse(JSON.parse(text));
  }

  async save(record: PasskeyRecord): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify(record, null, 2)}\n`);
  }

  async remove(): Promise<boolean> {
    const had = (await this.read().catch(() => undefined)) !== undefined;
    await rm(this.file, { force: true });
    return had;
  }
}

/** The bytes the owner signs to answer `decision` with `chosen` and `note`. */
export function answerChallenge(nonce: Uint8Array, decision: Pick<Decision, "digest" | "posted">, chosen: string, note: string): Uint8Array<ArrayBuffer> {
  const bound = createHash("sha256")
    .update(`klyro-answer\0${decision.digest}\0${JSON.stringify({ id: decision.posted.id, chosen, note })}`)
    .digest();
  const out = new Uint8Array(nonce.length + bound.length);
  out.set(nonce, 0);
  out.set(bound, nonce.length);
  return out;
}

/** The bytes the owner signs to set a role's prompt additions to `text` ("" clears them). */
export function promptChallenge(nonce: Uint8Array, role: string, text: string): Uint8Array<ArrayBuffer> {
  const bound = createHash("sha256").update(`klyro-prompt\0${role}\0${text}`).digest();
  const out = new Uint8Array(nonce.length + bound.length);
  out.set(nonce, 0);
  out.set(bound, nonce.length);
  return out;
}

type Issued =
  | { readonly kind: "register"; readonly expires: number }
  | { readonly kind: "prompt"; readonly expires: number; readonly role: string; readonly text: string }
  | {
      readonly kind: "answer";
      readonly expires: number;
      readonly id: string;
      readonly digest: string;
      readonly chosen: string;
      readonly note: string;
      readonly nonce: string;
    };

export interface SignerDeps {
  readonly passkeys: PasskeyStore;
  readonly clock: Clock;
  /** The page's origin, http://localhost:<port>. */
  readonly origin: string;
}

/**
 * Issues and checks challenges for the page. Challenges live only in this
 * process, expire after two minutes, and are good for one use.
 */
export class Signer {
  private readonly issued = new Map<string, Issued>();
  /** Checks run one at a time, so two tabs cannot both save the sign counter. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SignerDeps) {
    if (!ORIGIN.test(deps.origin)) throw new Error(`the inbox origin must be http://localhost:<port>, not ${deps.origin}`);
  }

  async registered(): Promise<boolean> {
    return (await this.deps.passkeys.read()) !== undefined;
  }

  /** Options for registering the owner's passkey. Only the first key is taken here; replacing one starts with `klyro passkey remove`. */
  async registrationOptions(): Promise<PublicKeyCredentialCreationOptionsJSON> {
    if (await this.registered()) throw new SignatureError("a passkey is already registered; remove it with `klyro passkey remove` first");
    const options = await generateRegistrationOptions({
      rpName: "Klyro",
      rpID: RP_ID,
      userName: "owner",
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    });
    this.remember(options.challenge, { kind: "register", expires: this.deps.clock.now() + CHALLENGE_TTL_MS });
    return options;
  }

  async register(response: RegistrationResponseJSON): Promise<PasskeyRecord> {
    if (await this.registered()) throw new SignatureError("a passkey is already registered");
    const challenge = clientChallenge(response.response.clientDataJSON);
    this.take(challenge, "register");
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.deps.origin,
        expectedRPID: RP_ID,
        requireUserVerification: true,
      });
    } catch (error) {
      throw new SignatureError(`the passkey was not registered: ${(error as Error).message}`);
    }
    if (!verification.verified) throw new SignatureError("the passkey was not registered: it did not verify");
    const { credential } = verification.registrationInfo;
    const record: PasskeyRecord = {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      ...(credential.transports !== undefined ? { transports: [...credential.transports] } : {}),
      registeredAt: new Date(this.deps.clock.now()).toISOString(),
    };
    await this.deps.passkeys.save(record);
    return record;
  }

  /** Options to sign one answer. The page passes them to the browser's passkey prompt. */
  async answerOptions(decision: Decision, chosen: string, note: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const key = await this.deps.passkeys.read();
    if (key === undefined) throw new SignatureError("no passkey is registered yet; register one on the inbox page");
    if (!decision.posted.options.some((o) => o.id === chosen)) throw new SignatureError(`${decision.posted.id} has no option "${chosen}"`);
    const nonce = randomBytes(16);
    const challenge = answerChallenge(nonce, decision, chosen, note);
    const options = await generateAuthenticationOptions({
      rpID: RP_ID,
      challenge,
      userVerification: "required",
      allowCredentials: [{ id: key.id, ...(key.transports !== undefined ? { transports: key.transports as never } : {}) }],
    });
    this.remember(options.challenge, {
      kind: "answer",
      expires: this.deps.clock.now() + CHALLENGE_TTL_MS,
      id: decision.posted.id,
      digest: decision.digest,
      chosen,
      note,
      nonce: nonce.toString("base64url"),
    });
    return options;
  }

  /**
   * Checks a signed answer against the challenge issued for it and the
   * decision as it is now. Returns what is stored with the answer.
   */
  verifyAnswer(decision: Decision, chosen: string, note: string, assertion: AuthenticationResponseJSON): Promise<AnswerSignature> {
    const next = this.queue.then(() => this.verifyAnswerNow(decision, chosen, note, assertion));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async verifyAnswerNow(decision: Decision, chosen: string, note: string, assertion: AuthenticationResponseJSON): Promise<AnswerSignature> {
    const key = await this.deps.passkeys.read();
    if (key === undefined) throw new SignatureError("no passkey is registered");
    const challenge = clientChallenge(assertion.response.clientDataJSON);
    const issued = this.take(challenge, "answer");
    if (issued.kind !== "answer") throw new SignatureError("that challenge was not issued for an answer");
    if (issued.id !== decision.posted.id || issued.chosen !== chosen || issued.note !== note) {
      throw new SignatureError("the signature is for another answer");
    }
    if (issued.digest !== decision.digest) throw new SignatureError(`${decision.posted.id} changed while you were signing; read it again`);
    const verified = await verifyAssertion(assertion, challenge, this.deps.origin, key, key.counter);
    await this.deps.passkeys.save({ ...key, counter: verified.newCounter });
    return { credentialId: key.id, nonce: issued.nonce, assertion: assertion as unknown as Record<string, unknown> };
  }

  /** Options to sign one change of a role's prompt additions (SPEC "Roles"). */
  async promptOptions(role: string, text: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const key = await this.deps.passkeys.read();
    if (key === undefined) throw new SignatureError("no passkey is registered yet; register one on the inbox page");
    const options = await generateAuthenticationOptions({
      rpID: RP_ID,
      challenge: promptChallenge(randomBytes(16), role, text),
      userVerification: "required",
      allowCredentials: [{ id: key.id, ...(key.transports !== undefined ? { transports: key.transports as never } : {}) }],
    });
    this.remember(options.challenge, { kind: "prompt", expires: this.deps.clock.now() + CHALLENGE_TTL_MS, role, text });
    return options;
  }

  /** Checks a signed prompt change against the challenge issued for that exact role and text. */
  verifyPrompt(role: string, text: string, assertion: AuthenticationResponseJSON): Promise<void> {
    const next = this.queue.then(async () => {
      const key = await this.deps.passkeys.read();
      if (key === undefined) throw new SignatureError("no passkey is registered");
      const challenge = clientChallenge(assertion.response.clientDataJSON);
      const issued = this.take(challenge, "prompt");
      if (issued.kind !== "prompt" || issued.role !== role || issued.text !== text) throw new SignatureError("the signature is for another change");
      const verified = await verifyAssertion(assertion, challenge, this.deps.origin, key, key.counter);
      await this.deps.passkeys.save({ ...key, counter: verified.newCounter });
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private remember(challenge: string, issued: Issued): void {
    const now = this.deps.clock.now();
    for (const [c, i] of this.issued) if (i.expires <= now) this.issued.delete(c);
    // Few challenges are live at once; the oldest go first, so a page asking in a loop cannot grow the map.
    while (this.issued.size >= MAX_ISSUED) {
      const oldest = this.issued.keys().next().value;
      if (oldest === undefined) break;
      this.issued.delete(oldest);
    }
    this.issued.set(challenge, issued);
  }

  /** Takes an issued challenge: each one is good for one use, before it expires. */
  private take(challenge: string, kind: Issued["kind"]): Issued {
    const issued = this.issued.get(challenge);
    this.issued.delete(challenge);
    if (issued === undefined) throw new SignatureError("that passkey challenge was not issued here, or was already used; try again");
    if (issued.expires <= this.deps.clock.now()) throw new SignatureError("the passkey prompt took too long; try again");
    if (issued.kind !== kind) throw new SignatureError(`that challenge was issued for a ${issued.kind}, not a ${kind}`);
    return issued;
  }
}

function clientChallenge(clientDataJSON: string): string {
  try {
    const data = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as { challenge?: unknown };
    if (typeof data.challenge === "string") return data.challenge;
  } catch {
    // reported below
  }
  throw new SignatureError("the passkey response has no readable challenge");
}

function clientOrigin(clientDataJSON: string): string {
  const data = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as { origin?: unknown };
  return typeof data.origin === "string" ? data.origin : "";
}

async function verifyAssertion(
  assertion: AuthenticationResponseJSON,
  challenge: string,
  origin: string,
  key: PasskeyRecord,
  counter: number,
): Promise<{ newCounter: number }> {
  if (assertion.id !== key.id) throw new SignatureError("the answer was signed with another passkey than the registered one");
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: assertion,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: RP_ID,
      requireUserVerification: true,
      credential: {
        id: key.id,
        publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")),
        counter,
        ...(key.transports !== undefined ? { transports: key.transports as never } : {}),
      },
    });
  } catch (error) {
    throw new SignatureError(`the signature does not verify: ${(error as Error).message}`);
  }
  if (!verification.verified) throw new SignatureError("the signature does not verify");
  return { newCounter: verification.authenticationInfo.newCounter };
}

export type SignatureCheck = { readonly state: "signed" } | { readonly state: "unsigned" } | { readonly state: "invalid"; readonly why: string };

/**
 * Checks a stored answer's signature from the files alone: the challenge is
 * rebuilt from the decision as it is now and the answer as recorded, so an
 * answer or question changed after signing no longer verifies.
 */
export async function checkSignedAnswer(decision: Decision, passkeys: PasskeyStore): Promise<SignatureCheck> {
  const answer = decision.answer;
  if (answer?.signature === undefined) return { state: "unsigned" };
  const key = await passkeys.read().catch(() => undefined);
  if (key === undefined) return { state: "invalid", why: "no passkey is registered" };
  if (answer.signature.credentialId !== key.id) return { state: "invalid", why: "signed with another passkey than the registered one" };
  const assertion = answer.signature.assertion as unknown as AuthenticationResponseJSON;
  try {
    const origin = clientOrigin(assertion.response.clientDataJSON);
    if (!ORIGIN.test(origin)) return { state: "invalid", why: `signed on ${origin || "an unknown page"}, not the local inbox` };
    const challenge = Buffer.from(answerChallenge(Buffer.from(answer.signature.nonce, "base64url"), decision, answer.chosen, answer.note)).toString("base64url");
    // The counter was checked when the answer was signed; here only the signature itself is.
    await verifyAssertion(assertion, challenge, origin, key, 0);
    return { state: "signed" };
  } catch (error) {
    return { state: "invalid", why: (error as Error).message };
  }
}

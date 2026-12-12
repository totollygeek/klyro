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
import type { AdminAction } from "../web/shared-admin.js";
import type { AnswerSignature, Decision } from "./model.js";
import { MAX_REMOTE_KEYS, type RemoteKeyStore } from "./remote-keys.js";

/**
 * Passkey signing for "ask first" answers (SPEC "Decision inbox"). The
 * challenge the owner signs is a random nonce followed by a hash of the
 * decision's digest and the chosen answer, so a signature proves the owner
 * saw that exact question and picked that exact option. On a Mac the
 * prompt is Touch ID.
 *
 * WebAuthn needs a secure context, and an IP address cannot be a relying
 * party, so the local page is always served as http://localhost:<port>.
 * Over Tailscale the page is https://<machine>.ts.net[:port] (tailscale
 * serve), with its own passkeys bound to that name (SPEC "Remote signing").
 */
export const RP_ID = "localhost";
const CHALLENGE_TTL_MS = 120_000;
/** The most challenges kept at once. */
export const MAX_ISSUED = 32;
const ORIGIN = /^http:\/\/localhost(?::\d{1,5})?$/;
/** A Tailscale MagicDNS origin; its host name is the relying party. */
const REMOTE_ORIGIN = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net)(?::\d{1,5})?$/;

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

/** An action other than a decision answer that a remote device signs: a settings change, starting an update, or away mode on or off. */
export type SignedAction =
  | { readonly kind: "settings"; readonly change: Readonly<Record<string, unknown>> }
  | { readonly kind: "update" }
  | { readonly kind: "away"; readonly on: boolean }
  /** An admin action on the localhost page, such as replacing the passkey or turning remote access off (src/web/shared-admin.ts). */
  | { readonly kind: "admin"; readonly action: AdminAction };

/** One JSON text per action, whatever order its keys came in. */
export function canonicalAction(action: SignedAction): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, sort(v)]),
      );
    }
    return value;
  };
  return JSON.stringify(sort(action));
}

/** The bytes a device signs to approve `action` on the page at `origin`. */
export function actionChallenge(nonce: Uint8Array, origin: string, action: SignedAction): Uint8Array<ArrayBuffer> {
  const bound = createHash("sha256").update(`klyro-action\0${origin}\0${canonicalAction(action)}`).digest();
  const out = new Uint8Array(nonce.length + bound.length);
  out.set(nonce, 0);
  out.set(bound, nonce.length);
  return out;
}

type Issued =
  /** `replace`: issued after the current passkey signed its own replacement. */
  | { readonly kind: "register"; readonly expires: number; readonly replace?: true }
  | { readonly kind: "prompt"; readonly expires: number; readonly role: string; readonly text: string }
  | {
      readonly kind: "answer";
      readonly expires: number;
      readonly id: string;
      readonly digest: string;
      readonly chosen: string;
      readonly note: string;
      readonly nonce: string;
    }
  | { readonly kind: "action"; readonly expires: number; readonly action: string };

/** A public key that signs on one page. */
interface SigningKey {
  readonly id: string;
  readonly publicKey: string;
  readonly counter: number;
  readonly transports?: readonly string[] | undefined;
}

export interface SignerDeps {
  readonly clock: Clock;
  /**
   * The page's origin. http://localhost:<port> signs with the owner's one
   * local passkey; https://<machine>.ts.net[:port] signs with the remote
   * passkeys registered on that exact origin.
   */
  readonly origin: string;
  /** The local passkey; needed for the localhost origin. */
  readonly passkeys?: PasskeyStore;
  /** Remote passkeys; needed for a ts.net origin. */
  readonly remoteKeys?: RemoteKeyStore;
}

/**
 * Issues and checks challenges for one page origin. Challenges live only in
 * this process, expire after two minutes, and are good for one use.
 *
 * The relying party follows from the origin: "localhost" for the local page,
 * the machine's ts.net name for the Tailscale page. A key registered on one
 * never verifies on the other.
 */
export class Signer {
  private readonly issued = new Map<string, Issued>();
  /** Checks run one at a time, so two tabs cannot both save the sign counter. */
  private queue: Promise<unknown> = Promise.resolve();
  readonly rpId: string;
  private readonly local: boolean;

  constructor(private readonly deps: SignerDeps) {
    if (ORIGIN.test(deps.origin)) {
      if (deps.passkeys === undefined) throw new Error("the localhost page signs with the local passkey store");
      this.rpId = RP_ID;
      this.local = true;
    } else {
      const remote = REMOTE_ORIGIN.exec(deps.origin);
      if (remote === null) throw new Error(`a signing page must be http://localhost:<port> or https://<machine>.ts.net[:port], not ${deps.origin}`);
      if (deps.remoteKeys === undefined) throw new Error("the Tailscale page signs with the remote key store");
      this.rpId = remote[1] ?? "";
      this.local = false;
    }
  }

  get origin(): string {
    return this.deps.origin;
  }

  private async keys(): Promise<SigningKey[]> {
    if (this.local) {
      const key = await this.deps.passkeys?.read();
      return key === undefined ? [] : [key];
    }
    return (await this.deps.remoteKeys?.forOrigin(this.deps.origin)) ?? [];
  }

  private async saveCounter(key: SigningKey, counter: number): Promise<void> {
    if (this.local) {
      const record = await this.deps.passkeys?.read();
      if (record !== undefined && record.id === key.id) await this.deps.passkeys?.save({ ...record, counter });
      return;
    }
    await this.deps.remoteKeys?.setCounter(key.id, counter);
  }

  async registered(): Promise<boolean> {
    return (await this.keys()).length > 0;
  }

  /**
   * Options for registering a passkey on this page. The local page takes only
   * the first key (replacing one starts with `klyro passkey remove`); the
   * Tailscale page takes up to MAX_REMOTE_KEYS, each only after the server
   * took a one-time enrollment code.
   */
  async registrationOptions(): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = await this.keys();
    if (this.local && existing.length > 0) throw new SignatureError("a passkey is already registered; replace it in Settings, or remove it with `klyro passkey remove` in a terminal");
    if (!this.local && (await this.deps.remoteKeys?.list() ?? []).length >= MAX_REMOTE_KEYS) {
      throw new SignatureError(`at most ${MAX_REMOTE_KEYS} remote passkeys; remove one on Klyro's local Settings page first`);
    }
    return this.newRegistration(existing.map((k) => ({ id: k.id })), false);
  }

  /**
   * Options for registering a new local passkey in place of the current one.
   * The caller first checks that the current passkey signed this replacement;
   * the new one replaces it only through these options.
   */
  async replaceOptions(): Promise<PublicKeyCredentialCreationOptionsJSON> {
    if (!this.local) throw new SignatureError("the passkey is replaced only on the localhost page");
    if (!(await this.registered())) throw new SignatureError("no passkey is registered; register one instead");
    return this.newRegistration([], true);
  }

  /** One set of registration rules for a first passkey and a replacement alike. */
  private async newRegistration(exclude: Array<{ id: string }>, replace: boolean): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const options = await generateRegistrationOptions({
      rpName: "Klyro",
      rpID: this.rpId,
      userName: "owner",
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      ...(exclude.length > 0 ? { excludeCredentials: exclude } : {}),
    });
    this.remember(options.challenge, { kind: "register", expires: this.deps.clock.now() + CHALLENGE_TTL_MS, ...(replace ? { replace: true } : {}) });
    return options;
  }

  async register(response: RegistrationResponseJSON, label = "remote passkey"): Promise<{ id: string }> {
    const challenge = clientChallenge(response.response.clientDataJSON);
    const issued = this.take(challenge, "register");
    const replacing = issued.kind === "register" && issued.replace === true;
    if (this.local && !replacing && (await this.registered())) throw new SignatureError("a passkey is already registered");
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.deps.origin,
        expectedRPID: this.rpId,
        requireUserVerification: true,
      });
    } catch (error) {
      throw new SignatureError(`the passkey was not registered: ${(error as Error).message}`);
    }
    if (!verification.verified) throw new SignatureError("the passkey was not registered: it did not verify");
    const { credential } = verification.registrationInfo;
    const at = new Date(this.deps.clock.now()).toISOString();
    const transports = credential.transports !== undefined ? { transports: [...credential.transports] } : {};
    const publicKey = Buffer.from(credential.publicKey).toString("base64url");
    if (this.local) {
      await this.deps.passkeys?.save({ id: credential.id, publicKey, counter: credential.counter, ...transports, registeredAt: at });
    } else {
      // A remote key never takes the local passkey's id: a stored signature names its key by id alone.
      if (credential.id === (await this.deps.passkeys?.read().catch(() => undefined))?.id) throw new SignatureError("the passkey was not registered: it has the local passkey's id");
      try {
        await this.deps.remoteKeys?.add({
          kind: "webauthn",
          id: credential.id,
          publicKey,
          counter: credential.counter,
          ...transports,
          rpId: this.rpId,
          origin: this.deps.origin,
          label: label.slice(0, 80),
          registeredAt: at,
        });
      } catch (error) {
        throw new SignatureError(`the passkey was not registered: ${(error as Error).message}`);
      }
    }
    return { id: credential.id };
  }

  /** Options to sign one answer. The page passes them to the browser's passkey prompt. */
  async answerOptions(decision: Decision, chosen: string, note: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const keys = await this.keys();
    if (keys.length === 0) throw new SignatureError(this.local ? "no passkey is registered yet; register one on the inbox page" : "no passkey is registered for this page yet");
    if (!decision.posted.options.some((o) => o.id === chosen)) throw new SignatureError(`${decision.posted.id} has no option "${chosen}"`);
    const nonce = randomBytes(16);
    const challenge = answerChallenge(nonce, decision, chosen, note);
    const options = await this.requestOptions(keys, challenge);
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

  /** Options to sign one action: exactly this settings change, or one update. */
  async actionOptions(action: SignedAction): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const keys = await this.keys();
    if (keys.length === 0) throw new SignatureError("no passkey is registered for this page yet");
    const options = await this.requestOptions(keys, actionChallenge(randomBytes(16), this.deps.origin, action));
    this.remember(options.challenge, { kind: "action", expires: this.deps.clock.now() + CHALLENGE_TTL_MS, action: canonicalAction(action) });
    return options;
  }

  /**
   * Checks a signed answer against the challenge issued for it and the
   * decision as it is now. Returns what is stored with the answer.
   */
  verifyAnswer(decision: Decision, chosen: string, note: string, assertion: AuthenticationResponseJSON): Promise<AnswerSignature> {
    return this.serial(() => this.verifyAnswerNow(decision, chosen, note, assertion));
  }

  /** Checks that `assertion` signs exactly `action`; returns the key that signed it. */
  verifyAction(action: SignedAction, assertion: AuthenticationResponseJSON): Promise<{ credentialId: string }> {
    return this.serial(async () => {
      const challenge = clientChallenge(assertion.response.clientDataJSON);
      const issued = this.take(challenge, "action");
      if (issued.kind !== "action" || issued.action !== canonicalAction(action)) throw new SignatureError("the signature is for another change");
      const key = await this.keyFor(assertion);
      const verified = await verifyAssertion(assertion, challenge, this.deps.origin, this.rpId, key, key.counter);
      await this.saveCounter(key, verified.newCounter);
      return { credentialId: key.id };
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async keyFor(assertion: AuthenticationResponseJSON): Promise<SigningKey> {
    const keys = await this.keys();
    if (keys.length === 0) throw new SignatureError("no passkey is registered");
    const key = keys.find((k) => k.id === assertion.id);
    if (key === undefined) throw new SignatureError("the answer was signed with another passkey than the registered one");
    return key;
  }

  private async requestOptions(keys: readonly SigningKey[], challenge: Uint8Array<ArrayBuffer>): Promise<PublicKeyCredentialRequestOptionsJSON> {
    return generateAuthenticationOptions({
      rpID: this.rpId,
      challenge,
      userVerification: "required",
      allowCredentials: keys.map((k) => ({ id: k.id, ...(k.transports !== undefined ? { transports: k.transports as never } : {}) })),
    });
  }

  private async verifyAnswerNow(decision: Decision, chosen: string, note: string, assertion: AuthenticationResponseJSON): Promise<AnswerSignature> {
    const challenge = clientChallenge(assertion.response.clientDataJSON);
    const issued = this.take(challenge, "answer");
    if (issued.kind !== "answer") throw new SignatureError("that challenge was not issued for an answer");
    if (issued.id !== decision.posted.id || issued.chosen !== chosen || issued.note !== note) {
      throw new SignatureError("the signature is for another answer");
    }
    if (issued.digest !== decision.digest) throw new SignatureError(`${decision.posted.id} changed while you were signing; read it again`);
    const key = await this.keyFor(assertion);
    const verified = await verifyAssertion(assertion, challenge, this.deps.origin, this.rpId, key, key.counter);
    await this.saveCounter(key, verified.newCounter);
    return { credentialId: key.id, nonce: issued.nonce, assertion: assertion as unknown as Record<string, unknown> };
  }

  /** Options to sign one change of a role's prompt additions (SPEC "Roles"). */
  async promptOptions(role: string, text: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    // A prompt reaches every later session of its role: only the localhost page changes one.
    if (!this.local) throw new SignatureError("a role's prompt is changed only on the localhost page");
    const key = await this.deps.passkeys?.read();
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
      if (!this.local) throw new SignatureError("a role's prompt is changed only on the localhost page");
      const key = await this.deps.passkeys?.read();
      if (key === undefined) throw new SignatureError("no passkey is registered");
      const challenge = clientChallenge(assertion.response.clientDataJSON);
      const issued = this.take(challenge, "prompt");
      if (issued.kind !== "prompt" || issued.role !== role || issued.text !== text) throw new SignatureError("the signature is for another change");
      const verified = await verifyAssertion(assertion, challenge, this.deps.origin, this.rpId, key, key.counter);
      await this.saveCounter(key, verified.newCounter);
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
  rpId: string,
  key: SigningKey,
  counter: number,
): Promise<{ newCounter: number }> {
  if (assertion.id !== key.id) throw new SignatureError("the answer was signed with another passkey than the registered one");
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: assertion,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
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
 * answer or question changed after signing no longer verifies. The key is
 * found by its id: the local passkey (bound to http://localhost) or a remote
 * passkey (bound to the ts.net origin it was registered on). A signature
 * made on any other origin never counts.
 */
export async function checkSignedAnswer(decision: Decision, passkeys: PasskeyStore, remoteKeys?: RemoteKeyStore): Promise<SignatureCheck> {
  const answer = decision.answer;
  if (answer?.signature === undefined) return { state: "unsigned" };
  const local = await passkeys.read().catch(() => undefined);
  const remote = local?.id === answer.signature.credentialId ? undefined : (await remoteKeys?.list().catch(() => []))?.find((k) => k.id === answer.signature?.credentialId);
  if (local === undefined && remote === undefined) return { state: "invalid", why: "no passkey is registered" };
  if (local?.id !== answer.signature.credentialId && remote === undefined) return { state: "invalid", why: "signed with another passkey than the registered one" };
  const assertion = answer.signature.assertion as unknown as AuthenticationResponseJSON;
  try {
    const origin = clientOrigin(assertion.response.clientDataJSON);
    if (remote === undefined) {
      if (!ORIGIN.test(origin)) return { state: "invalid", why: `signed on ${origin || "an unknown page"}, not the local inbox` };
    } else if (origin !== remote.origin) {
      return { state: "invalid", why: `signed on ${origin || "an unknown page"}, not ${remote.origin} where that passkey was registered` };
    }
    const key = (remote ?? local) as SigningKey;
    const challenge = Buffer.from(answerChallenge(Buffer.from(answer.signature.nonce, "base64url"), decision, answer.chosen, answer.note)).toString("base64url");
    // The counter was checked when the answer was signed; here only the signature itself is.
    await verifyAssertion(assertion, challenge, origin, remote?.rpId ?? RP_ID, key, 0);
    return { state: "signed" };
  } catch (error) {
    return { state: "invalid", why: (error as Error).message };
  }
}

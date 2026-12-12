import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";

/**
 * Keys that sign from the owner's other devices over Tailscale (SPEC
 * "Remote signing"). Each is bound to the origin it was registered on, so a
 * signature made for one origin never counts for another.
 *
 * Today the only kind is a WebAuthn passkey bound to the machine's ts.net
 * name. The schema is a union on `kind` so a native app's device key (a P-256
 * key in the phone's Secure Enclave) can join it later without changing
 * the files that already exist.
 */
export const MAX_REMOTE_KEYS = 5;

const webauthnKey = z.strictObject({
  kind: z.literal("webauthn"),
  id: z.string().min(1),
  /** COSE public key, base64url. */
  publicKey: z.string(),
  counter: z.number().int().min(0),
  transports: z.array(z.string()).optional(),
  /** The relying party: the machine's ts.net name. */
  rpId: z.string().min(1),
  /** The exact page origin the key signs for, e.g. https://mac.tail1234.ts.net:8443. */
  origin: z.string().regex(/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/),
  label: z.string().max(80),
  registeredAt: z.iso.datetime(),
});
export type RemoteKey = z.infer<typeof webauthnKey>;

const fileSchema = z.strictObject({ keys: z.array(webauthnKey).max(MAX_REMOTE_KEYS) });

/** `<state>/remote-keys.json`: public keys and sign counters only. */
export class RemoteKeyStore {
  constructor(
    readonly file: string,
    private readonly clock: Clock,
  ) {}

  async list(): Promise<RemoteKey[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    return fileSchema.parse(JSON.parse(text)).keys;
  }

  /** Keys bound to one origin: the ones that may sign on that page. */
  async forOrigin(origin: string): Promise<RemoteKey[]> {
    return (await this.list()).filter((k) => k.origin === origin);
  }

  async add(key: RemoteKey): Promise<void> {
    await this.change((keys) => {
      if (keys.some((k) => k.id === key.id)) throw new Error("that passkey is already registered");
      if (keys.length >= MAX_REMOTE_KEYS) throw new Error(`at most ${MAX_REMOTE_KEYS} remote passkeys; remove one with \`klyro remote keys remove <id>\``);
      return [...keys, key];
    });
  }

  async setCounter(id: string, counter: number): Promise<void> {
    await this.change((keys) => keys.map((k) => (k.id === id ? { ...k, counter } : k)));
  }

  /** Removes one key, by id or by a prefix of at least 6 characters. */
  async remove(idOrPrefix: string): Promise<RemoteKey | undefined> {
    let removed: RemoteKey | undefined;
    await this.change((keys) => {
      const matches = keys.filter((k) => k.id === idOrPrefix || (idOrPrefix.length >= 6 && k.id.startsWith(idOrPrefix)));
      if (matches.length > 1) throw new Error(`"${idOrPrefix}" names more than one key; give more of its id`);
      removed = matches[0];
      return keys.filter((k) => k !== removed);
    });
    return removed;
  }

  private async change(apply: (keys: RemoteKey[]) => RemoteKey[]): Promise<void> {
    await withLock(`${this.file}.lock`, { clock: this.clock, waitMs: 10_000, retryMs: 50 }, async () => {
      const next = apply(await this.list());
      await writeFileAtomic(this.file, `${JSON.stringify({ keys: next }, null, 2)}\n`);
    });
  }
}

/** How long a code from `klyro remote enroll` stays good. */
export const ENROLL_TTL_MS = 10 * 60_000;
/** Wrong codes before the outstanding one is thrown away. */
export const ENROLL_MAX_TRIES = 5;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 10;

const enrollSchema = z.strictObject({
  /** sha256 of the code; the code itself is shown once and never stored. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  expires: z.number().int(),
  tries: z.number().int().min(0),
});

export class EnrollmentError extends Error {}

/**
 * One-time codes that let a phone register a remote passkey. The owner makes
 * one on Klyro's local Settings page (signed with the local passkey) or with
 * `klyro remote enroll` in a terminal on Klyro's machine, so a
 * device that only holds the owner's Tailscale login cannot add a key of its
 * own. A code is good for one registration, for ten minutes, and dies after
 * five wrong guesses.
 */
export class EnrollmentStore {
  constructor(
    readonly file: string,
    private readonly clock: Clock,
  ) {}

  /** Makes a new code, replacing any outstanding one. */
  async issue(): Promise<{ code: string; expires: number }> {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const expires = this.clock.now() + ENROLL_TTL_MS;
    await withLock(`${this.file}.lock`, { clock: this.clock, waitMs: 10_000, retryMs: 50 }, () =>
      writeFileAtomic(this.file, `${JSON.stringify({ hash: hashCode(code), expires, tries: 0 })}\n`),
    );
    return { code: `${code.slice(0, 5)}-${code.slice(5)}`, expires };
  }

  /** Takes the code: true once for the right code, before it expires; a wrong one counts against it. */
  async take(code: string): Promise<void> {
    await withLock(`${this.file}.lock`, { clock: this.clock, waitMs: 10_000, retryMs: 50 }, async () => {
      const current = await this.read();
      if (current === undefined || current.expires <= this.clock.now()) {
        await rm(this.file, { force: true });
        throw new EnrollmentError("no enrollment code is waiting; generate one on Klyro's local Settings page");
      }
      const given = Buffer.from(hashCode(normalizeCode(code)), "hex");
      if (!timingSafeEqual(given, Buffer.from(current.hash, "hex"))) {
        const tries = current.tries + 1;
        if (tries >= ENROLL_MAX_TRIES) await rm(this.file, { force: true });
        else await writeFileAtomic(this.file, `${JSON.stringify({ ...current, tries })}\n`);
        throw new EnrollmentError(tries >= ENROLL_MAX_TRIES ? "wrong code; too many tries, so the code was thrown away" : "wrong code");
      }
      await rm(this.file, { force: true });
    });
  }

  private async read(): Promise<z.infer<typeof enrollSchema> | undefined> {
    try {
      return enrollSchema.parse(JSON.parse(await readFile(this.file, "utf8")));
    } catch {
      // Missing, or torn by a crash: either way no code waits.
      return undefined;
    }
  }
}

function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function hashCode(code: string): string {
  return createHash("sha256").update(`klyro-enroll\0${code}`).digest("hex");
}

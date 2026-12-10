/**
 * WebAuthn from the JSON the server sends. Uses the browser's own
 * PublicKeyCredential.parse*FromJSON and toJSON, so no library is needed.
 */
interface JsonCredentialStatics {
  parseCreationOptionsFromJSON(options: unknown): PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON(options: unknown): PublicKeyCredentialRequestOptions;
}

interface JsonCredential {
  toJSON(): unknown;
}

function statics(): JsonCredentialStatics | undefined {
  const pkc = (globalThis as { PublicKeyCredential?: Partial<JsonCredentialStatics> }).PublicKeyCredential;
  if (pkc === undefined || typeof pkc.parseCreationOptionsFromJSON !== "function" || typeof pkc.parseRequestOptionsFromJSON !== "function") {
    return undefined;
  }
  return pkc as JsonCredentialStatics;
}

export function passkeysSupported(): boolean {
  return statics() !== undefined;
}

const UNSUPPORTED = "this browser cannot use passkeys from this page; use a current Safari, Chrome or Firefox";

export async function createPasskey(options: unknown): Promise<unknown> {
  const s = statics();
  if (s === undefined) throw new Error(UNSUPPORTED);
  const credential = (await navigator.credentials.create({ publicKey: s.parseCreationOptionsFromJSON(options) })) as JsonCredential | null;
  if (credential === null) throw new Error("no passkey was created");
  return credential.toJSON();
}

export async function signWithPasskey(options: unknown): Promise<unknown> {
  const s = statics();
  if (s === undefined) throw new Error(UNSUPPORTED);
  const credential = (await navigator.credentials.get({ publicKey: s.parseRequestOptionsFromJSON(options) })) as JsonCredential | null;
  if (credential === null) throw new Error("nothing was signed");
  return credential.toJSON();
}

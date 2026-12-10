import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Decision, digestOf } from "../src/decisions/model.js";
import { checkSignedAnswer, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { BLIND_TIMEOUT_MS } from "../src/decisions/blind.js";
import { Inbox } from "../src/decisions/inbox.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { sampleDecision } from "./decision-fixtures.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { FakeClock, tempDir } from "./helpers.js";


async function world() {
  const dir = await tempDir();
  const clock = new FakeClock();
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock, waitForChange: async (_d, ms) => clock.sleep(ms) });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
  return { dir, clock, store, passkeys, signer };
}

describe("DecisionStore", () => {
  it("posts, repeats the same post as a no-op, and refuses other content under the same id", async () => {
    const { store } = await world();
    const first = await store.post(sampleDecision({ id: "cache" }));
    expect(first.created).toBe(true);
    expect(first.decision.status).toBe("open");
    expect((await store.post(sampleDecision({ id: "cache" }))).created).toBe(false);
    await expect(store.post(sampleDecision({ id: "cache", question: "Other?" }))).rejects.toThrow(/already posted with other content/);
  });

  it("lists every problem with an incomplete decision", async () => {
    const { store } = await world();
    await expect(
      store.post(sampleDecision({ evidence: [], recommended: "zip", options: [{ id: "a", label: "Option A", effect: "x", example: "y" }] })),
    ).rejects.toThrow(/evidence[\s\S]*options[\s\S]*Option A[\s\S]*recommended: must be one of/);
  });

  it("continues a withdrawn id as id-2", async () => {
    const { store } = await world();
    await store.post(sampleDecision({ id: "cache" }));
    await store.withdraw("cache", "the brief changed");
    const again = await store.post(sampleDecision({ id: "cache" }));
    expect(again.decision.posted.id).toBe("cache-2");
    expect((await store.latest("cache"))?.posted.id).toBe("cache-2");
  });

  it("lets an answer change until it is acted on, then freezes it", async () => {
    const { store } = await world();
    await store.post(sampleDecision({ id: "cache" }));
    await store.answer("cache", { chosen: "none", by: "page" });
    await store.answer("cache", { chosen: "disk", note: " go ", by: "page" });
    await expect(store.acted("cache", "none")).rejects.toThrow(/now answered "disk"/);
    const acted = await store.acted("cache", "disk");
    expect(acted.answer).toMatchObject({ chosen: "disk", note: "go" });
    await expect(store.answer("cache", { chosen: "none", by: "page" })).rejects.toThrow(/already acted on/);
    await expect(store.withdraw("cache", "x")).rejects.toThrow(/already acted on/);
  });

  it("refuses an answer to a withdrawn or changed decision, or an option it does not have", async () => {
    const { store } = await world();
    const { decision } = await store.post(sampleDecision({ id: "cache" }));
    await expect(store.answer("cache", { chosen: "zip", by: "page" })).rejects.toThrow(/no option "zip"/);
    await expect(store.answer("cache", { chosen: "disk", by: "page", digest: "old" })).rejects.toThrow(/changed since you read it/);
    await store.answer("cache", { chosen: "disk", by: "page", digest: decision.digest });
    await store.post(sampleDecision({ id: "other" }));
    await store.withdraw("other", "not needed");
    await expect(store.answer("other", { chosen: "disk", by: "page" })).rejects.toThrow(/was withdrawn/);
  });

  it("waits until the decision is answered, or the time is up", async () => {
    const { store, clock } = await world();
    await store.post(sampleDecision({ id: "cache" }));
    const timedOut = await store.wait("cache", 60_000);
    expect(timedOut.status).toBe("open");
    expect(clock.now()).toBeGreaterThanOrEqual(60_000);

    // A waiter that returns only when the test says the folder changed.
    let changed: () => void = () => {};
    let waits = 0;
    const watched = new DecisionStore({
      dir: join(dirname(store["deps"].dir), "decisions"),
      clock,
      waitForChange: () =>
        new Promise<void>((resolve) => {
          waits += 1;
          changed = resolve;
        }),
    });
    const waiting = watched.wait("cache", 60 * 60_000);
    await expect.poll(() => waits).toBe(1);
    await store.answer("cache", { chosen: "disk", by: "cli" });
    changed();
    expect((await waiting).status).toBe("answered");
    expect(waits).toBe(1);
  });

  it("refuses ids that could leave the decisions folder", async () => {
    const { store } = await world();
    await expect(store.get("../passkey")).rejects.toThrow(/not a decision id/);
  });
});

describe("blind pick in the inbox", () => {
  it("runs once for the post that created the decision, and shows a cut-off pick as failed", async () => {
    const { store, passkeys, clock, dir } = await world();
    let picks = 0;
    const inbox = new Inbox({
      store,
      passkeys,
      registry: new TrackRegistry(join(dir, "tracks.json")),
      events: { append: async () => {} } as never,
      blindPick: async () => {
        picks += 1;
        return { state: "done", picked: "none", reason: "r" };
      },
      url: "u",
      now: () => clock.now(),
    });
    await inbox.post(sampleDecision({ id: "a", important: true }));
    await inbox.post(sampleDecision({ id: "a", important: true }));
    expect(picks).toBe(1);

    await store.post(sampleDecision({ id: "b", important: true }));
    expect((await inbox.view("b")).decision.blindPick).toEqual({ state: "pending" });
    clock.advance(BLIND_TIMEOUT_MS + 61_000);
    expect((await inbox.view("b")).decision.blindPick).toMatchObject({ state: "failed" });
  });
});

describe("passkey signing", () => {
  async function registered() {
    const w = await world();
    const key = new SoftAuthenticator();
    await w.signer.register(key.register(await w.signer.registrationOptions()) as never);
    return { ...w, key };
  }

  async function signedAnswer(w: Awaited<ReturnType<typeof registered>>, decision: Decision, chosen: string, note = "") {
    const options = await w.signer.answerOptions(decision, chosen, note);
    return w.signer.verifyAnswer(decision, chosen, note, w.key.sign(options) as never);
  }

  it("registers one passkey and refuses a second", async () => {
    const w = await registered();
    expect(await w.signer.registered()).toBe(true);
    await expect(w.signer.registrationOptions()).rejects.toThrow(/already registered/);
  });

  it("signs an answer that still verifies later from the files alone", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const signature = await signedAnswer(w, decision, "disk", "ship it");
    const answered = await w.store.answer("merge-x", { chosen: "disk", note: "ship it", by: "page", signature });
    expect(await checkSignedAnswer(answered, w.passkeys)).toEqual({ state: "signed" });
  });

  it("stops verifying once the answer or the question changed after signing", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const signature = await signedAnswer(w, decision, "disk");
    const answered = await w.store.answer("merge-x", { chosen: "disk", by: "page", signature });
    const swapped: Decision = { ...answered, answer: { ...answered.answer!, chosen: "none" } };
    expect(await checkSignedAnswer(swapped, w.passkeys)).toMatchObject({ state: "invalid" });
    const posted = { ...answered.posted, question: "Something else?" };
    const edited: Decision = { ...answered, posted, digest: digestOf(posted) };
    expect(await checkSignedAnswer(edited, w.passkeys)).toMatchObject({ state: "invalid" });
  });

  it("refuses a reused challenge, another answer, a changed decision, another origin and a skipped Touch ID", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const options = await w.signer.answerOptions(decision, "disk", "");
    const assertion = w.key.sign(options);
    await expect(w.signer.verifyAnswer(decision, "none", "", assertion as never)).rejects.toThrow(/for another answer/);
    // The failed attempt used the challenge up.
    await expect(w.signer.verifyAnswer(decision, "disk", "", assertion as never)).rejects.toThrow(/not issued here, or was already used/);

    const again = await w.signer.answerOptions(decision, "disk", "");
    const posted = { ...decision.posted, why: "changed" };
    await expect(w.signer.verifyAnswer({ ...decision, posted, digest: digestOf(posted) }, "disk", "", w.key.sign(again) as never)).rejects.toThrow(
      /changed while you were signing/,
    );

    const other = await w.signer.answerOptions(decision, "disk", "");
    await expect(w.signer.verifyAnswer(decision, "disk", "", w.key.sign(other, { origin: "http://evil.example" }) as never)).rejects.toThrow(
      /does not verify/,
    );

    w.key.userVerified = false;
    const noTouch = await w.signer.answerOptions(decision, "disk", "");
    await expect(w.signer.verifyAnswer(decision, "disk", "", w.key.sign(noTouch) as never)).rejects.toThrow(/does not verify/);
  });

  it("refuses an expired challenge and a cloned key whose counter went back", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const late = await w.signer.answerOptions(decision, "disk", "");
    await w.clock.sleep(121_000);
    await expect(w.signer.verifyAnswer(decision, "disk", "", w.key.sign(late) as never)).rejects.toThrow(/took too long/);

    await signedAnswer(w, decision, "disk");
    w.key.counter = 0;
    const replay = await w.signer.answerOptions(decision, "disk", "");
    await expect(w.signer.verifyAnswer(decision, "disk", "", w.key.sign(replay) as never)).rejects.toThrow(/does not verify/);
  });

  it("treats an unsigned answer as unsigned, and one signed by a replaced key as invalid", async () => {
    const w = await registered();
    const { decision } = await w.store.post(sampleDecision({ id: "merge-x", askFirst: "merge" }));
    const signature = await signedAnswer(w, decision, "disk");
    const answered = await w.store.answer("merge-x", { chosen: "disk", by: "page", signature });
    expect(await checkSignedAnswer({ ...answered, answer: { ...answered.answer!, signature: undefined } as never }, w.passkeys)).toEqual({
      state: "unsigned",
    });
    const file = join(w.dir, "passkey.json");
    const record = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...record, id: "another" }));
    expect(await checkSignedAnswer(answered, w.passkeys)).toMatchObject({ state: "invalid", why: /another passkey/ });
  });
});

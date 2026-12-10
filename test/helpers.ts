import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { Clock } from "../src/clock.js";
import type { Runner, RunResult } from "../src/exec.js";
import { resolvePaths, type KlyroPaths } from "../src/paths.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "klyro-test-"));
  dirs.push(dir);
  return dir;
}

export async function tempPaths(): Promise<KlyroPaths> {
  const root = await tempDir();
  return resolvePaths({ KLYRO_CONFIG_DIR: join(root, "config"), KLYRO_STATE_DIR: join(root, "state") }, root);
}

/** A clock that only moves when the code under test sleeps or the test advances it. */
export class FakeClock implements Clock {
  readonly sleeps: number[] = [];
  constructor(public time = Date.UTC(2026, 11, 10, 12, 0, 0)) {}
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.time += ms;
  }
  advance(ms: number): void {
    this.time += ms;
  }
}

export interface FakeCall {
  readonly program: string;
  readonly args: readonly string[];
}

/** A Runner that records calls and answers from a handler. */
export function fakeRunner(handler: (program: string, args: readonly string[]) => Partial<RunResult> | undefined) {
  const calls: FakeCall[] = [];
  const run: Runner = async (program, args) => {
    calls.push({ program, args: [...args] });
    const result = handler(program, args) ?? { code: 127, stderr: `${program}: not found` };
    return { code: result.code ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  return { run, calls };
}

/** A fetch that answers GitHub GraphQL queries with `data`, or a given status. */
export function fakeGraphQlFetch(answer: { status?: number; body: unknown; headers?: Record<string, string> }) {
  const requests: Array<{ url: string; authorization: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), authorization: headers.get("authorization") });
    return new Response(JSON.stringify(answer.body), {
      status: answer.status ?? 200,
      headers: { "content-type": "application/json", ...answer.headers },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

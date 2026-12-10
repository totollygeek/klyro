import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatReport, runDoctor, type DoctorDeps } from "../src/doctor.js";
import { createGitHubClient, fetchViewer } from "../src/github/client.js";
import { NoTokenError, resolveToken } from "../src/github/token.js";
import { fakeGraphQlFetch, fakeRunner, tempPaths } from "./helpers.js";

const viewerBody = {
  data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } },
};

const allToolsWork = (program: string) => ({ code: 0, stdout: `${program} 1.0\nmore` });

async function deps(overrides: Partial<DoctorDeps> = {}): Promise<DoctorDeps> {
  return {
    env: { GITHUB_TOKEN: "test-token" },
    paths: await tempPaths(),
    run: fakeRunner(allToolsWork).run,
    platform: "darwin",
    nodeVersion: "v26.13.1",
    github: { fetch: fakeGraphQlFetch({ body: viewerBody }).fetch, throttle: false },
    ...overrides,
  };
}

describe("runDoctor", () => {
  it("passes every check on a healthy setup", async () => {
    const d = await deps();
    const home = dirname(d.paths.configDir);
    await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
    for (const job of ["runner", "clerk", "inbox", "daily"]) await writeFile(join(home, "Library", "LaunchAgents", `dev.klyro.${job}.plist`), "");
    const results = await runDoctor({ ...d, home });
    expect(results.filter((r) => r.status !== "ok")).toEqual([]);
    expect(results.map((r) => r.name)).toEqual(["node", "platform", "git", "gh", "tmux", "claude", "config", "state dir", "jobs", "snapshots", "github"]);
    expect(results.find((r) => r.name === "github")?.detail).toBe(
      "signed in as octo (token from GITHUB_TOKEN); 4900/5000 API points left",
    );
    expect(results.find((r) => r.name === "tmux")?.detail).toBe("tmux 1.0");
  });

  it("fails an old Node, a missing tool, a broken config and an unsupported platform", async () => {
    const d = await deps({
      nodeVersion: "v24.11.0",
      platform: "win32",
      run: fakeRunner((program) => (program === "tmux" ? undefined : allToolsWork(program))).run,
    });
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, '{"maxWorkingSessions": "lots"}');
    const failed = (await runDoctor(d)).filter((r) => r.status === "fail").map((r) => r.name);
    expect(failed).toEqual(["node", "platform", "tmux", "config", "jobs"]);
  });

  it("passes on Linux with the systemd units enabled, and warns when lingering is off", async () => {
    let linger = "yes";
    const show = "LoadState=loaded\nActiveState=active\nSubState=waiting\nUnitFileState=enabled\nExecMainStatus=0\nExecMainExitTimestampMonotonic=5\n";
    const run = fakeRunner((program, args) => {
      if (program === "systemctl") return { code: 0, stdout: show };
      if (program === "loginctl") return { code: 0, stdout: `${linger}\n` };
      return allToolsWork(program);
    }).run;
    const d = await deps({ platform: "linux", run });
    const home = dirname(d.paths.configDir);
    const units = join(home, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    for (const job of ["runner", "clerk", "inbox", "daily"]) await writeFile(join(units, `klyro-${job}.service`), "");
    for (const job of ["runner", "clerk", "daily"]) await writeFile(join(units, `klyro-${job}.timer`), "");
    const results = await runDoctor({ ...d, home });
    expect(results.filter((r) => r.status !== "ok")).toEqual([]);
    expect(results.find((r) => r.name === "platform")?.detail).toBe("linux, jobs via systemd");
    linger = "no";
    expect((await runDoctor({ ...d, home })).find((r) => r.name === "jobs")).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("loginctl enable-linger"),
    });
  });

  it("warns when the scheduled jobs are not installed", async () => {
    const d = await deps();
    const results = await runDoctor({ ...d, home: dirname(d.paths.configDir) });
    expect(results.find((r) => r.name === "jobs")).toMatchObject({ status: "warn", detail: "runner, clerk, inbox, daily not scheduled; run `klyro install`" });
  });

  it("warns when the API points are nearly used up", async () => {
    const low = { data: { ...viewerBody.data, rateLimit: { remaining: 10, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } };
    const results = await runDoctor(await deps({ github: { fetch: fakeGraphQlFetch({ body: low }).fetch, throttle: false } }));
    expect(results.find((r) => r.name === "github")).toMatchObject({ status: "warn", detail: expect.stringContaining("resets") });
  });

  it("fails GitHub when no token exists, and never prints a token", async () => {
    const results = await runDoctor(
      await deps({ env: {}, run: fakeRunner((program, args) => (program === "gh" && args[0] === "auth" ? { code: 1 } : allToolsWork(program))).run }),
    );
    expect(results.find((r) => r.name === "github")).toMatchObject({ status: "fail", detail: new NoTokenError().message });
    expect(formatReport(results)).not.toContain("test-token");
  });

  it("fails GitHub on bad credentials", async () => {
    const results = await runDoctor(
      await deps({ github: { fetch: fakeGraphQlFetch({ status: 401, body: { message: "Bad credentials" } }).fetch, throttle: false } }),
    );
    expect(results.find((r) => r.name === "github")).toMatchObject({ status: "fail" });
  });
});

describe("resolveToken", () => {
  it("prefers GITHUB_TOKEN, then GH_TOKEN, then gh auth token", async () => {
    const gh = fakeRunner(() => ({ code: 0, stdout: "from-gh\n" }));
    expect(await resolveToken({ GITHUB_TOKEN: "a", GH_TOKEN: "b" }, gh.run)).toEqual({ token: "a", source: "GITHUB_TOKEN" });
    expect(await resolveToken({ GH_TOKEN: " b " }, gh.run)).toEqual({ token: "b", source: "GH_TOKEN" });
    expect(await resolveToken({}, gh.run)).toEqual({ token: "from-gh", source: "gh auth token" });
    expect(gh.calls).toEqual([{ program: "gh", args: ["auth", "token"] }]);
  });
});

describe("GitHub client", () => {
  it("sends the token and reads the viewer", async () => {
    const fake = fakeGraphQlFetch({ body: viewerBody });
    const client = createGitHubClient({ token: "secret", fetch: fake.fetch, onWarn: () => {}, throttle: false });
    expect((await fetchViewer(client)).login).toBe("octo");
    expect(fake.requests[0]).toEqual({ url: "https://api.github.com/graphql", authorization: "token secret" });
  });
});

describe("formatReport", () => {
  it("aligns names and marks failures", () => {
    expect(
      formatReport([
        { name: "node", status: "ok", detail: "v22" },
        { name: "github", status: "fail", detail: "no token" },
      ]),
    ).toBe("ok    node    v22\nFAIL  github  no token");
  });
});

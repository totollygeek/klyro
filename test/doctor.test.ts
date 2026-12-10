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
    expect(results.map((r) => r.name)).toEqual(["node", "platform", "git", "gh", "tmux", "claude", "config", "state dir", "jobs", "scanners", "snapshots", "triage", "github"]);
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

  it("warns which quality gate scanners are missing, with install hints, and which one is required", async () => {
    const run = fakeRunner((program) => (program === "gitleaks" || program === "semgrep" ? undefined : allToolsWork(program))).run;
    const result = (await runDoctor(await deps({ run }))).find((r) => r.name === "scanners");
    expect(result?.status).toBe("warn");
    expect(result?.detail).toBe(
      "not installed: gitleaks (required: klyro/security cannot pass without it; brew install gitleaks), semgrep (optional; pipx install semgrep (or brew install semgrep))",
    );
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

describe("doctor's klyro check", () => {
  const HEAD = "a".repeat(40);
  const OLD = "b".repeat(40);

  async function freshness(answers: { behind?: string; upstream?: boolean; fetch?: boolean; git?: boolean; stamp?: object | undefined }) {
    const root = dirname((await tempPaths()).configDir);
    if (answers.stamp !== undefined) {
      await mkdir(join(root, "dist"), { recursive: true });
      await writeFile(join(root, "dist", "build.json"), JSON.stringify(answers.stamp));
    }
    const run = fakeRunner((program, args) => {
      if (program !== "git") return allToolsWork(program);
      if (answers.git === false) return { code: 128, stderr: "fatal: not a git repository" };
      const command = args.slice(2).join(" ");
      if (command === "rev-parse --show-toplevel") return { code: 0, stdout: `${root}\n` };
      if (command === "rev-parse HEAD") return { code: 0, stdout: `${HEAD}\n` };
      if (command.startsWith("rev-parse --abbrev-ref")) return answers.upstream === false ? { code: 128, stderr: "no upstream" } : { code: 0, stdout: "origin/main\n" };
      if (command === "fetch --quiet") return answers.fetch === false ? { code: 128, stderr: "offline" } : { code: 0 };
      if (command === "rev-list --count HEAD..@{u}") return { code: 0, stdout: `${answers.behind ?? "0"}\n` };
      return allToolsWork(program);
    }).run;
    const results = await runDoctor(await deps({ run, root }));
    return { root, check: results.find((r) => r.name === "klyro") };
  }

  it("is ok on a current clone and build", async () => {
    const { root, check } = await freshness({ stamp: { commit: HEAD, dirty: false } });
    expect(check).toEqual({ name: "klyro", status: "ok", detail: `aaaaaaa in ${root}, tracking origin/main` });
  });

  it("warns when the clone is behind or dist/ is from another commit", async () => {
    const { check } = await freshness({ behind: "3", stamp: { commit: OLD, dirty: false } });
    expect(check?.status).toBe("warn");
    expect(check?.detail).toBe(
      "3 commits behind origin/main; run `klyro update`; dist/ was built from bbbbbbb but the checkout is at aaaaaaa; run `klyro update`",
    );
  });

  it("warns on a build with no stamp, and says when the remote could not be fetched", async () => {
    expect((await freshness({ fetch: false })).check?.detail).toBe("dist/ has no build stamp; run `klyro update`");
    const offline = await freshness({ fetch: false, stamp: { commit: HEAD, dirty: true } });
    expect(offline.check?.detail).toBe(`aaaaaaa in ${offline.root}, tracking origin/main (could not fetch it), built with local changes`);
  });

  it("says a behind count may be stale when the fetch failed", async () => {
    const { check } = await freshness({ behind: "1", fetch: false, stamp: { commit: HEAD, dirty: false } });
    expect(check?.detail).toBe("1 commit behind origin/main as last fetched (could not fetch it now); run `klyro update`");
  });

  it("skips a folder that is not a git checkout and a branch with no upstream", async () => {
    const plain = await freshness({ git: false });
    expect(plain.check).toEqual({ name: "klyro", status: "ok", detail: `${plain.root} is not a git checkout; not checked` });
    const local = await freshness({ upstream: false, stamp: { commit: HEAD, dirty: false } });
    expect(local.check?.detail).toBe(`aaaaaaa in ${local.root}`);
  });
});

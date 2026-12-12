import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { protectionGaps } from "../src/github/protection.js";
import { fixText, formatReport, PROTECTION_CACHE_MS, runDoctor, SANDBOX_CACHE_MS, tmuxTooOld, type DoctorDeps } from "../src/doctor.js";
import { SearchCache } from "../src/github/search-cache.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { trackKey } from "../src/tracks/service.js";
import { createGitHubClient, fetchViewer } from "../src/github/client.js";
import { NoTokenError, resolveToken } from "../src/github/token.js";
import { FakeClock, fakeGraphQlFetch, fakeRunner, tempPaths } from "./helpers.js";

const viewerBody = {
  data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } },
};

const allToolsWork = (program: string) => ({ code: 0, stdout: program === "claude" ? "2.1.336 (Claude Code)\n" : program === "tmux" ? "tmux 3.5a\n" : `${program} 1.0\nmore` });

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
    expect(results.map((r) => r.name)).toEqual(["node", "platform", "git", "gh", "tmux", "claude", "config", "state dir", "jobs", "scanners", "snapshots", "triage", "sandbox", "disk", "remote", "github", "branch protection"]);
    expect(results.find((r) => r.name === "github")?.detail).toBe(
      "signed in as octo (token from GITHUB_TOKEN); 4900/5000 API points left",
    );
    expect(results.find((r) => r.name === "tmux")?.detail).toBe("tmux 3.5a");
  });

  it("warns on a tmux older than 3.2, which the web terminal needs", async () => {
    expect(["tmux 3.1c", "tmux 2.9", "tmux 1.0"].map(tmuxTooOld)).toEqual([true, true, true]);
    expect(["tmux 3.2", "tmux 3.8a", "tmux 4.0", "tmux master", "tmux next-3.6"].map(tmuxTooOld)).toEqual([false, false, false, false, false]);
    const d = await deps({ run: fakeRunner((program) => (program === "tmux" ? { code: 0, stdout: "tmux 3.1c\n" } : allToolsWork(program))).run });
    expect((await runDoctor(d)).find((r) => r.name === "tmux")).toMatchObject({ status: "warn", detail: "tmux 3.1c: the Sessions page's terminal needs tmux 3.2 or newer" });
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
    const jobs = (await runDoctor({ ...d, home })).find((r) => r.name === "jobs");
    expect(jobs).toMatchObject({ status: "warn", fixes: [{ kind: "command", command: "loginctl enable-linger $USER" }] });
    // The command is named once, in the fix, not again in the detail.
    expect(jobs?.detail).not.toContain("loginctl");
    expect(formatReport(jobs === undefined ? [] : [jobs]).match(/loginctl enable-linger/g)).toHaveLength(1);
    // With a job missing too, the two warnings and the fixes read as one line.
    await rm(join(units, "klyro-daily.service"));
    const both = (await runDoctor({ ...d, home })).find((r) => r.name === "jobs");
    expect(formatReport(both === undefined ? [] : [both])).toContain(
      "daily not scheduled; these jobs stop when you log out, and after a reboot; run `klyro install` and `loginctl enable-linger $USER`",
    );
    // Every command is needed, so the terminal joins them with "and".
    expect(fixText([{ kind: "command", command: "brew install gitleaks", why: "" }, { kind: "command", command: "brew install semgrep", why: "" }])).toBe("; run `brew install gitleaks` and `brew install semgrep`");
  });

  it("warns when the scheduled jobs are not installed", async () => {
    const d = await deps();
    const results = await runDoctor({ ...d, home: dirname(d.paths.configDir) });
    const jobs = results.find((r) => r.name === "jobs");
    expect(jobs).toMatchObject({ status: "warn", detail: "runner, clerk, inbox, daily not scheduled" });
    // The Health page shows a button for it; the terminal shows the command.
    expect(jobs?.fixes).toEqual([{ kind: "action", action: "install", label: "Install the scheduled jobs", command: "klyro install" }]);
    expect(formatReport(results)).toContain("runner, clerk, inbox, daily not scheduled; run `klyro install`");
  });

  it("checks Klyro's tailscale serve route only while remote access is on", async () => {
    const host = "mac.tail1234.ts.net";
    let serve: unknown = {};
    const run = fakeRunner((program, args) => {
      if (program !== "tailscale") return allToolsWork(program);
      if (args[0] === "status") return { stdout: JSON.stringify({ BackendState: "Running", Self: { TailscaleIPs: ["100.64.0.2"], DNSName: `${host}.`, UserID: 1 }, User: { "1": { LoginName: "o@x" } } }) };
      return { stdout: JSON.stringify(serve) };
    });
    const d = await deps({ run: run.run });
    expect((await runDoctor(d)).find((r) => r.name === "remote")).toEqual({ name: "remote", status: "ok", detail: "off" });
    expect(run.calls.some((c) => c.program === "tailscale")).toBe(false);
    await mkdir(d.paths.configDir, { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({ remote: { enabled: true, login: "o@x" } }));
    await mkdir(d.paths.stateDir, { recursive: true });
    await writeFile(join(d.paths.stateDir, "remote-serve.json"), JSON.stringify({ host, port: 8443, backend: "http://127.0.0.1:6780", adopted: false, addedAt: "2026-12-10T12:00:00.000Z" }));
    expect((await runDoctor(d)).find((r) => r.name === "remote")).toMatchObject({ status: "warn", detail: expect.stringContaining("missing") });
    serve = { TCP: { "8443": { HTTPS: true } }, Web: { [`${host}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:6780" } } } } };
    expect((await runDoctor(d)).find((r) => r.name === "remote")).toMatchObject({ status: "ok", detail: `on for o@x: https://${host}:8443 → http://127.0.0.1:6780; no remote passkeys` });
    serve = { TCP: { "8443": { HTTPS: true } }, Web: { [`${host}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } } } } };
    expect((await runDoctor(d)).find((r) => r.name === "remote")).toMatchObject({ status: "warn", detail: expect.stringContaining("points elsewhere") });
  });

  it("warns which quality gate scanners are missing, with install hints, and which one is required", async () => {
    const run = fakeRunner((program) => (program === "gitleaks" || program === "semgrep" ? undefined : allToolsWork(program))).run;
    const result = (await runDoctor(await deps({ run }))).find((r) => r.name === "scanners");
    expect(result?.status).toBe("warn");
    expect(result?.detail).toBe("not installed: gitleaks (required: klyro/security cannot pass without it), semgrep (optional)");
    // Installing a program is the owner's to do: shown as commands to copy, with why.
    expect(result?.fixes?.map((f) => (f.kind === "command" ? f.command : f.kind))).toEqual(["brew install gitleaks", "pipx install semgrep"]);
    expect(result?.fixes?.[1]).toMatchObject({ kind: "command", why: expect.stringContaining("(or `brew install semgrep`)") });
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

  it("fails the sandbox where workers cannot get it or Claude Code is too old, and warns where they run guard-only", async () => {
    const noBwrap = fakeRunner((program) => (program === "bwrap" ? undefined : allToolsWork(program))).run;
    const d = await deps({ platform: "linux", run: noBwrap });
    expect((await runDoctor(d)).find((r) => r.name === "sandbox")).toMatchObject({ status: "fail", detail: expect.stringContaining("bubblewrap missing") });
    await mkdir(dirname(d.paths.configFile), { recursive: true });
    await writeFile(d.paths.configFile, JSON.stringify({ sessions: { sandbox: { whenUnavailable: "guard-only" } } }));
    expect((await runDoctor(d)).find((r) => r.name === "sandbox")).toMatchObject({ status: "warn", detail: expect.stringContaining("guard-only") });

    // An older Claude Code would ignore the allowlist and write keys without a word: no worker starts.
    const old = await deps({ run: fakeRunner((program) => (program === "claude" ? { code: 0, stdout: "2.1.200 (Claude Code)" } : allToolsWork(program))).run });
    expect((await runDoctor(old)).find((r) => r.name === "sandbox")).toMatchObject({ status: "fail", detail: expect.stringContaining("older than 2.1.314") });
  });

  it("keeps the sandbox probe and Claude Code's version for an hour", async () => {
    const { run, calls } = fakeRunner(allToolsWork);
    const d = await deps({ run, now: Date.UTC(2026, 11, 10, 12) });
    const probes = () => calls.filter((c) => c.program === "/usr/bin/sandbox-exec").length;
    expect((await runDoctor(d)).find((r) => r.name === "sandbox")?.status).toBe("ok");
    await runDoctor({ ...d, now: (d.now ?? 0) + SANDBOX_CACHE_MS });
    expect(probes()).toBe(1);
    await runDoctor({ ...d, now: (d.now ?? 0) + SANDBOX_CACHE_MS + 1 });
    expect(probes()).toBe(2);
  });

  it("checks branch protection of every repo the tracks work in, and keeps the answer for hours", async () => {
    const requests: string[] = [];
    const protectedRules = [
      { type: "pull_request", ruleset_id: 7, parameters: { required_approving_review_count: 1 } },
      { type: "required_status_checks", ruleset_id: 7, parameters: { required_status_checks: [{ context: "Tests" }] } },
    ];
    const answers: Record<string, { status: number; body: unknown }> = {
      "/repos/o/r": { status: 200, body: { default_branch: "main" } },
      "/repos/o/r/rules/branches/main": { status: 200, body: protectedRules },
      "/repos/o/r/branches/main/protection": { status: 404, body: { message: "Branch not protected" } },
      // Read once for both rules; nobody may bypass it.
      "/repos/o/r/rulesets/7": { status: 200, body: { name: "main", bypass_actors: [] } },
      "/repos/o/lib": { status: 200, body: { default_branch: "trunk" } },
      "/repos/o/lib/rules/branches/trunk": { status: 200, body: [] },
      "/repos/o/lib/branches/trunk/protection": {
        status: 200,
        body: { required_pull_request_reviews: { required_approving_review_count: 0 }, required_status_checks: null, enforce_admins: { enabled: false } },
      },
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (url.pathname === "/graphql") return new Response(JSON.stringify(viewerBody), { status: 200, headers: { "content-type": "application/json" } });
      const answer = answers[url.pathname] ?? { status: 404, body: { message: "Not Found" } };
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const d = await deps({ github: { fetch: fetchImpl, throttle: false }, now: Date.UTC(2026, 11, 10, 12) });
    // A track in o/r whose last read has a ticket in o/lib.
    await mkdir(d.paths.configDir, { recursive: true });
    await writeFile(join(d.paths.configDir, "tracks.json"), JSON.stringify({ version: 1, tracks: [{ ref: "o/r#1", addedAt: "2026-12-01T00:00:00.000Z", switches: {} }] }));
    const cache = new SearchCache({ dir: join(d.paths.cacheDir, "graphql"), clock: new FakeClock(), spacingMs: 0 });
    await cache.search(trackKey(parseIssueRef("o/r#1")), async () => ({ tickets: [{ ref: parseIssueRef("o/lib#5") }] }));

    const check = async () => (await runDoctor(d)).find((r) => r.name === "branch protection");
    expect(await check()).toEqual({
      name: "branch protection",
      status: "warn",
      detail:
        "o/lib trunk: pull requests need no approval, no status check is required, admins (classic protection does not include administrators) can bypass it. Add a branch ruleset that requires a pull request with at least one approval and your CI checks",
    });
    const restCalls = requests.filter((p) => p !== "/graphql").length;
    expect(restCalls).toBe(7);
    // Read again within the cache time: no new GitHub calls.
    await check();
    expect(requests.filter((p) => p !== "/graphql").length).toBe(restCalls);
    // Hours later the repos are read again.
    expect((await runDoctor({ ...d, now: (d.now ?? 0) + PROTECTION_CACHE_MS + 1 })).find((r) => r.name === "branch protection")?.status).toBe("warn");
    expect(requests.filter((p) => p !== "/graphql").length).toBe(restCalls * 2);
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
    expect(check?.detail).toBe("3 commits behind origin/main; dist/ was built from bbbbbbb but the checkout is at aaaaaaa");
    expect(check?.fixes).toEqual([{ kind: "page", page: "/updates", label: "Update on the Updates page", command: "klyro update" }]);
  });

  it("warns on a build with no stamp, and says when the remote could not be fetched", async () => {
    expect((await freshness({ fetch: false })).check?.detail).toBe("dist/ has no build stamp");
    const offline = await freshness({ fetch: false, stamp: { commit: HEAD, dirty: true } });
    expect(offline.check?.detail).toBe(`aaaaaaa in ${offline.root}, tracking origin/main (could not fetch it), built with local changes`);
  });

  it("says a behind count may be stale when the fetch failed", async () => {
    const { check } = await freshness({ behind: "1", fetch: false, stamp: { commit: HEAD, dirty: false } });
    expect(check?.detail).toBe("1 commit behind origin/main as last fetched (could not fetch it now)");
  });

  it("skips a folder that is not a git checkout and a branch with no upstream", async () => {
    const plain = await freshness({ git: false });
    expect(plain.check).toEqual({ name: "klyro", status: "ok", detail: `${plain.root} is not a git checkout; not checked` });
    const local = await freshness({ upstream: false, stamp: { commit: HEAD, dirty: false } });
    expect(local.check?.detail).toBe(`aaaaaaa in ${local.root}`);
  });
});

describe("protectionGaps", () => {
  it("names who can bypass the rules", () => {
    const base = { repo: "o/r", branch: "main", requiresPullRequest: true, approvals: 1, statusChecks: 1 };
    expect(protectionGaps(base)).toEqual([]);
    expect(protectionGaps({ ...base, bypass: ['OrganizationAdmin (ruleset "main")'] })).toEqual(['OrganizationAdmin (ruleset "main") can bypass it']);
  });
});

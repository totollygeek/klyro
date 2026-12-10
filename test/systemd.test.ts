import { access, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runProcess } from "../src/exec.js";
import { detectPlatform } from "../src/platform/index.js";
import { configUnitDir, createSystemdScheduler, parseSystemctlShow, renderUnits } from "../src/platform/systemd.js";
import { fakeRunner, tempDir, tempPaths } from "./helpers.js";

describe("renderUnits", () => {
  it("renders an interval job as a oneshot service and a timer, with quoted arguments", () => {
    const { service, timer } = renderUnits(
      { name: "clerk", program: ["/usr/bin/node", "/opt/klyro/bin.js", "clerk", 'a "b" $HOME 100% \\x'], intervalSeconds: 600, env: { PATH: "/usr/bin:/bin" } },
      "/state/logs",
    );
    expect(service).toContain("Type=oneshot");
    expect(service).toContain('ExecStart="/usr/bin/node" "/opt/klyro/bin.js" "clerk" "a \\"b\\" $$HOME 100%% \\\\x"');
    expect(service).toContain('Environment="PATH=/usr/bin:/bin"');
    expect(service).toContain("StandardOutput=append:/state/logs/clerk.out.log");
    expect(service).not.toContain("Restart=");
    expect(service).not.toContain("[Install]");
    expect(timer).toContain("OnUnitActiveSec=600s");
    expect(timer).toContain("Unit=klyro-clerk.service");
    expect(timer).toContain("WantedBy=timers.target");
  });

  it("keeps a job without an interval running", () => {
    const { service, timer } = renderUnits({ name: "inbox", program: ["/usr/bin/node", "/opt/klyro/bin.js", "inbox", "serve"] }, "/logs");
    expect(timer).toBeUndefined();
    expect(service).toContain("Type=simple");
    expect(service).toContain("Restart=always");
    expect(service).toContain("WantedBy=default.target");
  });

  it("refuses unsafe names, bare programs, secrets, bad intervals and line breaks", () => {
    expect(() => renderUnits({ name: "../x", program: ["/bin/x"] }, "/l")).toThrow(/Invalid job name/);
    expect(() => renderUnits({ name: "ok", program: ["node"] }, "/l")).toThrow(/absolute path/);
    expect(() => renderUnits({ name: "ok", program: ["/bin/x"], env: { GH_TOKEN: "t" } }, "/l")).toThrow(/looks like a secret/);
    expect(() => renderUnits({ name: "ok", program: ["/bin/x"], intervalSeconds: 1.5 }, "/l")).toThrow(/positive whole number/);
    expect(() => renderUnits({ name: "ok", program: ["/bin/x", "a\nb"] }, "/l")).toThrow(/line break/);
    expect(() => renderUnits({ name: "ok", program: ["/bin/x"], env: { "A B": "1" } }, "/l")).toThrow(/valid variable name/);
  });
});

describe("systemd scheduler", () => {
  const ok = { code: 0 };
  async function setup(handler: Parameters<typeof fakeRunner>[0] = () => ok) {
    const home = await tempDir();
    const unitsDir = join(home, ".config", "systemd", "user");
    const logsDir = join(await tempDir(), "state", "logs");
    const { run, calls } = fakeRunner(handler);
    return { scheduler: createSystemdScheduler({ run, home, logsDir, uid: 1000 }), calls, unitsDir, logsDir, home };
  }
  const lines = (calls: { program: string; args: readonly string[] }[]) => calls.map((c) => [c.program, ...c.args].join(" "));

  it("writes the units, reloads, enables and restarts the timer", async () => {
    const { scheduler, calls, unitsDir, logsDir } = await setup();
    await scheduler.install({ name: "clerk", program: ["/bin/true"], intervalSeconds: 600 });
    expect((await stat(join(unitsDir, "klyro-clerk.service"))).mode & 0o777).toBe(0o644);
    expect(await readFile(join(unitsDir, "klyro-clerk.timer"), "utf8")).toContain("OnUnitActiveSec=600s");
    expect((await stat(logsDir)).mode & 0o777).toBe(0o700);
    expect(lines(calls)).toEqual([
      "systemctl --user show --property=UnitPath",
      "systemctl --user daemon-reload",
      "systemctl --user disable klyro-clerk.service",
      "systemctl --user enable klyro-clerk.timer",
      "systemctl --user restart klyro-clerk.timer",
    ]);
  });

  it("writes units where the user's systemd looks, not where the shell says", async () => {
    const other = await tempDir();
    const unitPath = `UnitPath=${other}/systemd/user.control /run/user/1000/systemd/transient ${other}/systemd/user /etc/xdg/systemd/user /etc/systemd/user /home/me/.local/share/systemd/user /usr/lib/systemd/user\n`;
    const { scheduler } = await setup((_, args) => (args[1] === "show" && args[2] === "--property=UnitPath" ? { code: 0, stdout: unitPath } : ok));
    await scheduler.install({ name: "clerk", program: ["/bin/true"], intervalSeconds: 60 });
    await access(join(other, "systemd", "user", "klyro-clerk.timer"));
  });

  it("drops the old timer when a job becomes kept running, and restarts the service", async () => {
    const { scheduler, calls, unitsDir } = await setup();
    await scheduler.install({ name: "inbox", program: ["/bin/true"], intervalSeconds: 60 });
    calls.length = 0;
    await scheduler.install({ name: "inbox", program: ["/bin/true"] });
    await expect(access(join(unitsDir, "klyro-inbox.timer"))).rejects.toThrow();
    expect(lines(calls)).toEqual([
      "systemctl --user disable --now klyro-inbox.timer",
      "systemctl --user daemon-reload",
      "systemctl --user enable klyro-inbox.service",
      "systemctl --user restart klyro-inbox.service",
    ]);
  });

  it("stops the old process and its start-at-login link when a kept-running job moves to a timer", async () => {
    const { scheduler, calls } = await setup();
    await scheduler.install({ name: "inbox", program: ["/bin/true"] });
    calls.length = 0;
    await scheduler.install({ name: "inbox", program: ["/bin/true"], intervalSeconds: 60 });
    expect(lines(calls)).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user disable klyro-inbox.service",
      "systemctl --user stop klyro-inbox.service",
      "systemctl --user enable klyro-inbox.timer",
      "systemctl --user restart klyro-inbox.timer",
    ]);
  });

  it("reports a failed systemctl call", async () => {
    const { scheduler } = await setup((_, args) => (args[1] === "enable" ? { code: 1, stderr: "Failed to connect to bus\n" } : ok));
    await expect(scheduler.install({ name: "clerk", program: ["/bin/true"], intervalSeconds: 60 })).rejects.toThrow(
      /enable klyro-clerk\.timer failed \(1\): Failed to connect to bus/,
    );
  });

  it("uninstalls each unit on its own, also a job with no timer", async () => {
    const { scheduler, calls, unitsDir } = await setup();
    await scheduler.install({ name: "inbox", program: ["/bin/true"] });
    calls.length = 0;
    await scheduler.uninstall("inbox");
    await expect(access(join(unitsDir, "klyro-inbox.service"))).rejects.toThrow();
    expect(lines(calls)).toEqual([
      "systemctl --user disable klyro-inbox.timer",
      "systemctl --user stop klyro-inbox.timer",
      "systemctl --user disable klyro-inbox.service",
      "systemctl --user stop klyro-inbox.service",
      "systemctl --user daemon-reload",
      "systemctl --user reset-failed klyro-inbox.timer klyro-inbox.service",
    ]);
  });

  it("reads status from systemctl show and lingering from loginctl by uid", async () => {
    const { scheduler, calls } = await setup((program, args) => {
      if (program === "loginctl") return { code: 0, stdout: "no\n" };
      if (args[1] === "show" && args[2] === "klyro-clerk.timer") return { code: 0, stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n" };
      if (args[1] === "show") return { code: 0, stdout: "LoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=static\nExecMainCode=1\nExecMainStatus=3\nExecMainExitTimestampMonotonic=99\n" };
      return ok;
    });
    await scheduler.install({ name: "clerk", program: ["/bin/true"], intervalSeconds: 60 });
    expect(await scheduler.status("clerk")).toEqual({ name: "clerk", installed: true, loaded: true, running: false, lastExitCode: 3 });
    expect(await scheduler.survivesLogout?.()).toBe(false);
    expect(lines(calls).at(-1)).toBe("loginctl show-user 1000 --property=Linger --value");
  });
});

describe("configUnitDir", () => {
  it("picks the owner's config folder from the manager's search path", () => {
    const out =
      "UnitPath=/home/dev/.config/systemd/user.control /run/user/1001/systemd/user.control /run/user/1001/systemd/transient /home/dev/.config/systemd/user /etc/xdg/systemd/user /etc/systemd/user /run/user/1001/systemd/user /home/dev/.local/share/systemd/user /usr/lib/systemd/user\n";
    expect(configUnitDir(out)).toBe("/home/dev/.config/systemd/user");
    expect(configUnitDir("UnitPath=/data/cfg/systemd/user /etc/systemd/user\n")).toBe("/data/cfg/systemd/user");
    expect(configUnitDir("")).toBeUndefined();
  });
});

describe("parseSystemctlShow", () => {
  const service = (extra: string) => `LoadState=loaded\nUnitFileState=static\n${extra}`;
  const timer = (state: string) => `LoadState=loaded\nUnitFileState=enabled\nActiveState=${state}\n`;

  it("handles a missing unit, a running kept-alive service and one that never ran", () => {
    expect(parseSystemctlShow("x", false, undefined)).toEqual({ name: "x", installed: false, loaded: false, running: false });
    expect(parseSystemctlShow("x", false, "LoadState=not-found\nActiveState=inactive\n")).toMatchObject({ loaded: false });
    expect(parseSystemctlShow("x", true, "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nExecMainStatus=0\nExecMainExitTimestampMonotonic=0\n")).toEqual({
      name: "x",
      installed: true,
      loaded: true,
      running: true,
    });
  });

  it("counts a timer as scheduled only while it is active", () => {
    expect(parseSystemctlShow("x", true, service("ActiveState=inactive\n"), timer("active")).loaded).toBe(true);
    expect(parseSystemctlShow("x", true, service("ActiveState=inactive\n"), timer("inactive")).loaded).toBe(false);
    expect(parseSystemctlShow("x", true, service("ActiveState=inactive\n"), timer("failed")).loaded).toBe(false);
  });

  it("sees a run in progress, a service waiting to restart, and a run killed by a signal", () => {
    expect(parseSystemctlShow("x", true, service("ActiveState=activating\nSubState=start\nExecMainExitTimestampMonotonic=0\n"), timer("active"))).toMatchObject({
      running: true,
      loaded: true,
    });
    expect(parseSystemctlShow("x", true, "LoadState=loaded\nUnitFileState=enabled\nActiveState=activating\nSubState=auto-restart\n").loaded).toBe(true);
    expect(parseSystemctlShow("x", true, service("ExecMainCode=2\nExecMainStatus=9\nExecMainExitTimestampMonotonic=5\n"), timer("active")).lastExitCode).toBe(137);
  });
});

describe("keep-awake on Linux", () => {
  it("is used only when systemd-inhibit works here", async () => {
    const paths = await tempPaths();
    const ok = detectPlatform({ platform: "linux", run: fakeRunner(() => ({ code: 0 })).run, paths, home: "/home/me", uid: 1000 });
    expect(await ok.keepAwake.available?.()).toBe(true);
    const denied = detectPlatform({ platform: "linux", run: fakeRunner(() => ({ code: 1, stderr: "Access denied" })).run, paths, home: "/home/me", uid: 1000 });
    expect(await denied.keepAwake.available?.()).toBe(false);
    const { run, calls } = fakeRunner(() => ({ code: 0 }));
    await detectPlatform({ platform: "linux", run, paths, home: "/home/me", uid: 1000 }).keepAwake.available?.();
    expect(calls).toEqual([
      { program: "systemd-inhibit", args: ["--what=idle:sleep", "--who=klyro", "--why=a Klyro session is working", "--mode=block", "true"] },
    ]);
  });
});

// On a Linux machine with systemd (CI's Ubuntu runner), systemd itself checks the rendered units.
const analyze = await runProcess("systemd-analyze", ["--version"]).then(
  (r) => r.code === 0,
  () => false,
);
describe.runIf(analyze)("systemd-analyze", () => {
  it("accepts the rendered units, quoting and paths included", async () => {
    const dir = await tempDir();
    const logs = join(dir, "log dir 100%");
    const files: string[] = [];
    for (const job of [
      { name: "clerk", program: ["/bin/true", "a b", "$x", "50%"] as [string, ...string[]], intervalSeconds: 600, env: { PATH: "/usr/bin" } },
      { name: "inbox", program: ["/bin/true", "serve"] as [string, ...string[]], workingDir: logs },
    ]) {
      const { service, timer } = renderUnits(job, logs);
      files.push(join(dir, `klyro-${job.name}.service`));
      await writeFile(files.at(-1) ?? "", service);
      if (timer !== undefined) {
        files.push(join(dir, `klyro-${job.name}.timer`));
        await writeFile(files.at(-1) ?? "", timer);
      }
    }
    const result = await runProcess("systemd-analyze", ["verify", "--man=no", ...files]);
    // Unrelated units of the host may warn; only ours count.
    expect(result.stderr.split("\n").filter((line) => line.includes("klyro-"))).toEqual([]);
    expect(result.code).toBe(0);
  });
});

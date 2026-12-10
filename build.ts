import { assertFileExists, Build, cicd, FileTasks, run, target } from "@zuke/core";
import { gitInfo } from "@zuke/git";
import { NodeTasks } from "@zuke/node";
import { NpmTasks } from "@zuke/npm";
import { TscTasks } from "@zuke/tsc";
import { ViteTasks } from "@zuke/vite";
import { VitestTasks } from "@zuke/vitest";

/**
 * Klyro's whole build. The ./zuke launcher installs the exact dependencies in
 * package-lock.json (npm ci) before the build starts, and only again when the
 * lockfile changes, so no target installs them.
 *
 * Run `./zuke` for the full check CI runs, or
 * `./zuke <target>` for one step; `./zuke --list` shows every target.
 */
class KlyroBuild extends Build {
  /**
   * CI is generated from this build: running any target rewrites
   * .github/workflows/ci.yml, and on CI the build fails if the committed file
   * is stale. Each job runs `./zuke`, the full check. macOS is where Klyro
   * runs today; Ubuntu keeps it honest for the Linux adapter to come.
   */
  ci = cicd({
    provider: "github",
    pipeline: {
      // Pull requests into any branch, so stacked PRs get checks too.
      triggers: { push: ["main"], pullRequest: ["**"] },
      concurrency: { group: "ci-${{ github.ref }}", cancelInProgress: true },
      jobs: [
        {
          id: "check",
          name: "Full check (${{ matrix.os }})",
          matrix: { os: ["macos-latest", "ubuntu-latest"] },
          failFast: false,
          timeoutMinutes: 20,
        },
      ],
    },
  });

  audit = target()
    .description("Fail on dependencies with high or critical vulnerabilities")
    .executes(() => NpmTasks.audit((s) => s.auditLevel("high")));

  typecheck = target()
    .description("Type-check sources, tests, the web app and the build itself")
    .executes(async () => {
      await TscTasks.tsc((s) => s.project("tsconfig.json").noEmit());
      await TscTasks.tsc((s) => s.project("web/tsconfig.json").noEmit());
    });

  test = target()
    .description("Run the test suite")
    .executes(() => VitestTasks.run());

  compile = target()
    .description("Compile src/ to dist/ and stamp dist/build.json with the commit it was built from")
    .executes(async () => {
      await TscTasks.tsc((s) => s.project("tsconfig.build.json"));
      // `klyro update` and `klyro doctor` read the stamp to tell a stale build.
      const git = await gitInfo();
      await FileTasks.writeText("dist/build.json", `${JSON.stringify({ commit: git.commit, dirty: git.dirty })}\n`);
    });

  ui = target()
    .description("Build the web app (web/) into dist/ui, which `klyro inbox serve` serves")
    .executes(async () => {
      await ViteTasks.build((s) => s.config("web/vite.config.ts"));
      await assertFileExists("dist/ui/index.html");
    });

  smoke = target()
    .description("Run the compiled CLI to prove dist/ starts")
    .dependsOn(this.compile, this.ui)
    .executes(async () => {
      await NodeTasks.run((s) => s.script("dist/bin.js").scriptArgs("--version"));
      await NodeTasks.run((s) => s.script("dist/bin.js").scriptArgs("config", "path"));
    });

  /** The full check: what CI runs on every push and pull request. */
  default = target()
    .description("Full check: audit, typecheck, test, compile, build the web app and smoke-test")
    .dependsOn(this.audit, this.typecheck, this.test, this.smoke)
    .executes(() => {});
}

await run(KlyroBuild);

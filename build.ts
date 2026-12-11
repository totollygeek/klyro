import { assertFileExists, Build, cicd, EnvTasks, FileTasks, ProcessTasks, run, target } from "@zuke/core";
import { GitTasks, gitInfo } from "@zuke/git";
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
      // A pull request is checked out as its merge commit; one parent back is the
      // base branch, which the changelog target compares against.
      checkout: { fetchDepth: 2 },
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

  /**
   * The API's OpenAPI 3.1 document, generated from the server's route table
   * and zod schemas, for clients such as the Flutter app to generate code
   * from. The test suite fails while the committed file is stale.
   */
  openapi = target()
    .description("Write api/openapi.json from the server's API routes and schemas")
    .dependsOn(this.compile)
    .executes(() => NodeTasks.run((s) => s.script("dist/bin.js").scriptArgs("api", "openapi", "--out", "api/openapi.json")));

  smoke = target()
    .description("Run the compiled CLI to prove dist/ starts")
    .dependsOn(this.compile, this.ui)
    .executes(async () => {
      await NodeTasks.run((s) => s.script("dist/bin.js").scriptArgs("--version"));
      await NodeTasks.run((s) => s.script("dist/bin.js").scriptArgs("config", "path"));
    });

  /**
   * The setup wizard (src/setup/main.ts) for a new machine: tools, PATH,
   * settings, scheduled jobs, doctor, passkey, a first track and Tailscale,
   * each skipped when already in place. Run it with `./zuke setup`; it is not
   * part of the full check. It runs through ProcessTasks, not NodeTasks:
   * NodeTasks captures the child's stdout, and the wizard needs the terminal.
   * Ctrl-C reaches every process on the terminal, Zuke too; the wizard
   * handles it (it stops a program it runs, or the wizard), so Zuke's own
   * handlers, which cancel the build and exit on a second press, are set
   * aside while it runs.
   */
  setup = target()
    .description("Set up Klyro on this machine with a step-by-step wizard (needs a terminal)")
    .dependsOn(this.smoke)
    .executes(async () => {
      const zukeHandlers = process.listeners("SIGINT");
      process.removeAllListeners("SIGINT");
      const ignore = (): void => {};
      process.on("SIGINT", ignore);
      try {
        await ProcessTasks.run(process.execPath, (s) => s.args("dist/setup/main.js"));
      } finally {
        process.off("SIGINT", ignore);
        for (const handler of zukeHandlers) process.on("SIGINT", handler);
      }
    });

  /**
   * Every PR leaves a line for the owner in changes/, which the web app's
   * Updates page lists before they update. The test suite checks each entry's
   * format; this checks that a pull request adds one.
   */
  changelog = target()
    .description("On a pull request, fail unless it adds a changelog entry under changes/")
    .executes(async () => {
      if ((EnvTasks.get("GITHUB_BASE_REF") ?? "") === "") return;
      // CI checks out the PR's merge commit, whose first parent is the base branch.
      const added = await GitTasks.diffNames((s) => s.commits("HEAD^1", "HEAD").diffFilter("A").paths("changes/"));
      // The same rule as isEntryFile in src/changelog.ts: a Markdown file directly in changes/, not its README.
      if (!added.some((file) => /^changes\/[^/]+\.md$/.test(file) && file !== "changes/README.md")) {
        throw new Error(
          "this pull request adds no changelog entry: add changes/<branch-name>.md with a `---`/`type: feature | fix | change`/`---` header and a sentence or two for the owner",
        );
      }
    });

  /** The full check: what CI runs on every push and pull request. */
  default = target()
    .description("Full check: audit, typecheck, test, compile, build the web app, smoke-test and, on a PR, the changelog entry")
    .dependsOn(this.audit, this.typecheck, this.test, this.smoke, this.changelog)
    .executes(() => {});
}

await run(KlyroBuild);

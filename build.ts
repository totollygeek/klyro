import { aiReviewWorkflow, budget, genericReviewer, type Reviewer, securityReviewer } from "@zuke/ai";
import { assertFileExists, Build, cicd, EnvTasks, FileTasks, parameter, ProcessTasks, run, target } from "@zuke/core";
import { GhTasks } from "@zuke/gh";
import { GitTasks, gitInfo } from "@zuke/git";
import { NodeTasks } from "@zuke/node";
import { NpmTasks } from "@zuke/npm";
import { TscTasks } from "@zuke/tsc";
import { ViteTasks } from "@zuke/vite";
import { VitestTasks } from "@zuke/vitest";

/**
 * The branch a pull request merges into (GITHUB_BASE_REF on a pull_request
 * run), so a stacked PR is reviewed against its parent branch, not main.
 * main on a local run and on a comment-started run, where ZUKE_REVIEW_PR
 * makes the reviewer fetch the PR and its base itself.
 */
const reviewBaseBranch = (): string => {
  const base = EnvTasks.get("GITHUB_BASE_REF") ?? "";
  return base === "" ? "main" : base;
};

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

  // --- AI review -----------------------------------------------------------
  //
  // Two reviewers, security and code quality, gate the `review` target, which
  // .github/workflows/ai-review.yml runs on every pull request. They run on
  // the Claude subscription (CLAUDE_CODE_OAUTH_TOKEN, from `claude
  // setup-token`) through the Claude Code CLI, with OpenAI (OPENAI_API_KEY) as
  // the fallback when the subscription cannot. With neither key set, as on a
  // local run, each review is skipped and says so. They are not part of the
  // full check.

  claudeCodeToken = parameter("Claude subscription token (claude setup-token) for the AI review")
    .secret()
    .env("CLAUDE_CODE_OAUTH_TOKEN");

  openaiKey = parameter("OpenAI API key, the AI review's fallback").secret().env("OPENAI_API_KEY");

  /** A runaway guard shared by both reviewers, far above what a normal review spends. */
  aiBudget = budget((b) => b.maxTokens(500_000));

  /**
   * The totollybot GitHub App the reviews post as. Absent locally and on a
   * fork's run, where the reviews post as github-actions[bot] instead.
   */
  botAppId = parameter("GitHub App id of totollybot").env("TOTOLLYBOT_APP_ID");
  botAppKey = parameter("Private key (PEM) of totollybot").secret().env("TOTOLLYBOT_APP_KEY");

  /**
   * The token both reviewers post with: the App's, minted once per run, pinned
   * to this repository and narrowed to what a review does. `contents: write`
   * is what lets it resolve the review threads it answers; GitHub refuses that
   * to the Actions token. GITHUB_TOKEN when the App's credentials are absent.
   */
  reviewToken = GhTasks.appTokenSource((s) =>
    s
      .app(this.botAppId, this.botAppKey)
      .repository("totollygeek/klyro")
      .permission("pull-requests", "write")
      .permission("issues", "write")
      .permission("contents", "write"),
  );

  /**
   * The settings both reviewers share, so they cannot drift apart.
   * On a pull request, the run a push starts and the one a `@totollybot
   * review` comment starts both run the base's build with the App's key and
   * read the pull request as data. A clean review approves it as totollybot
   * and open findings request changes; that approval is the one the `main`
   * ruleset requires. Klyro's clerk counts the approval too: on a track with
   * `auto_merge` on a green PR merges on the AI review alone; with it off (the
   * default) the clerk asks the owner first.
   */
  #reviewer(r: Reviewer): Reviewer {
    const configured = (
      r
        .provider("claude-code")
        .apiKey(this.claudeCodeToken)
        .effort("high")
        .fallback((f) => f.provider("openai").apiKey(this.openaiKey))
        .budget(this.aiBudget)
        .skipIfKeyMissing()
        .onError("warn")
        .comment("append")
        .commentToken(this.reviewToken)
        // The Claude Code CLI is not handed the App's credentials.
        .withholdEnv(this.botAppId, this.botAppKey)
        // A run in CI sets ZUKE_REVIEW_PR and reviews that PR instead.
        .diff((d) => d.base(EnvTasks.get("ZUKE_REVIEW_BASE") ?? `origin/${reviewBaseBranch()}`))
        .maxDiffTokens(60_000)
        // Read from the diff base, so a PR cannot rewrite the rules it is judged by.
        .conventionsFile("AGENTS.md")
        .fileContext()
        .verify()
        // Each finding is a thread on its line; `@totollybot review` re-runs the
        // review and `@totollybot accept <id> <reason>` accepts a finding.
        .discussion((d) => d.threads().commands("@totollybot"))
    );
    // Only a run in CI (ZUKE_REVIEW_PR set) has the App's key; a local one never decides.
    return EnvTasks.get("ZUKE_REVIEW_PR") === undefined ? configured : configured.approve((a) => a.requestChanges(true));
  }

  securityReview = securityReviewer((r) => this.#reviewer(r));

  generalReview = genericReviewer((r) => this.#reviewer(r));

  reviewBase = target()
    .description("Fetch the base branch the AI review diffs against")
    .executes(async () => {
      const branch = reviewBaseBranch();
      // Forced (`+`): a shallow fetch is not a fast-forward of the checkout's own copy.
      // A failed fetch does not fail the review: it diffs against whatever base is already present.
      const { code } = await GitTasks.fetch((s) =>
        s.remote("origin").refspec(`+${branch}:refs/remotes/origin/${branch}`).noTags().depth(1).noThrow().quiet(),
      );
      console.log(
        code === 0
          ? `Fetched origin/${branch} for the review diff.`
          : `Could not fetch origin/${branch} (exit ${code}); the review diffs against whatever base is already present.`,
      );
    });

  review = target()
    .description("AI review of the diff against the PR's base branch, main locally (security and code quality); needs a model key")
    .dependsOn(this.reviewBase)
    .validateBefore(this.securityReview, this.generalReview)
    .executes(() => {});

  /**
   * Writes .github/workflows/ai-review.yml from the reviewers above: a job on
   * every push to a pull request, and one that a `@totollybot` command comment
   * from someone with push access starts.
   *
   * Both hold the App's credentials and the model keys, so neither runs the
   * pull request's code: the push job runs on `pull_request_target`, from the
   * base's checkout, with the PR fetched as data (`push: "trusted"`). A PR
   * cannot change the reviewer that approves it or mint a token to approve
   * itself, and a change to the reviewers here takes effect once it is merged.
   * The push job approves only when the PR's author and everyone who pushed its
   * branch have write access, and never reviews a fork's PR. A command cancels
   * a review still running on the PR, so one runs at a time. Egress is blocked
   * to the hosts the launcher and npm need, plus each reviewer's provider host,
   * which the generator adds.
   */
  aiReview = aiReviewWorkflow({
    reviewers: [this.securityReview, this.generalReview],
    baseBranch: "main",
    fetchBase: false,
    // Runs the base's build, never the PR's, so it may hold the App's key and approve.
    push: "trusted",
    command: (c) => c.secrets(this.botAppId, this.botAppKey),
    egress: "block",
    allowedEndpoints: [
      "nodejs.org:443",
      "registry.npmjs.org:443",
      "github.com:443",
      "api.github.com:443",
      "codeload.github.com:443",
      "objects.githubusercontent.com:443",
      "release-assets.githubusercontent.com:443",
    ],
  });

  /** The full check: what CI runs on every push and pull request. */
  default = target()
    .description("Full check: audit, typecheck, test, compile, build the web app, smoke-test and, on a PR, the changelog entry")
    .dependsOn(this.audit, this.typecheck, this.test, this.smoke, this.changelog)
    .executes(() => {});
}

await run(KlyroBuild);

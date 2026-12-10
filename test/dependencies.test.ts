import { describe, expect, it } from "vitest";
import { dependencyChanges, type PullFile } from "../src/pipeline/dependencies.js";

const file = (filename: string, patch: string | undefined, status = "modified"): PullFile => ({
  filename,
  status,
  ...(patch !== undefined ? { patch } : {}),
});

describe("dependencyChanges", () => {
  it("reads package.json dependency sections, and leaves scripts and the version alone", () => {
    const patch = [
      "@@ -1,12 +1,14 @@",
      " {",
      '   "name": "app",',
      '-  "version": "1.0.0",',
      '+  "version": "1.1.0",',
      '   "scripts": {',
      '-    "test": "vitest run"',
      '+    "test": "vitest run --coverage"',
      "   },",
      '   "dependencies": {',
      '+    "left-pad": "^1.3.0",',
      '-    "zod": "4.0.0"',
      '+    "zod": "4.1.0"',
      "   },",
      '   "devDependencies": {',
      '+    "@types/node": "26.0.0"',
      "   }",
    ].join("\n");
    expect(dependencyChanges([file("package.json", patch)])).toEqual([
      "package.json: added left-pad ^1.3.0",
      "package.json: zod 4.0.0 -> 4.1.0",
      "package.json: added @types/node 26.0.0",
    ]);
  });

  it("reads a hunk that starts inside a dependency section by what its values look like", () => {
    const patch = ["@@ -20,3 +20,4 @@", '     "react": "19.0.0",', '+    "octokit": "5.0.3",', '     "zod": "4.1.0"'].join("\n");
    expect(dependencyChanges([file("web/package.json", patch)])).toEqual(["web/package.json: added octokit 5.0.3"]);
  });

  it("reads new top-level packages in package-lock.json, not nested ones", () => {
    const patch = [
      "@@ -40,6 +40,16 @@",
      '+    "node_modules/left-pad": {',
      '+      "version": "1.3.0",',
      '+      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz"',
      "+    },",
      '+    "node_modules/left-pad/node_modules/x": {',
      '+      "version": "0.1.0"',
      "+    },",
    ].join("\n");
    expect(dependencyChanges([file("package-lock.json", patch)])).toEqual(["package-lock.json: added left-pad 1.3.0"]);
  });

  it("reads requirements, pyproject, go.mod, Cargo.toml and Gemfile", () => {
    const files = [
      file("requirements-dev.txt", ["@@ -1,2 +1,3 @@", " pytest==8.0.0", "+requests>=2.32  # http", "+# a comment"].join("\n")),
      file(
        "pyproject.toml",
        ["@@ -5,6 +5,7 @@", " [project]", " dependencies = [", '   "httpx>=0.27",', '+  "rich>=13",', " ]", " [tool.ruff]", '+line-length = "100"'].join("\n"),
      ),
      file("go.mod", ["@@ -3,4 +3,5 @@", " require (", " \tgolang.org/x/net v0.30.0", "+\tgithub.com/pkg/errors v0.9.1", " )"].join("\n")),
      file("Cargo.toml", ["@@ -8,3 +8,5 @@", " [dependencies]", '+serde = { version = "1", features = ["derive"] }', " [package.metadata]", '+name = "x"'].join("\n")),
      file("Gemfile", ["@@ -1,2 +1,3 @@", " source 'https://rubygems.org'", "+gem 'rails', '~> 8.0'"].join("\n")),
    ];
    expect(dependencyChanges(files)).toEqual([
      "requirements-dev.txt: added requests >=2.32",
      "pyproject.toml: added rich >=13",
      "go.mod: added github.com/pkg/errors v0.9.1",
      'Cargo.toml: added serde { version = "1", features = ["derive"] }',
      "Gemfile: added rails '~> 8.0'",
    ]);
  });

  it("reads GitHub Actions uses: lines, added or moved to another version", () => {
    const patch = [
      "@@ -10,4 +10,5 @@",
      "-      - uses: actions/checkout@v4",
      "+      - uses: actions/checkout@v5",
      "+      - uses: someone/action@main",
      "       - run: ./zuke",
    ].join("\n");
    expect(dependencyChanges([file(".github/workflows/ci.yml", patch)])).toEqual([
      ".github/workflows/ci.yml: actions/checkout v4 -> v5",
      ".github/workflows/ci.yml: added someone/action main",
    ]);
  });

  it("counts a manifest with no patch as a change, and skips removed files and other files", () => {
    expect(
      dependencyChanges([
        file("package-lock.json", undefined),
        file("package.json", '@@ -1 +0,0 @@\n-  "zod": "4"', "removed"),
        file("src/index.ts", '+import x from "y";'),
        file("README.md", "+ uses: actions/checkout@v4"),
      ]),
    ).toEqual(["package-lock.json: changed, but GitHub sent no diff to read (too large); check it by hand"]);
  });

  it("finds nothing in a moved but unchanged dependency line", () => {
    const patch = ["@@ -1,4 +1,4 @@", '   "dependencies": {', '-    "zod": "4.1.0",', '+    "zod": "4.1.0"', "   }"].join("\n");
    expect(dependencyChanges([file("package.json", patch)])).toEqual([]);
  });
});

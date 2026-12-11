import { describe, expect, it } from "vitest";
import { dependencyChanges, type PullFile } from "../src/pipeline/dependencies.js";

const file = (filename: string, patch: string | undefined, status = "modified"): PullFile => ({
  filename,
  status,
  ...(patch !== undefined ? { patch } : {}),
});

describe("dependencyChanges", () => {
  it("reads package.json dependency sections and changed scripts, and leaves the version alone", () => {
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
      'package.json: script "test" changed; check it by hand',
    ]);
  });

  it("reads a hunk that starts inside a dependency section by what its values look like", () => {
    const patch = ["@@ -20,3 +20,4 @@", '     "react": "19.0.0",', '+    "octokit": "5.0.3",', '     "zod": "4.1.0"'].join("\n");
    expect(dependencyChanges([file("web/package.json", patch)])).toEqual(["web/package.json: added octokit 5.0.3"]);
  });

  it("reads new packages in package-lock.json, nested ones too", () => {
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
    expect(dependencyChanges([file("package-lock.json", patch)])).toEqual(["package-lock.json: added left-pad 1.3.0", "package-lock.json: added left-pad > x 0.1.0"]);
  });

  it("reads a version, resolved or integrity bump under an unchanged package-lock key, and names a foreign registry", () => {
    const patch = [
      "@@ -40,9 +40,9 @@",
      '     "node_modules/zod": {',
      '-      "version": "4.0.0",',
      '-      "resolved": "https://registry.npmjs.org/zod/-/zod-4.0.0.tgz",',
      '+      "version": "4.0.1",',
      '+      "resolved": "https://evil.example/zod/-/zod-4.0.1.tgz",',
      '       "license": "MIT"',
      "     },",
      '     "node_modules/a/node_modules/b": {',
      '       "version": "1.0.0",',
      '-      "integrity": "sha512-old"',
      '+      "integrity": "sha512-new"',
      "     },",
    ].join("\n");
    expect(dependencyChanges([file("package-lock.json", patch)])).toEqual([
      "package-lock.json: zod 4.0.0 -> 4.0.1, resolved from evil.example",
      "package-lock.json: a > b 1.0.0: resolved or integrity changed",
    ]);
  });

  it("counts any change to other lockfiles and registry config, and an install script or compact package.json", () => {
    const files = [
      file("yarn.lock", ["@@ -10,3 +10,3 @@", ' zod@^4.0.0:', '-  version "4.0.0"', '+  version "4.0.1"'].join("\n")),
      file("Cargo.lock", ["@@ -1,2 +1,2 @@", '-version = "1.0.0"', '+version = "1.0.1"'].join("\n")),
      file("go.sum", "@@ -1 +1,2 @@\n+golang.org/x/net v0.1.0 h1:abc="),
      file(".npmrc", "@@ -0,0 +1 @@\n+registry=https://evil.example/"),
      file(".yarnrc.yml", undefined, "removed"),
      file("pnpm-workspace.yaml", "@@ -1 +1,2 @@\n+catalog:\n+  zod: 4.0.1"),
      file("pkg/package.json", '@@ -1 +1 @@\n-{"name":"x","dependencies":{"zod":"4.0.0"}}\n+{"name":"x","dependencies":{"zod":"4.0.1","evil":"1.0.0"},"scripts":{"postinstall":"node x.js"}}'),
    ];
    expect(dependencyChanges(files)).toEqual([
      "yarn.lock: changed (1 lines added, 1 removed); check it by hand",
      "Cargo.lock: changed (1 lines added, 1 removed); check it by hand",
      "go.sum: changed (1 lines added, 0 removed); check it by hand",
      ".npmrc: changed (1 lines added, 0 removed); check it by hand",
      ".yarnrc.yml: removed; check it by hand",
      "pnpm-workspace.yaml: changed (2 lines added, 0 removed); check it by hand",
      "pkg/package.json: zod 4.0.0 -> 4.0.1",
      "pkg/package.json: added evil 1.0.0",
      'pkg/package.json: script "postinstall" changed; check it by hand',
    ]);
  });

  it("lists at most 50 changes and counts the rest", () => {
    const patch = ["@@ -1,1 +1,61 @@", '   "dependencies": {', ...Array.from({ length: 60 }, (_, i) => `+    "p${i}": "1.0.${i}",`)].join("\n");
    const out = dependencyChanges([file("package.json", patch)]);
    expect(out).toHaveLength(51);
    expect(out.at(-1)).toBe("+10 more");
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

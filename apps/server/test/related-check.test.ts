import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  checkRelated,
  RELATED_TEST_TIMEOUT_MS,
  relatedBase,
  relatedProjects,
} from "../../../scripts/check-related.ts";

import { narrowAffected, RELATED_FILE_CAP, referencingTests } from "../src/related-narrow.ts";

const passedReport = {
  numFailedTests: 0,
  numFailedTestSuites: 0,
  numTotalTestSuites: 1,
  testResults: [{ assertionResults: [{ status: "passed" }] }],
};

it("allows the affected-test check enough time to report a result", () => {
  expect(RELATED_TEST_TIMEOUT_MS).toBe(40 * 60 * 1000);
});

it("rejects missing or unrelated default history and returns a verified immutable base", () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-related-base-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
  };
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "file"), "one");
    commit();
    expect(() => relatedBase(dir)).toThrow();
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    writeFileSync(join(dir, "file"), "two");
    commit();
    expect(relatedBase(dir)).toBe(base);
    expect(relatedBase(dir)).not.toBe(git("rev-parse", "HEAD"));
    git("checkout", "--orphan", "unrelated");
    writeFileSync(join(dir, "file"), "unrelated");
    commit();
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
    git("checkout", "main");
    expect(() => relatedBase(dir)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses the merge-base when the default branch has advanced", () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-related-advanced-base-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const commit = (message: string) => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", message);
  };
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "file"), "one");
    commit("base");
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("checkout", "-qb", "feature");
    writeFileSync(join(dir, "feature"), "one");
    commit("feature");
    git("checkout", "main");
    writeFileSync(join(dir, "main"), "one");
    commit("main");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "feature");

    expect(relatedBase(dir)).toBe(base);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("limits a project-only change to its affected Vitest projects", () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-related-project-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    mkdirSync(join(dir, "apps", "server", "src"), { recursive: true });
    mkdirSync(join(dir, "packages", "core", "src"), { recursive: true });
    mkdirSync(join(dir, "apps", "web", "src"), { recursive: true });
    writeFileSync(join(dir, "apps", "server", "src", "api.ts"), "export {};\n");
    writeFileSync(join(dir, "packages", "core", "src", "guard.ts"), "export {};\n");
    writeFileSync(join(dir, "apps", "web", "src", "app.ts"), "export {};\n");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "core");

    expect(relatedProjects(dir, relatedBase(dir))).toEqual({
      everyTest: false,
      projects: ["server", "server-process", "core", "web"],
    });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts", "check.ts"), "export {};\n");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "script");

    expect(relatedProjects(dir, relatedBase(dir))).toEqual({ everyTest: false, projects: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function relatedFixture(): { dir: string; commit: (path: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), "mc-related-scope-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const id = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  git("init", "-q", "-b", "main");
  git(...id, "commit", "--allow-empty", "-qm", "fixture");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return {
    dir,
    commit: (path) => {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), "{}\n");
      git("add", ".");
      git(...id, "commit", "-qm", path);
    },
  };
}

it("runs the server and web projects when only packages/core changed, as both import core", () => {
  const { dir, commit } = relatedFixture();
  try {
    commit("packages/core/src/guard.ts");
    expect(relatedProjects(dir, relatedBase(dir))).toEqual({
      everyTest: false,
      projects: ["server", "server-process", "core", "web"],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("runs every test, capped to the changed area's projects, when a root file changed", () => {
  for (const root of ["package.json", "tsconfig.base.json", "vitest.config.ts"]) {
    const { dir, commit } = relatedFixture();
    try {
      commit("apps/server/src/api.ts");
      commit(root);
      expect(relatedProjects(dir, relatedBase(dir)), root).toEqual({
        everyTest: true,
        projects: ["server", "server-process"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

it("runs every test in every project when only root files changed", () => {
  const { dir, commit } = relatedFixture();
  try {
    commit("package.json");
    expect(relatedProjects(dir, relatedBase(dir))).toEqual({ everyTest: true, projects: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps a docs or CLAUDE.md change on the changed-file run", () => {
  const { dir, commit } = relatedFixture();
  try {
    commit("CLAUDE.md");
    commit("docs/runbook.md");
    expect(relatedProjects(dir, relatedBase(dir))).toEqual({ everyTest: false, projects: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("runs a changed server-process test in its project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-related-server-process-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  const path = process.env.PATH;
  try {
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    mkdirSync(join(dir, "apps", "server", "test"), { recursive: true });
    writeFileSync(join(dir, "apps", "server", "test", "supervisor-checks.test.ts"), "export {};\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "process test",
    );
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "pnpm"),
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nconst report = process.argv.find((arg) => arg.startsWith("--outputFile.json="))?.slice("--outputFile.json=".length);\nif (report) writeFileSync(report, ${JSON.stringify(JSON.stringify(passedReport))});\nwriteFileSync("args", JSON.stringify(process.argv.slice(2)));\n`,
    );
    chmodSync(join(bin, "pnpm"), 0o700);
    process.env.PATH = `${bin}:${path ?? ""}`;

    expect(await checkRelated(dir)).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))).toEqual(
      expect.arrayContaining(["--project=server", "--project=server-process"]),
    );
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["apps/server/src/api.ts", ["--project=server", "--project=server-process"]],
  ["apps/web/src/app.ts", ["--project=web"]],
  [
    "packages/core/src/guard.ts",
    ["--project=server", "--project=server-process", "--project=core", "--project=web"],
  ],
  ["", []],
] as const)(
  "drops the changed-file filter but keeps the area's projects for a root file and %s",
  async (area, projects) => {
    const { dir, commit } = relatedFixture();
    const path = process.env.PATH;
    try {
      if (area) commit(area);
      commit("package.json");
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "pnpm"),
        `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nconst report = process.argv.find((arg) => arg.startsWith("--outputFile.json="))?.slice("--outputFile.json=".length);\nif (report) writeFileSync(report, ${JSON.stringify(JSON.stringify(passedReport))});\nwriteFileSync("args", JSON.stringify(process.argv.slice(2)));\n`,
      );
      chmodSync(join(bin, "pnpm"), 0o700);
      process.env.PATH = `${bin}:${path ?? ""}`;

      expect(await checkRelated(dir)).toBe(0);
      const args: string[] = JSON.parse(readFileSync(join(dir, "args"), "utf8"));
      expect(args).toContain("test");
      expect(args.filter((arg) => /^--(changed|project)=/.test(arg))).toEqual(projects);
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("fails and reports when related tests exceed their time cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-related-timeout-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  const path = process.env.PATH;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  let childPid = 0;
  try {
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "pnpm"),
      `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync("child-pid", String(child.pid));
setInterval(() => {}, 1000);
`,
    );
    chmodSync(join(bin, "pnpm"), 0o700);
    process.env.PATH = `${bin}:${path ?? ""}`;

    expect(await checkRelated(dir, { timeoutMs: 500 })).toBe(1);
    childPid = Number.parseInt(readFileSync(join(dir, "child-pid"), "utf8"), 10);
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("exceeded"));
  } finally {
    if (childPid > 0) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {}
    }
    error.mockRestore();
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([0, 3, "signal"] as const)(
  "preserves the check result and bounded success output for %s",
  (outcome) => {
    const dir = mkdtempSync(join(tmpdir(), "mc-related-output-test-"));
    const script = resolve("scripts/check-related.ts");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    try {
      git("init", "-q", "-b", "main");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "fixture",
      );
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const shim = join(bin, "pnpm");
      const noise = "fixture log line\n".repeat(100_000);
      writeFileSync(
        shim,
        `#!/usr/bin/env node\n${outcome === 0 ? `import { writeFileSync } from "node:fs";\nconst report = process.argv.find((arg) => arg.startsWith("--outputFile.json="))?.slice("--outputFile.json=".length);\nif (report) writeFileSync(report, ${JSON.stringify(JSON.stringify(passedReport))});\n` : ""}process.stdout.write(${JSON.stringify(noise)});\nprocess.stderr.write("Test Files 1 passed (1)\\nTests 2 passed (2)\\n");\n${outcome === "signal" ? 'process.kill(process.pid, "SIGTERM");' : `process.stderr.write("fixture failure name and full error\\n"); process.exit(${outcome});`}\n`,
      );
      chmodSync(shim, 0o700);
      const result = spawnSync(process.execPath, [script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
        maxBuffer: 4 * 1024 * 1024,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(outcome === "signal" ? 1 : outcome);
      if (outcome === 0) {
        expect(result.stdout.trim().split("\n")).toHaveLength(2);
        expect(result.stdout).toContain("Test Files 1 passed");
        expect(result.stdout).not.toContain("fixture log line");
        expect(result.stdout).not.toContain("fixture failure name");
      } else {
        expect(result.stdout.startsWith(noise)).toBe(true);
        if (outcome === "signal") expect(result.stderr).toContain("SIGTERM");
        else expect(result.stdout).toContain("fixture failure name and full error");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

const verdictCases: ReadonlyArray<
  readonly [
    name: string,
    report: typeof passedReport | undefined,
    expected: number,
    error?: string,
    exitCode?: number,
  ]
> = [
  ["forgives the sole worker update timeout", passedReport, 0],
  ["keeps a failed test failing", { ...passedReport, numFailedTests: 1 }, 1],
  ["keeps another unhandled error failing", passedReport, 1, "Error: boom"],
  ["keeps a missing report failing", undefined, 1],
  ["keeps a zero exit without a report failing", undefined, 1, undefined, 0],
];

it.each(verdictCases)(
  "%s",
  (_name, report, expected, error = 'Error: [vitest-worker]: Timeout calling "onTaskUpdate"', exitCode = 1) => {
    const dir = mkdtempSync(join(tmpdir(), "mc-related-verdict-test-"));
    const script = resolve("scripts/check-related.ts");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    try {
      git("init", "-q", "-b", "main");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "fixture",
      );
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const shim = join(bin, "pnpm");
      writeFileSync(
        shim,
        `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nconst outputFile = process.argv.find((arg) => arg.startsWith("--outputFile.json="))?.slice("--outputFile.json=".length);\nconst report = ${JSON.stringify(report)};\nif (outputFile && report !== undefined) writeFileSync(outputFile, JSON.stringify(report));\nprocess.stderr.write(${JSON.stringify(`Vitest caught 1 unhandled error\nUnhandled Error ⎯⎯⎯\n${error}\n`)});\nprocess.exit(${exitCode});\n`,
      );
      chmodSync(shim, 0o700);
      const result = spawnSync(process.execPath, [script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      });
      if (expected === 0) expect(result.stdout).toContain("Affected tests passed.");
      if (report === undefined) expect(result.stderr).toContain("wrote no JSON report");
      expect(result.status).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

const wide = (n: number) =>
  Array.from({ length: n }, (_, i) => `apps/server/test/unrelated-${i}.test.ts`);

it("leaves an affected set at or under the cap alone", () => {
  const affected = wide(RELATED_FILE_CAP);
  expect(narrowAffected(["packages/core/src/board.ts"], affected, () => "")).toEqual(affected);
});

it("narrows a wide affected set to changed tests, direct importers and same-name tests", () => {
  const importer = "apps/server/test/importer.test.ts";
  const named = "packages/core/test/guard.test.ts";
  const dirNamed = "apps/server/test/guard-hook.test.ts";
  const changedTest = "apps/server/test/edited.test.ts";
  const affected = [...wide(RELATED_FILE_CAP + 5), importer, named, dirNamed, changedTest];
  const sources: Record<string, string> = {
    [importer]: `import { x } from "../src/guard/decision.ts";\nimport("../src/other.ts");`,
  };
  const changed = ["packages/core/src/guard.ts", "apps/server/src/guard/decision.ts", changedTest];
  expect(narrowAffected(changed, affected, (path) => sources[path] ?? "")).toEqual([
    importer,
    named,
    dirNamed,
    changedTest,
  ]);
});

it("does not match a test whose import only shares a prefix with a changed file", () => {
  const near = "apps/server/test/near.test.ts";
  const affected = [...wide(RELATED_FILE_CAP + 1), near];
  const narrowed = narrowAffected(["apps/server/src/guard.ts"], affected, (path) =>
    path === near ? `import "../src/guard-extra.ts";` : "",
  );
  expect(narrowed).toEqual([]);
});

it("selects tests that read a changed non-code file by its path or name", () => {
  const reader = "apps/server/test/flight-role.test.ts";
  const other = "apps/server/test/other.test.ts";
  const sources: Record<string, string> = {
    [reader]: `readFileSync(join(root, "roles/FLIGHT.md"))`,
    [other]: `import "../src/x.ts";`,
  };
  const read = (path: string) => sources[path] ?? "";
  expect(referencingTests(["roles/FLIGHT.md"], [reader, other], read)).toEqual([reader]);
  expect(referencingTests(["packages/core/src/guard.ts"], [reader, other], read)).toEqual([]);
});

/** A fake pnpm: `list` prints the given lines (or fails); a test run records its args. */
async function runWithFakePnpm(
  commits: string[],
  list: { lines: string[] } | "fail",
  sources: Record<string, string> = {},
): Promise<{ code: number; args: string[] | undefined; base: string }> {
  const { dir, commit } = relatedFixture();
  const path = process.env.PATH;
  try {
    for (const file of commits) commit(file);
    for (const [file, text] of Object.entries(sources)) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    execFileSync("git", ["add", "."], { cwd: dir });
    if (Object.keys(sources).length)
      execFileSync(
        "git",
        ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "sources"],
        { cwd: dir },
      );
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const listing =
      list === "fail"
        ? "process.exit(1);"
        : `console.log(${JSON.stringify(list.lines.join("\n"))}); process.exit(0);`;
    writeFileSync(
      join(bin, "pnpm"),
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nif (process.argv.includes("list")) { ${listing} }\nconst report = process.argv.find((arg) => arg.startsWith("--outputFile.json="))?.slice("--outputFile.json=".length);\nif (report) writeFileSync(report, ${JSON.stringify(JSON.stringify(passedReport))});\nwriteFileSync("args", JSON.stringify(process.argv.slice(2)));\n`,
    );
    chmodSync(join(bin, "pnpm"), 0o700);
    process.env.PATH = `${bin}:${path ?? ""}`;
    const base = relatedBase(dir);
    const code = await checkRelated(dir);
    let args: string[] | undefined;
    try {
      args = JSON.parse(readFileSync(join(dir, "args"), "utf8"));
    } catch {}
    return { code, args, base };
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
}

const listed = (count: number, extra: string[] = []) => [
  ...Array.from(
    { length: count - extra.length },
    (_, i) => `[core] packages/core/test/w${i}.test.ts`,
  ),
  ...extra.map((file) => `[core] ${file}`),
];

it("runs only the narrowed files, with no --changed, over the cap", async () => {
  const guardTest = "packages/core/test/guard.test.ts";
  const { code, args } = await runWithFakePnpm(["packages/core/src/guard.ts"], {
    lines: listed(71, [guardTest]),
  });
  expect(code).toBe(0);
  expect(args?.some((arg) => arg.startsWith("--changed="))).toBe(false);
  expect(args?.at(-1)).toBe(guardTest);
});

it("narrows a wide set even when a file outside apps and packages also changed", async () => {
  const guardTest = "packages/core/test/guard.test.ts";
  const { code, args } = await runWithFakePnpm(["packages/core/src/guard.ts", "roles/FLIGHT.md"], {
    lines: listed(71, [guardTest]),
  });
  expect(code).toBe(0);
  expect(args?.some((arg) => arg.startsWith("--changed="))).toBe(false);
  expect(args?.at(-1)).toBe(guardTest);
});

it("passes without running tests when narrowing leaves nothing", async () => {
  const { code, args } = await runWithFakePnpm(["packages/core/src/guard.ts"], {
    lines: listed(61),
  });
  expect(code).toBe(0);
  expect(args).toBeUndefined();
});

it("falls back to the changed-file run when the listing fails", async () => {
  const { code, args, base } = await runWithFakePnpm(["packages/core/src/guard.ts"], "fail");
  expect(code).toBe(0);
  expect(args).toContain(`--changed=${base}`);
});

it("runs a test that reads a changed roles file though Vitest selects none", async () => {
  const reader = "apps/server/test/flight-role.test.ts";
  const { code, args } = await runWithFakePnpm(
    ["roles/FLIGHT.md"],
    { lines: [] },
    { [reader]: `readFileSync("roles/FLIGHT.md");\n` },
  );
  expect(code).toBe(0);
  expect(args?.some((arg) => arg.startsWith("--changed="))).toBe(false);
  expect(args?.at(-1)).toBe(reader);
});

it("drops the --project flags when a test reads a changed file under a project", async () => {
  const reader = "apps/server/test/reads-fixture.test.ts";
  const { code, args } = await runWithFakePnpm(
    ["packages/core/src/fixture.json"],
    { lines: [] },
    { [reader]: `readFileSync("packages/core/src/fixture.json");\n` },
  );
  expect(code).toBe(0);
  expect(args?.some((arg) => arg.startsWith("--project="))).toBe(false);
  expect(args?.at(-1)).toBe(reader);
});

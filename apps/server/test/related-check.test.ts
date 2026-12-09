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

import { narrowAffected, RELATED_FILE_CAP } from "../src/related-narrow.ts";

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

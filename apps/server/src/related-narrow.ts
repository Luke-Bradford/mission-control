import { execFileSync } from "node:child_process";
import { basename, dirname, join } from "node:path";

// Over this many affected test files, a run is narrowed to the tests most likely to break. Changing
// a widely imported core file otherwise pulls in most of the suite (518 of about 750 files for
// packages/core/src/board.ts, 151 for apps/server/src/guard/decision.ts, measured 9 Dec 2026).
export const RELATED_FILE_CAP = 60;

const stripExt = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, "");

/**
 * Keep a wide affected set to the tests that can fail on this change: the changed tests, tests that
 * import a changed file by relative path, and tests named for a changed file or its folder
 * (guard.ts or guard/decision.ts both pick guard*.test.ts). CI still runs the full suite.
 */
export function narrowAffected(
  changed: string[],
  affected: string[],
  read: (path: string) => string,
): string[] {
  if (affected.length <= RELATED_FILE_CAP) return affected;
  const changedSet = new Set(changed);
  const sources = new Set(changed.map(stripExt));
  const stems = new Set<string>();
  for (const path of changed) {
    for (const stem of [basename(stripExt(path)), basename(dirname(path))])
      if (!["index", "src", "test", "apps", "packages"].includes(stem)) stems.add(stem);
  }
  const importsChanged = (test: string) => {
    for (const match of read(test).matchAll(/(?:from\s*|import\s*\(?\s*)["'](\.[^"']*)["']/g)) {
      if (sources.has(stripExt(join(dirname(test), match[1] ?? "")))) return true;
    }
    return false;
  };
  const named = (test: string) => {
    const name = basename(test).replace(/\.test\.[cm]?[jt]sx?$/, "");
    return [...stems].some((stem) => name === stem || name.startsWith(`${stem}-`));
  };
  return affected.filter((test) => changedSet.has(test) || named(test) || importsChanged(test));
}

const CODE_FILE = /\.[cm]?[jt]sx?$/;

/**
 * Tests that read a changed non-code file (roles/FLIGHT.md, a fixture) at run time. Vitest's import
 * graph cannot see these, so match the test source against the file's path or name.
 */
export function referencingTests(
  changed: string[],
  tests: string[],
  read: (path: string) => string,
): string[] {
  const needles = changed.filter((path) => !CODE_FILE.test(path));
  if (needles.length === 0) return [];
  const names = needles.flatMap((path) => [path, basename(path)]);
  return tests.filter((test) => {
    const source = read(test);
    return names.some((name) => source.includes(name));
  });
}

/** The test files Vitest would run for this diff, from its own import graph. */
export function affectedTests(cwd: string, base: string, projects: string[]): string[] {
  const out = execFileSync(
    "pnpm",
    [
      "-s",
      "vitest",
      "list",
      "--filesOnly",
      `--changed=${base}`,
      ...projects.map((project) => `--project=${project}`),
    ],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
      timeout: 5 * 60 * 1000,
    },
  );
  const files = out
    .split("\n")
    .map((line) => /(\S+\.test\.[cm]?[jt]sx?)\s*$/.exec(line)?.[1])
    .filter((file): file is string => file !== undefined);
  return [...new Set(files)];
}

/** Resolve the comparison before Vitest: passWithNoTests must not hide an unreadable git base. */
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  createReadStream,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { readVitestReportTotals, vitestVerdict } from "../apps/server/src/ci-vitest.ts";
import {
  affectedTests,
  narrowAffected,
  RELATED_FILE_CAP,
  referencingTests,
} from "../apps/server/src/related-narrow.ts";

// Widely imported server modules can need more than ten minutes to finish their affected tests.
// Keep the cap so an orphaned run still receives a verdict, but give a healthy run time to finish.
export const RELATED_TEST_TIMEOUT_MS = 40 * 60 * 1000;
// The server and web apps both import core, so a core change runs their projects too.
const PROJECTS = [
  ["apps/server/", ["server", "server-process"]],
  ["packages/core/", ["server", "server-process", "core", "web"]],
  ["apps/web/", ["web"]],
] as const;

function stopProcessGroup(pid: number | undefined): void {
  if (pid === undefined || process.platform === "win32") return;
  const group = -pid;
  try {
    process.kill(group, "SIGTERM");
  } catch {
    return;
  }
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    try {
      process.kill(group, 0);
    } catch {
      return;
    }
    Atomics.wait(pause, 0, 0, 25);
  }
  try {
    process.kill(group, "SIGKILL");
  } catch {}
}

type RelatedResult = {
  error?: Error;
  pid: number | undefined;
  signal: NodeJS.Signals | null;
  status: number | null;
  timedOut: boolean;
};

function runRelated(
  cwd: string,
  args: string[],
  fd: number,
  timeoutMs: number,
): Promise<RelatedResult> {
  return new Promise((resolve) => {
    const child = spawn("pnpm", args, { cwd, detached: true, stdio: ["inherit", fd, fd] });
    let settled = false;
    let timedOut = false;
    const finish = (result: Omit<RelatedResult, "timedOut">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ ...result, timedOut });
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      stopProcessGroup(child.pid);
    }, timeoutMs);
    child.once("error", (error) => finish({ error, pid: child.pid, signal: null, status: null }));
    child.once("close", (status, signal) => finish({ pid: child.pid, signal, status }));
  });
}

export type RelatedScope = { everyTest: boolean; projects: string[] };

/**
 * Keep a whole-suite related run inside the changed workspace projects. A changed top-level
 * file (package.json, a tsconfig, the Vitest config, the lockfile) is outside Vitest's import
 * graph, so it runs every test, still capped to the projects the branch's other paths name
 * (every project when only root files changed); Markdown there is read as data, not built.
 */
export function relatedProjects(cwd: string, base: string): RelatedScope {
  const changed = execFileSync("git", ["diff", "--name-only", `${base}...HEAD`, "--"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const paths = changed.split("\n").filter(Boolean);
  const touched = PROJECTS.filter(([prefix]) => paths.some((path) => path.startsWith(prefix)));
  const projects = [...new Set(touched.flatMap(([, names]) => names))];
  if (paths.some((path) => !path.includes("/") && !path.endsWith(".md")))
    return { everyTest: true, projects };
  for (const path of paths) {
    if (PROJECTS.find(([prefix]) => path.startsWith(prefix)) === undefined)
      return { everyTest: false, projects: [] };
  }
  return { everyTest: false, projects };
}

export function relatedBase(cwd: string): string {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const base = git("rev-parse", "--verify", "refs/remotes/origin/HEAD^{commit}");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base))
    throw new Error("origin/HEAD did not resolve to a commit.");
  const head = git("rev-parse", "--verify", "HEAD^{commit}");
  const common = git("merge-base", base, head);
  // Verify the comparison itself: Vitest's no-tests success cannot prove git read it.
  git("diff", "--name-only", "-z", common, head, "--");
  return common;
}

export async function checkRelated(
  cwd: string,
  { timeoutMs = RELATED_TEST_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<number> {
  let base: string;
  try {
    base = relatedBase(cwd);
  } catch {
    console.error(
      "Affected tests not run: cannot compare HEAD with origin/HEAD. The controller must repair or fetch the clone's default-branch ref and history.",
    );
    return 1;
  }
  // Keep the complete output on disk: large failures must survive without a maxBuffer limit.
  const dir = mkdtempSync(join(tmpdir(), "mc-related-output-"));
  const report = join(dir, "report.json");
  const scope = relatedProjects(cwd, base);
  // A wide affected set (a core or guard change) is narrowed to the tests most likely to break, and
  // tests that read a changed non-code file at run time are added: Vitest's import graph misses them.
  let narrowed: string[] | undefined;
  let extras: string[] = [];
  if (!scope.everyTest) {
    try {
      const read = (path: string) => {
        try {
          return readFileSync(join(cwd, path), "utf8");
        } catch {
          return ""; // a deleted or unreadable file cannot import or name anything
        }
      };
      const lines = (...gitArgs: string[]) =>
        execFileSync("git", gitArgs, {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        })
          .split("\n")
          .filter(Boolean);
      const changed = lines("diff", "--name-only", `${base}...HEAD`, "--");
      if (changed.length === 0) throw new Error("nothing changed");
      const affected = affectedTests(cwd, base, scope.projects);
      extras = referencingTests(changed, lines("ls-files", "--", "*.test.ts", "*.test.tsx"), read);
      if (affected.length > RELATED_FILE_CAP || extras.length > 0) {
        narrowed = [...new Set([...narrowAffected(changed, affected, read), ...extras])];
        console.log(`Affected tests: ${affected.length} files, running ${narrowed.length}.`);
        if (narrowed.length === 0) {
          rmSync(dir, { recursive: true, force: true });
          return 0;
        }
      }
    } catch (error) {
      console.error(
        `Affected-test narrowing skipped: ${error instanceof Error ? error.message : error}`,
      );
      narrowed = undefined; // fall back to the full affected run
      extras = [];
    }
  }
  const args = [
    "-s",
    "test",
    ...(scope.everyTest || narrowed ? [] : [`--changed=${base}`]),
    "--reporter=dot",
    "--reporter=json",
    `--outputFile.json=${report}`,
    "--silent=passed-only",
  ];
  // Extra files may sit in any project, so a run that names them is not limited to the scope.
  if (extras.length === 0) args.push(...scope.projects.map((project) => `--project=${project}`));
  if (narrowed) args.push(...narrowed);
  const fd = openSync(join(dir, "output"), "w+", 0o600);
  try {
    const result = await runRelated(cwd, args, fd, timeoutMs);
    const output = result.status === 0 ? "" : readFileSync(join(dir, "output"), "utf8");
    const totals = readVitestReportTotals(report);
    const verdict = totals ? vitestVerdict(result.status ?? 1, totals, output) : 1;
    if (verdict === 0) {
      const size = fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size, 64 * 1024));
      readSync(fd, tail, 0, tail.length, size - tail.length);
      const summary = stripVTControlCharacters(tail.toString())
        .split(/\r?\n/)
        .filter((line) =>
          /^\s*(Test Files|Tests|Start at|Duration|No test files found)\b/.test(line),
        )
        .slice(-5);
      console.log(summary.length ? summary.join("\n") : "Affected tests passed.");
      return 0;
    }
    await pipeline(createReadStream(join(dir, "output")), process.stdout, { end: false });
    if (result.error) console.error(`Affected tests could not start: ${result.error.message}`);
    if (result.timedOut) console.error("Affected tests exceeded the time limit.");
    if (result.signal) console.error(`Affected tests ended on signal ${result.signal}.`);
    if (!totals) console.error("Affected tests wrote no JSON report, so their result is unknown.");
    return result.status || 1;
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  process.exitCode = await checkRelated(process.cwd());

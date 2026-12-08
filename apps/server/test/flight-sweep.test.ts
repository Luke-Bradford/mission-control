import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FLIGHT_SIGNALS_SETTING, type Run, WAITING_OPERATOR_LABEL } from "@mc/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { boardItem, prView } from "../../web/test/fixtures.ts";
import type { CcConfig } from "../src/config.ts";
import { createHubSweep } from "../src/flight/sweep.ts";
import { createCrewTidy } from "../src/flight/tidy.ts";
import type { GhRunner } from "../src/mcp/gh.ts";
import { Store } from "../src/store.ts";

const NOW = Date.UTC(2026, 11, 6, 12);
const HOUR = 60 * 60_000;
let root: string;
let store: Store;

const config = {
  repos: [{ id: "mc", github: "o/mc", operatorOnlyLabels: ["real-money"] }],
  loops: [],
  operator: { id: "op", githubLogins: ["boss"] },
  crew: {
    worktrees: "",
    sessions: [
      {
        id: "s1",
        repoId: "mc",
        checkout: "",
        seats: [{ id: "guido-1", role: "GUIDO", accountId: "a", model: "opus", area: [] }],
      },
    ],
  },
} as unknown as CcConfig;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mc-sweep-")));
  store = new Store(":memory:");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The calls FLIGHT holds, as their evidence text. */
const calls = (): string[] =>
  Object.values(
    (JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").signals ?? {}) as Record<
      string,
      { kind: string; evidence: string }
    >,
  )
    .filter((x) => x.kind === "seat_call")
    .map((x) => x.evidence);

const ranAt = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const ghWith =
  (runs: { workflowName: string; headBranch: string; createdAt: string }[]): GhRunner =>
  async (args) =>
    args[0] === "run"
      ? { code: 0, stdout: JSON.stringify(runs), stderr: "" }
      : { code: 1, stdout: "", stderr: "unexpected" };

const sweepOf = (
  gh: GhRunner,
  over: {
    now?: number;
    branches?: string[];
    worktrees?: Awaited<ReturnType<ReturnType<typeof createCrewTidy>["sweepStaleWorktrees"]>>;
  } = {},
) => {
  let woke = 0;
  const sweep = createHubSweep({
    config,
    store,
    gh,
    cwd: root,
    branches: { sweepStale: async () => over.branches ?? [] },
    worktrees: { sweepStaleWorktrees: async () => over.worktrees ?? { removed: [], dirty: [] } },
    now: () => over.now ?? NOW,
    attention: () => woke++,
  });
  return { sweep, woke: () => woke };
};

it("a clean sweep raises nothing and wakes nobody", async () => {
  store.replaceBoard("mc", [
    boardItem({ repoId: "mc", issueNumber: 1, state: "in progress", assignees: ["guido"] }),
  ]);
  const { sweep, woke } = sweepOf(ghWith([]));
  expect(await sweep.run()).toBe(0);
  expect(calls()).toEqual([]);
  expect(woke()).toBe(0);
});

it("raises each group of failed runs, naming a repeat on one branch and a failure on main", async () => {
  const { sweep, woke } = sweepOf(
    ghWith([
      { workflowName: "CI", headBranch: "feature/1-x", createdAt: ranAt(10) },
      { workflowName: "CI", headBranch: "feature/1-x", createdAt: ranAt(20) },
      { workflowName: "CI", headBranch: "main", createdAt: ranAt(30) },
      { workflowName: "Lint", headBranch: "feature/2-y", createdAt: ranAt(40) },
      // older than the last hour: not this sweep's
      { workflowName: "CI", headBranch: "feature/3-old", createdAt: ranAt(300) },
    ]),
  );
  expect(await sweep.run()).toBe(3);
  const found = calls().join("\n");
  expect(found).toContain(
    '2 failed runs of "CI" on feature/1-x since the last sweep. It is a repeat',
  );
  expect(found).toContain('1 failed run of "CI" on main since the last sweep. It failed on main.');
  expect(found).toContain('1 failed run of "Lint" on feature/2-y since the last sweep.');
  expect(found).not.toContain("feature/3-old");
  expect(woke()).toBe(1);
  // the next sweep looks only past this one
  const again = sweepOf(
    ghWith([{ workflowName: "CI", headBranch: "feature/1-x", createdAt: ranAt(10) }]),
  );
  expect(await again.sweep.run()).toBe(0);
});

it("reports a run that started before one sweep and failed before the next", async () => {
  const first = sweepOf(ghWith([]), { now: NOW });
  expect(await first.sweep.run()).toBe(0);
  const later = sweepOf(
    ghWith([
      {
        workflowName: "CI",
        headBranch: "main",
        createdAt: ranAt(5),
        updatedAt: new Date(NOW + 5 * 60_000).toISOString(),
      } as never,
    ]),
    { now: NOW + HOUR },
  );
  expect(await later.sweep.run()).toBe(1);
  expect(calls().join("\n")).toContain("It failed on main.");
});

it("raises a ticket parked on the operator once a day, and skips the operator-only list", async () => {
  store.replaceBoard("mc", [
    boardItem({ repoId: "mc", issueNumber: 1, state: "blocked", assignees: ["boss"] }),
    boardItem({ repoId: "mc", issueNumber: 2, state: "blocked", labels: [WAITING_OPERATOR_LABEL] }),
    boardItem({
      repoId: "mc",
      issueNumber: 3,
      state: "blocked",
      assignees: ["boss"],
      labels: ["real-money"],
    }),
    boardItem({ repoId: "mc", issueNumber: 4, state: "done", closed: true, assignees: ["boss"] }),
    boardItem({ repoId: "mc", issueNumber: 5, state: "in progress", assignees: ["boss"] }),
  ]);
  const { sweep } = sweepOf(ghWith([]));
  expect(await sweep.run()).toBe(2);
  const found = calls().join("\n");
  expect(found).toContain("mc#1");
  expect(found).toContain("mc#2");
  expect(found).not.toContain("mc#3");
  expect(found).not.toContain("mc#4");
  expect(found).not.toContain("mc#5");
  expect(await sweep.run()).toBe(0);
});

it("tells FLIGHT which stale branches were archived and deleted", async () => {
  const { sweep } = sweepOf(ghWith([]), { branches: ["mc:evidence/a", "mc:evidence/b"] });
  expect(await sweep.run()).toBe(1);
  expect(calls().join("\n")).toContain("deleted 2 stale branches");
  expect(calls().join("\n")).toContain("evidence/a, evidence/b");
});

it("tells FLIGHT once about a stale worktree that holds uncommitted changes", async () => {
  store.upsertRun({ ...runOf("r1", "feature/1-x"), ticket: "mc#1" });
  const dirty = { runId: "r1", path: "/wt/guido-1-1", branch: "feature/1-x" };
  const { sweep } = sweepOf(ghWith([]), { worktrees: { removed: [], dirty: [dirty] } });
  expect(await sweep.run()).toBe(1);
  expect(calls().join("\n")).toContain("/wt/guido-1-1");
  expect(await sweep.run()).toBe(0);
});

const runOf = (id: string, branch: string, over: Partial<Run> = {}): Run => ({
  id,
  agentId: "guido-1",
  repoId: "mc",
  seq: 1,
  startedAt: NOW - 50 * HOUR,
  endedAt: NOW - 30 * HOUR,
  status: "ok",
  sessionId: "cli",
  model: "opus",
  branch,
  ticket: null,
  costUsd: null,
  tokens: null,
  transcriptPath: "/x",
  prs: [],
  summary: null,
  ...over,
});

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
    cwd,
    encoding: "utf8",
  });

/** A real clone with worktrees, for the stale-worktree rules. */
function crew() {
  const clone = join(root, "clone");
  execFileSync("git", ["init", "-q", "-b", "main", clone]);
  writeFileSync(join(clone, "a"), "a");
  git(clone, "add", "a");
  git(clone, "commit", "-q", "-m", "init");
  mkdirSync(join(root, "wt"));
  const cfg = {
    crew: {
      worktrees: join(root, "wt"),
      sessions: [
        {
          id: "s1",
          repoId: "mc",
          checkout: clone,
          seats: [{ id: "guido-1", role: "GUIDO", accountId: "a", model: "opus", area: [] }],
        },
      ],
    },
  } as unknown as CcConfig;
  const wt = (name: string, branch: string) => {
    const path = join(root, "wt", name);
    git(clone, "worktree", "add", "-q", "-b", branch, path);
    return path;
  };
  return { cfg, wt, tidy: createCrewTidy({ config: cfg, store, pruneLocal: async () => [] }) };
}

it("removes a worktree whose run ended a day ago with a closed PR, or whose seat left config; reports a dirty one", async () => {
  const { tidy, wt } = crew();
  const closed = wt("guido-1-1", "feature/1-closed");
  const orphan = wt("gone-2", "feature/2-orphan");
  const dirty = wt("guido-1-3", "feature/3-dirty");
  const young = wt("guido-1-4", "feature/4-young");
  const open = wt("guido-1-5", "feature/5-open");
  writeFileSync(join(dirty, "wip.txt"), "unsaved");
  store.upsertRun(runOf("r1", "feature/1-closed"));
  store.upsertRun(runOf("r2", "feature/2-orphan", { agentId: "gone-seat" }));
  store.upsertRun(runOf("r3", "feature/3-dirty"));
  store.upsertRun(runOf("r4", "feature/4-young", { endedAt: NOW - 2 * HOUR }));
  store.upsertRun(runOf("r5", "feature/5-open"));
  store.upsertPullRequests(
    "mc",
    [
      prView({ repoId: "mc", number: 1, branch: "feature/1-closed", state: "closed" }),
      prView({ repoId: "mc", number: 3, branch: "feature/3-dirty", state: "merged" }),
      prView({ repoId: "mc", number: 4, branch: "feature/4-young", state: "merged" }),
      prView({ repoId: "mc", number: 5, branch: "feature/5-open", state: "open" }),
    ],
    NOW,
  );
  const result = await tidy.sweepStaleWorktrees(NOW);
  expect(result.removed.sort()).toEqual(["r1", "r2"]);
  expect(result.dirty).toEqual([{ runId: "r3", path: dirty, branch: "feature/3-dirty" }]);
  expect(existsSync(closed)).toBe(false);
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(dirty)).toBe(true);
  expect(existsSync(young)).toBe(true);
  expect(existsSync(open)).toBe(true);
});

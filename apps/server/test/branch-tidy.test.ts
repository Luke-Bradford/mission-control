import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEW_LOOP, type PullRequestView, type Run } from "@mc/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CcConfig } from "../src/config.ts";
import type { GhRunner } from "../src/mcp/gh.ts";
import { createBranchTidy, isKept, SWEEP_MIN_AGE_MS } from "../src/repo/branch-tidy.ts";
import { Store } from "../src/store.ts";

let dir: string;
let store: Store;
const NOW = Date.parse("2026-10-31T12:00:00Z");
const HOUR = 60 * 60_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-tidy-"));
  store = new Store(join(dir, "db.sqlite"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const config = (keepBranches: string[] = []) =>
  ({
    repos: [{ id: "mc", github: "o/mc", keepBranches }],
    loops: [],
    crew: { sessions: [{ repoId: "mc", checkout: "/x" }] },
  }) as unknown as CcConfig;

const run = (id: string, branch: string, over: Partial<Run> = {}): Run => ({
  id,
  agentId: "guido-1",
  repoId: "mc",
  seq: 1,
  startedAt: NOW - 10 * HOUR,
  endedAt: null,
  status: "running",
  sessionId: "s",
  model: "haiku",
  branch,
  ticket: "mc#1",
  ticketTitle: "x",
  costUsd: null,
  tokens: null,
  transcriptPath: "",
  prs: [],
  summary: null,
  ...over,
});

const pr = (number: number, branch: string, state: PullRequestView["state"]): PullRequestView => ({
  repoId: "mc",
  number,
  headSha: "a",
  title: "x",
  url: `https://github.com/o/mc/pull/${number}`,
  branch,
  ticket: "mc#1",
  state,
  isDraft: false,
  review: null,
  ci: null,
  createdAt: NOW - 48 * HOUR,
  updatedAt: NOW - 24 * HOUR,
  mergedAt: null,
  mergeable: null,
});

/** GitHub as the tidy sees it: branches with ages in hours, branches with an open PR, and the DELETEs it gets. */
function fakeGh(branches: Record<string, number>, openHeads: string[], openBases: string[] = []) {
  const deleted: string[] = [];
  const gh: GhRunner = async (args) => {
    if (args[0] === "api" && args[1] === "graphql") {
      const nodes = Object.entries(branches).map(([name, hours]) => ({
        name,
        target: { oid: `sha-${name}`, committedDate: new Date(NOW - hours * HOUR).toISOString() },
      }));
      const data = {
        repository: {
          defaultBranchRef: { name: "main" },
          refs: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
        },
      };
      return { code: 0, stdout: JSON.stringify({ data }), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "list") {
      const open = openHeads.map((h, i) => ({
        headRefName: h,
        baseRefName: openBases[i] ?? "main",
      }));
      return { code: 0, stdout: JSON.stringify(open), stderr: "" };
    }
    if (args[0] === "api" && args.includes("DELETE")) {
      deleted.push(args.at(-1) ?? "");
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return { gh, deleted };
}

const tidyWith = (gh: GhRunner, keep: string[] = []) =>
  createBranchTidy({
    config: config(keep),
    store,
    gh,
    dbPath: join(dir, "db.sqlite"),
    inClone: (_c, fn) => fn(),
    now: () => NOW,
  });

/** Records a merged PR whose head was the branch's current tip, as the fake GitHub reports it. */
const merged = (n: number, branch: string) =>
  store.upsertPullRequests("mc", [{ ...pr(n, branch, "merged"), headSha: `sha-${branch}` }], NOW);

/** A branch this hub's ended run made and a merged PR carried, so only the guard under test can stop its delete. */
const mine = (n: number, branch: string) => {
  store.upsertRun(run(`r${n}`, branch, { endedAt: NOW - 30 * HOUR, status: "ok" }));
  merged(n, branch);
};

const ref = (b: string) => `repos/o/mc/git/refs/heads/${b}`;

it("the sweep deletes a crew branch whose PR closed unmerged a day ago, and leaves a branch with no PR alone", async () => {
  const ended = { endedAt: NOW - 40 * HOUR, status: "ok" } as const;
  for (const b of [
    "feature/1-closed",
    "fix/2-no-pr",
    "chore/3-closed-recently",
    "docs/4-pushed-after-close",
    "mc/5-not-crew-named",
  ])
    store.upsertRun(run(`r-${b}`, b, ended));
  const closed = (n: number, branch: string, over: Partial<PullRequestView> = {}) => ({
    ...pr(n, branch, "closed"),
    headSha: `sha-${branch}`,
    updatedAt: NOW - 25 * HOUR,
    ...over,
  });
  store.upsertPullRequests(
    "mc",
    [
      closed(1, "feature/1-closed"),
      closed(3, "chore/3-closed-recently", { updatedAt: NOW - 2 * HOUR }),
      closed(4, "docs/4-pushed-after-close", { headSha: "older" }),
      closed(5, "mc/5-not-crew-named"),
    ],
    NOW,
  );
  const { gh, deleted } = fakeGh(
    {
      "feature/1-closed": 48,
      "fix/2-no-pr": 48,
      "chore/3-closed-recently": 48,
      "docs/4-pushed-after-close": 48,
      "mc/5-not-crew-named": 48,
    },
    [],
  );
  expect(await tidyWith(gh).sweep()).toEqual(["mc:feature/1-closed"]);
  expect(deleted).toEqual([ref("feature/1-closed")]);
  expect(store.hubEvents(0).map((e) => e.text)).toEqual([
    "Deleted branch feature/1-closed in o/mc: its PR closed unmerged over 24 hours ago, no open PR, no live run",
  ]);
});

it("a closed PR's crew branch is kept while it is kept, open or live", async () => {
  for (const b of ["feature/1-kept", "feature/2-open", "feature/3-live"]) {
    store.upsertRun(
      run(`r-${b}`, b, b === "feature/3-live" ? {} : { endedAt: NOW - 40 * HOUR, status: "ok" }),
    );
  }
  store.upsertPullRequests(
    "mc",
    ["feature/1-kept", "feature/2-open", "feature/3-live"].map((b, i) => ({
      ...pr(i + 1, b, "closed"),
      headSha: `sha-${b}`,
      updatedAt: NOW - 25 * HOUR,
    })),
    NOW,
  );
  const { gh, deleted } = fakeGh(
    { "feature/1-kept": 48, "feature/2-open": 48, "feature/3-live": 48 },
    ["feature/2-open"],
  );
  expect(await tidyWith(gh, ["feature/1-*"]).sweep()).toEqual([]);
  expect(deleted).toEqual([]);
});

it("the sweep deletes its own ended, merged branches older than 24 hours and keeps open-PR, live-run, young, kept and stacked-on branches", async () => {
  store.upsertRun(run("live", "feature/live", {}));
  store.upsertRun(run("ended", "feature/ended", { endedAt: NOW - HOUR, status: "ok" }));
  store.upsertRun(run("orphan", "feature/orphan", { endedAt: NOW - 30 * HOUR, status: "ok" }));
  store.upsertRun(run("unmerged", "feature/unmerged", { endedAt: NOW - 30 * HOUR, status: "ok" }));
  for (const [i, b] of ["feature/orphan", "feature/ended", "feature/live"].entries())
    merged(i + 10, b);
  for (const [i, b] of [
    "feature/open",
    "feature/base",
    "feature/young",
    "main",
    "archive/old",
    "keep/me",
  ].entries())
    mine(i + 20, b);
  const { gh, deleted } = fakeGh(
    {
      main: 500,
      "feature/orphan": SWEEP_MIN_AGE_MS / HOUR + 1,
      "feature/unmerged": 100,
      "feature/ended": 48,
      "feature/open": 100,
      "feature/live": 100,
      "feature/young": 23,
      "feature/base": 100,
      "archive/old": 900,
      "keep/me": 900,
    },
    ["feature/open", "feature/top"],
    ["main", "feature/base"],
  );
  const done = await tidyWith(gh, ["keep/*"]).sweep();
  expect(done.sort()).toEqual(["mc:feature/ended", "mc:feature/orphan"]);
  expect(deleted.sort()).toEqual([ref("feature/ended"), ref("feature/orphan")]);
  expect(store.hubEvents(0)).toHaveLength(2);
});

it("deletes nothing when GitHub cannot be read", async () => {
  mine(1, "feature/orphan");
  const { gh, deleted } = fakeGh({ "feature/orphan": 100 }, []);
  const broken: GhRunner = async (args, o) =>
    args[0] === "pr" ? { code: 1, stdout: "", stderr: "HTTP 502" } : gh(args, o);
  expect(await tidyWith(broken).sweep()).toEqual([]);
  expect(deleted).toEqual([]);
});

it("never deletes a branch name that is not path-safe", async () => {
  mine(1, "feature/a b");
  mine(2, "feature/a%2e");
  const { gh, deleted } = fakeGh({ "feature/a b": 100, "feature/a%2e": 100 }, []);
  expect(await tidyWith(gh).sweep()).toEqual([]);
  expect(deleted).toEqual([]);
});

it("keeps the default branch, archive/* and the keep-list", () => {
  expect(isKept("main", "main", [])).toBe(true);
  expect(isKept("archive/x", "main", [])).toBe(true);
  expect(isKept("release/1", "main", ["release/*"])).toBe(true);
  expect(isKept("exact", "main", ["exact"])).toBe(true);
  expect(isKept("exactly", "main", ["exact"])).toBe(false);
});

it("drops a seat clone's merged and remote-gone branches, and keeps a live run's and a checked-out one", async () => {
  const sh = (cwd: string, ...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
      cwd,
      encoding: "utf8",
    });
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  sh(dir, "init", "-q", "--bare", "-b", "main", origin);
  sh(dir, "clone", "-q", origin, clone);
  sh(clone, "checkout", "-q", "-b", "main");
  sh(clone, "commit", "-q", "--allow-empty", "-m", "init");
  sh(clone, "push", "-q", "origin", "main");
  sh(origin, "symbolic-ref", "HEAD", "refs/heads/main");
  sh(clone, "remote", "set-head", "origin", "main");
  // merged: no commits beyond main; gone: pushed with tracking, then deleted on origin
  for (const b of ["merged", "live", "wt"]) sh(clone, "branch", b);
  sh(clone, "checkout", "-q", "-b", "gone");
  sh(clone, "commit", "-q", "--allow-empty", "-m", "gone work");
  sh(clone, "push", "-q", "-u", "origin", "gone");
  sh(clone, "checkout", "-q", "main");
  sh(clone, "worktree", "add", "-q", join(dir, "wt"), "wt");
  sh(origin, "update-ref", "-d", "refs/heads/gone");
  store.upsertRun(run("live", "live"));

  const tidy = createBranchTidy({
    config: {
      repos: [{ id: "mc", github: "o/mc" }],
      crew: { sessions: [{ repoId: "mc", checkout: clone }] },
    } as unknown as CcConfig,
    store,
    gh: async () => ({ code: 1, stdout: "", stderr: "" }),
    dbPath: join(dir, "db.sqlite"),
    inClone: (_c, fn) => fn(),
    now: () => NOW,
  });
  expect((await tidy.pruneLocal()).sort()).toEqual(["mc:gone", "mc:merged"]);
  expect(
    sh(clone, "for-each-ref", "--format=%(refname:short)", "refs/heads")
      .split("\n")
      .filter(Boolean)
      .sort(),
  ).toEqual(["live", "main", "wt"]);
});

it("drops a seat clone's branch of a closed crew PR once origin's copy is gone, and only at the PR's head", async () => {
  const sh = (cwd: string, ...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
      cwd,
      encoding: "utf8",
    }).trim();
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  sh(dir, "init", "-q", "--bare", "-b", "main", origin);
  sh(dir, "clone", "-q", origin, clone);
  sh(clone, "checkout", "-q", "-b", "main");
  sh(clone, "commit", "-q", "--allow-empty", "-m", "init");
  sh(clone, "push", "-q", "origin", "main");
  sh(origin, "symbolic-ref", "HEAD", "refs/heads/main");
  sh(clone, "remote", "set-head", "origin", "main");
  // three crew branches with unmerged work and no upstream, as a seat's push leaves them
  const tips: Record<string, string> = {};
  for (const b of [
    "feature/1-closed",
    "feature/2-on-origin",
    "feature/3-moved",
    "feature/4-kept",
  ]) {
    sh(clone, "checkout", "-q", "-b", b, "main");
    sh(clone, "commit", "-q", "--allow-empty", "-m", b);
    tips[b] = sh(clone, "rev-parse", "HEAD");
    sh(clone, "push", "-q", "origin", b);
  }
  sh(clone, "checkout", "-q", "main");
  sh(origin, "update-ref", "-d", "refs/heads/feature/1-closed");
  sh(origin, "update-ref", "-d", "refs/heads/feature/3-moved");
  sh(origin, "update-ref", "-d", "refs/heads/feature/4-kept");
  store.upsertPullRequests(
    "mc",
    [
      { ...pr(1, "feature/1-closed", "closed"), headSha: tips["feature/1-closed"] ?? "" },
      { ...pr(2, "feature/2-on-origin", "closed"), headSha: tips["feature/2-on-origin"] ?? "" },
      { ...pr(3, "feature/3-moved", "closed"), headSha: "older" },
      { ...pr(4, "feature/4-kept", "closed"), headSha: tips["feature/4-kept"] ?? "" },
    ],
    NOW,
  );

  const tidy = createBranchTidy({
    config: {
      repos: [{ id: "mc", github: "o/mc", keepBranches: ["feature/4-*"] }],
      crew: { sessions: [{ repoId: "mc", checkout: clone }] },
    } as unknown as CcConfig,
    store,
    gh: async () => ({ code: 1, stdout: "", stderr: "" }),
    dbPath: join(dir, "db.sqlite"),
    inClone: (_c, fn) => fn(),
    now: () => NOW,
  });
  expect(await tidy.pruneLocal()).toEqual(["mc:feature/1-closed"]);
  expect(
    sh(clone, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").sort(),
  ).toEqual(["feature/2-on-origin", "feature/3-moved", "feature/4-kept", "main"]);
});

it("tidies nothing in a repo with an observed loop or no crew session", async () => {
  const { gh, deleted } = fakeGh({ "feature/9-loop-work": 30, "operator/wip": 72 }, []);
  mine(9, "feature/9-loop-work");
  store.upsertRun(run("old1", "feature/1-closed", { endedAt: NOW - 30 * HOUR, status: "ok" }));
  store.upsertPullRequests("mc", [pr(1, "feature/1-closed", "closed")], NOW);
  for (const cfg of [
    {
      repos: [{ id: "mc", github: "o/mc" }],
      loops: [{ id: "ta", repoId: "mc" }],
      crew: { sessions: [] },
    },
    {
      repos: [{ id: "mc", github: "o/mc" }],
      loops: [{ id: "ta", repoId: "mc" }],
      crew: { sessions: [{ repoId: "mc", checkout: "/x" }] },
    },
    { repos: [{ id: "mc", github: "o/mc" }], loops: [], crew: { sessions: [] } },
  ]) {
    const t = createBranchTidy({
      config: cfg as unknown as CcConfig,
      store,
      gh,
      dbPath: join(dir, "db.sqlite"),
      inClone: (_c, fn) => fn(),
      now: () => NOW,
    });
    expect(await t.sweep()).toEqual([]);
  }
  expect(deleted).toEqual([]);
});

it("a run parked on a closed PR holds its branch, like a live one", async () => {
  merged(1, "feature/1-a");
  merged(2, "feature/2-b");
  store.upsertRun(
    run("parked", "feature/1-a", {
      loop: {
        ...NEW_LOOP,
        prNumber: 1,
        hold: { kind: "pr-closed", reason: "closed", ended: false, worktree: null, wake: false },
      },
    }),
  );
  store.upsertRun(run("live", "feature/2-b", { loop: { ...NEW_LOOP, prNumber: 2 } }));
  const { gh, deleted } = fakeGh({ "feature/1-a": 48, "feature/2-b": 48 }, []);
  expect(await tidyWith(gh).sweep()).toEqual([]);
  expect(deleted).toEqual([]);
});

it("the sweep leaves an old branch this hub did not create", async () => {
  store.upsertRun(run("mine", "feature/mine", { endedAt: NOW - 40 * HOUR, status: "ok" }));
  merged(1, "feature/mine");
  merged(2, "docs/theirs");
  const { gh, deleted } = fakeGh({ "feature/mine": 48, "docs/theirs": 48 }, []);
  expect(await tidyWith(gh).sweep()).toEqual(["mc:feature/mine"]);
  expect(deleted).toEqual([ref("feature/mine")]);
});

it("a branch a review run touched, not made, is not this hub's to delete", async () => {
  store.upsertRun(
    run("rev", "feature/reviewed", { endedAt: NOW - 40 * HOUR, status: "ok", reviewId: 1 }),
  );
  merged(1, "feature/reviewed");
  const { gh, deleted } = fakeGh({ "feature/reviewed": 48 }, []);
  expect(await tidyWith(gh).sweep()).toEqual([]);
  expect(deleted).toEqual([]);
});

it("the sweep leaves an idle branch whose tip no merged PR carried, and one pushed to after its merge", async () => {
  store.upsertRun(run("a", "feature/a", { endedAt: NOW - 40 * HOUR, status: "ok" }));
  store.upsertRun(run("b", "feature/b", { endedAt: NOW - 40 * HOUR, status: "ok" }));
  store.upsertPullRequests("mc", [{ ...pr(1, "feature/b", "merged"), headSha: "older" }], NOW);
  const { gh, deleted } = fakeGh({ "feature/a": 48, "feature/b": 48 }, []);
  expect(await tidyWith(gh).sweep()).toEqual([]);
  expect(deleted).toEqual([]);
});

it("a hub with no runs of its own deletes nothing", async () => {
  store.upsertPullRequests("mc", [pr(1, "feature/1-x", "closed")], NOW);
  merged(2, "feature/2-y");
  const { gh, deleted } = fakeGh({ "feature/1-x": 48, "feature/2-y": 48 }, []);
  expect(await tidyWith(gh).sweep()).toEqual([]);
  expect(deleted).toEqual([]);
});

it("leaves a closed PR's branch with no run here", async () => {
  store.upsertPullRequests(
    "mc",
    [{ ...pr(2, "feature/2-theirs", "closed"), headSha: "sha-feature/2-theirs" }],
    NOW,
  );
  const { gh, deleted } = fakeGh({ "feature/2-theirs": 1 }, []);
  const t = tidyWith(gh);
  expect(await t.sweep()).toEqual([]);
  expect(deleted).toEqual([]);
});

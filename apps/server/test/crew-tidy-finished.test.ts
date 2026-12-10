import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FLIGHT_SIGNALS_SETTING, NEW_LOOP, type Run, scratchName } from "@mc/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { boardItem, prView } from "../../web/test/fixtures.ts";
import type { CcConfig } from "../src/config.ts";
import { createCrewTidy } from "../src/flight/tidy.ts";
import { Store } from "../src/store.ts";

const NOW = Date.UTC(2026, 10, 12);
let root: string;
let store: Store;
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
    cwd,
    encoding: "utf8",
  });

const config = (): CcConfig =>
  ({
    crew: {
      worktrees: join(root, "wt"),
      sessions: [
        {
          id: "s1",
          repoId: "mc",
          checkout: join(root, "clone"),
          seats: [
            { id: "guido-1", role: "GUIDO", accountId: "a", model: "opus", area: [] },
            { id: "guido-hold", role: "GUIDO", accountId: "a", model: "opus", area: [] },
          ],
        },
      ],
    },
  }) as unknown as CcConfig;

const run = (id: string, branch: string): Run => ({
  id,
  agentId: "guido-1",
  repoId: "mc",
  seq: 1,
  startedAt: NOW - 1000,
  endedAt: NOW - 500,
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
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mc-tidyfin-")));
  execFileSync("git", ["init", "-q", "-b", "main", join(root, "clone")]);
  writeFileSync(join(root, "clone", ".gitignore"), "node_modules\n");
  git(join(root, "clone"), "add", ".gitignore");
  git(join(root, "clone"), "commit", "-q", "-m", "init");
  mkdirSync(join(root, "wt"));
  store = new Store(":memory:");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const worktree = (name: string, branch: string): string => {
  const wt = join(root, "wt", name);
  git(join(root, "clone"), "worktree", "add", "-q", "-b", branch, wt);
  mkdirSync(join(wt, "node_modules"));
  writeFileSync(join(wt, "node_modules", "dep"), "x".repeat(50));
  return wt;
};

it("removes the worktree of a finished PR's ended run and trims a set-aside run's node_modules", async () => {
  const done = worktree("guido-1-1", "mc/1");
  const aside = worktree("guido-1-2", "mc/2");
  store.upsertRun(run("r1", "mc/1"));
  store.upsertRun(run("r2", "mc/2"));
  store.upsertPullRequests(
    "mc",
    [
      prView({ repoId: "mc", number: 1, branch: "mc/1", state: "merged" }),
      prView({ repoId: "mc", number: 2, branch: "mc/2", state: "open" }),
    ],
    NOW,
  );
  const tidy = createCrewTidy({ config: config(), store, pruneLocal: async () => [] });
  const r = await tidy.tidyFinished(NOW);
  expect(existsSync(done)).toBe(false);
  expect(existsSync(aside)).toBe(true);
  expect(existsSync(join(aside, "node_modules"))).toBe(false);
  expect(r.removed).toEqual(["r1"]);
  expect(r.trimmed).toEqual(["r2"]);
  // a merged PR's branch goes with its worktree; an open PR's stays
  expect(git(join(root, "clone"), "branch", "--list", "mc/1").trim()).toBe("");
  expect(git(join(root, "clone"), "branch", "--list", "mc/2").trim()).not.toBe("");
});

it("removes an unowned worktree whose ticket is closed, and says another once", async () => {
  const closed = worktree("guido-1-7", "feature/7-x");
  const open = worktree("guido-1-8", "feature/8-y");
  store.replaceBoard("mc", [
    boardItem({ repoId: "mc", issueNumber: 7, state: "done", closed: true }),
    boardItem({ repoId: "mc", issueNumber: 8, state: "in progress" }),
  ]);
  let woke = 0;
  const tidy = createCrewTidy({
    config: config(),
    store,
    pruneLocal: async () => [],
    attention: () => woke++,
  });
  expect((await tidy.tidyFinished(NOW)).unowned).toEqual([closed]);
  await tidy.tidyFinished(NOW);
  expect(existsSync(closed)).toBe(false);
  expect(existsSync(open)).toBe(true);
  // FLIGHT gets one durable call for it, and a second pass adds none
  const calls = () =>
    Object.values(
      (JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").signals ??
        {}) as Record<string, { kind: string; evidence: string }>,
    ).filter((x) => x.kind === "seat_call" && x.evidence.includes(open));
  expect(calls()).toHaveLength(1);
  expect(woke).toBe(1);
});

it("tells FLIGHT about each of two unowned worktrees found in the same millisecond", async () => {
  const a = worktree("guido-1-8", "feature/8-y");
  const b = worktree("guido-1-9", "feature/9-z");
  store.replaceBoard("mc", [
    boardItem({ repoId: "mc", issueNumber: 8, state: "in progress" }),
    boardItem({ repoId: "mc", issueNumber: 9, state: "in progress" }),
  ]);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  try {
    const tidy = createCrewTidy({ config: config(), store, pruneLocal: async () => [] });
    await tidy.tidyFinished(NOW);
    await tidy.tidyFinished(NOW);
  } finally {
    vi.restoreAllMocks();
  }
  const evidence = Object.values(
    (JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").signals ?? {}) as Record<
      string,
      { kind: string; evidence: string }
    >,
  )
    .filter((x) => x.kind === "seat_call")
    .map((x) => x.evidence);
  expect(evidence.filter((e) => e.includes(a))).toHaveLength(1);
  expect(evidence.filter((e) => e.includes(b))).toHaveLength(1);
});

const prs = (state: "open" | "closed" | "merged", branch: string, number: number) =>
  store.upsertPullRequests("mc", [prView({ repoId: "mc", number, branch, state })], NOW);
const tidyOf = (extra: Partial<Parameters<typeof createCrewTidy>[0]> = {}) =>
  createCrewTidy({ config: config(), store, pruneLocal: async () => [], ...extra });

it("removes the worktree of a closed (not merged) PR", async () => {
  const wt = worktree("guido-1-4", "mc/4");
  store.upsertRun(run("r4", "mc/4"));
  prs("closed", "mc/4", 4);
  expect((await tidyOf().tidyFinished(NOW)).removed).toEqual(["r4"]);
  expect(existsSync(wt)).toBe(false);
});

it("stops a finished run's app panes before removing its worktree", async () => {
  const wt = worktree("guido-1-app", "mc/app");
  store.upsertRun(run("rapp", "mc/app"));
  prs("merged", "mc/app", 12);
  let stopped = false;
  const tidy = tidyOf({
    stopApp: async (path) => {
      expect(path).toBe(wt);
      stopped = true;
    },
    remove: async (checkout, path) => {
      expect(checkout).toBe(join(root, "clone"));
      expect(path).toBe(wt);
      expect(stopped).toBe(true);
      rmSync(path, { recursive: true, force: true });
    },
  });

  expect((await tidy.tidyFinished(NOW)).removed).toEqual(["rapp"]);
  expect(existsSync(wt)).toBe(false);
});

it("removes an old unregistered folder but keeps folders named by a live run or seat", async () => {
  const sessionRoot = join(root, "wt", "s1");
  const orphan = join(sessionRoot, "guido-1-orphan");
  const live = join(sessionRoot, "guido-1-live");
  const held = join(sessionRoot, "guido-1-held");
  mkdirSync(orphan, { recursive: true });
  mkdirSync(live);
  mkdirSync(held);
  const old = new Date(NOW - 2 * 60 * 60_000);
  utimesSync(orphan, old, old);
  utimesSync(live, old, old);
  utimesSync(held, old, old);
  store.upsertRun({ ...run("rlive", "mc/live"), endedAt: null, status: "running" });
  store.setSeatSession({
    seatId: "guido-1",
    runId: "rlive",
    cliSessionId: "cli",
    state: "running",
    reason: null,
    worktree: live,
    updatedAt: NOW,
  });
  store.setSeatSession({
    seatId: "guido-hold",
    runId: null,
    cliSessionId: "hold",
    state: "idle",
    reason: null,
    worktree: held,
    updatedAt: NOW,
  });

  const tidy = tidyOf({ orphanGraceMs: 60 * 60_000 });
  await tidy.tidyFinished(NOW);
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(held)).toBe(true);
});

it("keeps an old unregistered folder named only by a set-aside run", async () => {
  const aside = join(root, "wt", "s1", "guido-1-aside");
  mkdirSync(aside, { recursive: true });
  const old = new Date(NOW - 2 * 60 * 60_000);
  utimesSync(aside, old, old);
  store.upsertRun({ ...run("raside", "mc/aside"), endedAt: null, status: "running" });
  store.setRunLoop("raside", {
    ...NEW_LOOP,
    phase: "review",
    hold: { kind: null, reason: null, ended: false, worktree: aside, wake: false },
  });

  await tidyOf({ orphanGraceMs: 60 * 60_000 }).tidyFinished(NOW);
  expect(existsSync(aside)).toBe(true);
});

it("waits for app panes to stop before removing an old unregistered folder", async () => {
  const orphan = join(root, "wt", "s1", "guido-1-orphan");
  mkdirSync(orphan, { recursive: true });
  const old = new Date(NOW - 2 * 60 * 60_000);
  utimesSync(orphan, old, old);
  let arrived: () => void = () => {};
  const stopping = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let release: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cycle = tidyOf({
    orphanGraceMs: 60 * 60_000,
    stopApp: async (path) => {
      expect(path).toBe(orphan);
      arrived();
      await stopped;
    },
  }).tidyFinished(NOW);

  await stopping;
  expect(existsSync(orphan)).toBe(true);
  release();
  await cycle;
  expect(existsSync(orphan)).toBe(false);
});

it("keeps an orphan claimed during its clone-locked scan", async () => {
  const orphan = join(root, "wt", "s1", "guido-1-orphan");
  mkdirSync(orphan, { recursive: true });
  const old = new Date(NOW - 2 * 60 * 60_000);
  utimesSync(orphan, old, old);
  let inClone = false;
  let claimed = false;
  const tidy = tidyOf({
    orphanGraceMs: 60 * 60_000,
    inClone: async (_checkout, fn) => {
      inClone = true;
      try {
        return await fn();
      } finally {
        inClone = false;
      }
    },
    isStarting: (path) => {
      expect(inClone).toBe(true);
      if (!claimed && path === orphan) {
        claimed = true;
        store.setSeatSession({
          seatId: "guido-1",
          runId: "rclaimed",
          cliSessionId: "claimed",
          state: "running",
          reason: null,
          worktree: orphan,
          updatedAt: NOW,
        });
      }
      return false;
    },
  });

  await tidy.tidyFinished(NOW);
  expect(existsSync(orphan)).toBe(true);
});

it("keeps an orphan when its app panes cannot stop", async () => {
  const orphan = join(root, "wt", "s1", "guido-1-orphan");
  mkdirSync(orphan, { recursive: true });
  const old = new Date(NOW - 2 * 60 * 60_000);
  utimesSync(orphan, old, old);

  await tidyOf({
    orphanGraceMs: 60 * 60_000,
    stopApp: async () => {
      throw new Error("pane stayed open");
    },
  }).tidyFinished(NOW);
  expect(existsSync(orphan)).toBe(true);
});

it("removes the worktree of an ended run whose ticket is closed and that has no PR", async () => {
  const wt = worktree("guido-1-3", "mc/3");
  store.upsertRun({ ...run("r3", "mc/3"), ticket: "mc#3" });
  store.replaceBoard("mc", [boardItem({ repoId: "mc", issueNumber: 3, state: "done" })]);
  expect((await tidyOf().tidyFinished(NOW)).removed).toEqual(["r3"]);
  expect(existsSync(wt)).toBe(false);
});

it("leaves a worktree alone while another run is live on its branch", async () => {
  const wt = worktree("guido-1-5", "mc/5");
  store.upsertRun(run("r5", "mc/5"));
  store.upsertRun({ ...run("r5b", "mc/5"), endedAt: null, status: "running" });
  prs("merged", "mc/5", 5);
  const r = await tidyOf().tidyFinished(NOW);
  expect(r).toEqual({ removed: [], trimmed: [], unowned: [] });
  expect(existsSync(join(wt, "node_modules"))).toBe(true);
});

it("leaves a worktree a seat still holds", async () => {
  const wt = worktree("guido-1-6", "mc/6");
  store.upsertRun(run("r6", "mc/6"));
  store.setSeatSession({
    seatId: "guido-1",
    runId: null,
    cliSessionId: "cli",
    state: "idle",
    reason: null,
    worktree: wt,
    updatedAt: NOW,
  });
  const r = await tidyOf().tidyFinished(NOW);
  expect(r).toEqual({ removed: [], trimmed: [], unowned: [] });
  expect(existsSync(join(wt, "node_modules"))).toBe(true);
});

it("waits for the clone lock, then skips a branch a run went live on meanwhile", async () => {
  const wt = worktree("guido-1-7", "mc/7");
  store.upsertRun(run("r7", "mc/7"));
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  let started = false;
  // a pretend prepareCheckout: it holds the lock while the run is not yet recorded
  const inClone = async <T>(_c: string, fn: () => Promise<T>): Promise<T> => {
    await held;
    started = true;
    return await fn();
  };
  const cycle = tidyOf({ inClone }).tidyFinished(NOW);
  await new Promise((r) => setTimeout(r, 20));
  expect(started).toBe(false);
  expect(existsSync(join(wt, "node_modules"))).toBe(true);
  store.upsertRun({ ...run("r7b", "mc/7"), endedAt: null, status: "running" });
  release();
  expect(await cycle).toEqual({ removed: [], trimmed: [], unowned: [] });
  expect(existsSync(join(wt, "node_modules"))).toBe(true);
});

it("removes the worktree of an ended run whose ticket is closed on GitHub, card not in Done", async () => {
  const wt = worktree("guido-1-8", "mc/8");
  store.upsertRun({ ...run("r8", "mc/8"), ticket: "mc#8" });
  store.replaceBoard("mc", [
    boardItem({ repoId: "mc", issueNumber: 8, state: "in progress", closed: true }),
  ]);
  expect((await tidyOf().tidyFinished(NOW)).removed).toEqual(["r8"]);
  expect(existsSync(wt)).toBe(false);
});

it("removes a closed ticket's worktree after the recent-run window", async () => {
  const wt = worktree("guido-1-old", "mc/old");
  store.upsertRun({
    ...run("rold", "mc/old"),
    endedAt: NOW - 31 * 86_400_000,
    ticket: "mc#99",
  });
  store.replaceBoard("mc", [boardItem({ repoId: "mc", issueNumber: 99, closed: true })]);

  expect((await tidyOf().tidyFinished(NOW)).removed).toEqual(["rold"]);
  expect(existsSync(wt)).toBe(false);
});

it("keeps node_modules of a run that is resuming, in the supervisor's real order", async () => {
  const wt = worktree("guido-1-9", "mc/9");
  store.upsertRun(run("r9", "mc/9"));
  const startingNow = new Set<string>();
  // a one-slot lock, as the supervisor's inClone is
  let tail: Promise<unknown> = Promise.resolve();
  const inClone = <T>(_c: string, fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  };
  const tidy = tidyOf({ inClone, isStarting: (p) => startingNow.has(p) });
  let lockFree: () => void = () => {};
  const free = new Promise<void>((r) => {
    lockFree = r;
  });
  let rowWritten: () => void = () => {};
  const rowGate = new Promise<void>((r) => {
    rowWritten = r;
  });
  const resume = async () => {
    await inClone("c", async () => {
      await new Promise((r) => setTimeout(r, 10)); // the install
      startingNow.add(wt);
    });
    lockFree();
    // the lock is free; the run row is written only after the tidy has looked
    await rowGate;
    await new Promise((r) => setTimeout(r, 30));
    store.upsertRun({ ...run("r9b", "mc/9"), endedAt: null, status: "running" });
    startingNow.delete(wt);
  };
  const resuming = resume();
  await free; // the tidy meets the gap
  expect(await tidy.tidyFinished(NOW)).toEqual({ removed: [], trimmed: [], unowned: [] });
  rowWritten();
  await resuming;
  expect(existsSync(join(wt, "node_modules"))).toBe(true);
});

it("trims node_modules of a run set aside at review: no end, no seat, its PR open", async () => {
  const wt = worktree("guido-1-10", "mc/10");
  store.upsertRun({ ...run("r10", "mc/10"), endedAt: null, status: "running" });
  store.setRunLoop("r10", {
    ...NEW_LOOP,
    phase: "review",
    hold: { kind: null, reason: null, ended: false, worktree: wt, wake: false },
  });
  prs("open", "mc/10", 10);
  expect(await tidyOf().tidyFinished(NOW)).toEqual({ removed: [], trimmed: ["r10"], unowned: [] });
  expect(existsSync(wt)).toBe(true);
  expect(existsSync(join(wt, "node_modules"))).toBe(false);
});

it("never removes a set-aside run's worktree, even when its PR has merged", async () => {
  const wt = worktree("guido-1-11", "mc/11");
  store.upsertRun({ ...run("r11", "mc/11"), endedAt: null, status: "running" });
  store.setRunLoop("r11", {
    ...NEW_LOOP,
    phase: "review",
    hold: { kind: null, reason: null, ended: false, worktree: wt, wake: false },
  });
  prs("merged", "mc/11", 11);
  expect((await tidyOf().tidyFinished(NOW)).removed).toEqual([]);
  expect(existsSync(wt)).toBe(true);
});

const reviewWorktree = (id: number): string => {
  const wt = join(root, "wt", "s1", scratchName("guido-1", id));
  git(join(root, "clone"), "worktree", "add", "-q", "--detach", wt);
  return wt;
};
const queuedReview = (): number =>
  store.requestReview({
    authorRunId: "author",
    repoId: "mc",
    seatId: "guido-1",
    prNumber: 1,
    sha: "a".repeat(40),
    epoch: 0,
    attempt: 1,
    round: 1,
    at: NOW,
  }) as number;
const seatCalls = () =>
  Object.values(
    (JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").signals ?? {}) as Record<
      string,
      { kind: string; evidence: string; ref: string | null }
    >,
  ).filter((x) => x.kind === "seat_call");

it.each(["queued", "starting", "running"] as const)(
  "leaves the worktree of a %s review alone, even when a closed ticket has its number",
  async (state) => {
    const id = queuedReview();
    if (state !== "queued") store.setReviewState(id, ["queued"], "starting", { at: NOW });
    if (state === "running")
      store.setReviewState(id, ["starting"], "running", { at: NOW, runId: "rreview" });
    const wt = reviewWorktree(id);
    store.replaceBoard("mc", [boardItem({ repoId: "mc", issueNumber: id, closed: true })]);

    expect((await tidyOf().tidyFinished(NOW)).unowned).toEqual([]);
    expect(existsSync(wt)).toBe(true);
    expect(seatCalls()).toEqual([]);
  },
);

it("leaves a reported review's worktree alone while its run has not ended", async () => {
  const id = queuedReview();
  store.upsertRun({ ...run("rreview", "mc/none"), branch: null, endedAt: null, status: "running" });
  store.setReviewState(id, ["queued"], "starting", { at: NOW });
  store.setReviewState(id, ["starting"], "running", { at: NOW, runId: "rreview" });
  store.setReviewState(id, ["running"], "reported", { at: NOW });
  const wt = reviewWorktree(id);
  store.replaceBoard("mc", [boardItem({ repoId: "mc", issueNumber: id, closed: true })]);

  expect((await tidyOf().tidyFinished(NOW)).unowned).toEqual([]);
  expect(existsSync(wt)).toBe(true);
  expect(seatCalls()).toEqual([]);
});

it("does not read an ended review's id as a ticket number", async () => {
  const id = queuedReview();
  store.setReviewState(id, ["queued"], "failed", { at: NOW });
  const wt = reviewWorktree(id);
  store.replaceBoard("mc", [boardItem({ repoId: "mc", issueNumber: id, closed: true })]);

  expect((await tidyOf().tidyFinished(NOW)).unowned).toEqual([]);
  expect(existsSync(wt)).toBe(true);
  expect(seatCalls()).toHaveLength(1);
  expect(seatCalls()[0]?.evidence).toContain("its ticket is unknown");
});

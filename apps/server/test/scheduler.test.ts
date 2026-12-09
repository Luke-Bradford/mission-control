import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKFILL_COLLECTOR,
  type BoardItem,
  COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT,
  type CrewRow,
  ENGINE_TICK_MS,
  FLIGHT_LOOPS_SETTING,
  freezeRules,
  GITHUB_RATE_SETTING,
  GITHUB_SLOWED_PREFIX,
  type HudState,
  MACHINE_COLLECTOR,
  type MachineSample,
  type PullRequestView,
  REPO_UNWATCHED_REASON,
  type RepoRules,
  type Run,
  SESSION_SPEND_INTERVAL_MS,
  type TestLockState,
  type UsageSample,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdItem, holds } from "../src/attention/holds.ts";
import { ChangeBus, type Topic } from "../src/bus.ts";
import { CliHold } from "../src/cli/update.ts";
import { collectorName, FOLD_WINDOW_MS } from "../src/collectors/common.ts";
import {
  forgetGithubToken,
  MISSING_SCOPE_PREFIX,
  githubToken as readGithubToken,
} from "../src/collectors/github.ts";
import type { RateLimits } from "../src/collectors/rate-limit.ts";
import {
  OAUTH_USAGE_SOURCE,
  sampleClaude,
  USAGE_BACKOFF_CAP_MS,
  USAGE_BACKOFF_SETTING,
  USAGE_RATE_LIMIT_MAX_AGE_MS,
} from "../src/collectors/usage-claude.ts";
import { fetchUsage } from "../src/collectors/usage-sources.ts";
import type { CcConfig } from "../src/config.ts";
import { TRANSCRIPT_RETENTION_DEFAULTS } from "../src/config.ts";
import { type TakeDeps, takeNext } from "../src/engine/queue.ts";
import { flightState, markItemsShown } from "../src/flight/state.ts";
import * as hud from "../src/hud/hud.ts";
import * as views from "../src/hud/views.ts";
import { SupervisorError, type SupervisorEvent } from "../src/runtime/supervisor.ts";
import {
  BACKFILL_BUDGET_MS,
  BACKFILL_FIRST_DELAY_MS,
  BACKFILL_INTERVAL_MS,
  boardRefreshGap,
  type Collectors,
  createScheduler,
  DIGEST_RETENTION_MS,
  EMIT_COALESCE_MS,
  ENGINE_FIRST_DELAY_MS,
  FLOW_FIRST_DELAY_MS,
  FLOW_INTERVAL_MS,
  JOBS,
  type Job,
  MACHINE_INTERVAL_MS,
  MACHINE_STATUS_MS,
  MAINTENANCE_INTERVAL_MS,
  PR_SWEEP_FIRST_DELAY_MS,
  PR_SWEEP_MS,
  refreshOnSeatFree,
  type SchedulerDeps,
  STAGGERED_FIRST_DELAY_MS,
  waitedPrNumbers,
} from "../src/scheduler.ts";
import { ACK_ABSENT_MS, Store } from "../src/store.ts";
import {
  DISK_LOW_NOTE_KEY,
  FILE_SERVICE_RESTART_SETTING,
  FILE_SERVICE_RUNAWAY_KEY,
  MACHINE_CAPACITY_KEY,
} from "../src/telemetry/machine-capacity.ts";
import {
  AUTO_UPDATE_INTERVAL_MS,
  type AutoUpdateDeps,
  createAutoUpdate,
  createHeldUpdateNote,
  HUB_UPDATE_HELD_KEY,
  heldStarts,
  UPDATE_HOLD_OWNER,
  UPDATE_HOLD_TEXT,
  VERSION_CHECK_MS,
} from "../src/update.ts";
import { defined } from "./defined.ts";

const NOW = Date.parse("2026-10-17T12:00:00Z");

let dir: string;
let store: Store;
let bus: ChangeBus;
let topics: Topic[];
let config: CcConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-sched-"));
  store = new Store(join(dir, "mc.sqlite"));
  bus = new ChangeBus();
  // Each test's own array: a scheduler a test never stopped cannot write into a later test's.
  const seen: Topic[] = [];
  topics = seen;
  bus.subscribe((t) => seen.push(t));
  config = {
    operator: { id: "operator", timezone: "Europe/London" },
    accounts: [
      { id: "claude-main", vendor: "claude", alertAt: 85, stopAt: 95 },
      { id: "codex-main", vendor: "codex", alertAt: 70, stopAt: 80 },
    ],
    repos: [{ id: "shop-app", github: "o/shop-app", project: 2, statusMap: {}, autonomy: "draft" }],
    loops: [
      {
        id: "shop-app-ta",
        repoId: "shop-app",
        kind: "ta-loop",
        accountId: "claude-main",
        stateDir: join(dir, "ta"),
        worktree: join(dir, "wt"),
        launchdLabel: "x",
      },
      {
        id: "studio-builder",
        repoId: "shop-app",
        kind: "studio-loop",
        accountId: "claude-main",
        stateDir: join(dir, "st"),
        logsDir: join(dir, "st-logs"),
        worktree: join(dir, "wt2"),
        launchdLabel: "y",
      },
    ],
    poll: { usageMinutes: 30, githubSeconds: 60 },
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks(); // the prune test's hud stubs must not carry into later tests
  rmSync(dir, { recursive: true, force: true });
});

const sample = (over: Partial<UsageSample>): UsageSample => ({
  accountId: "claude-main",
  window: "5h",
  at: NOW,
  pct: 10,
  resetAt: NOW + 3600e3,
  source: "oauth-usage",
  ...over,
});

const machineSample = (over: Partial<MachineSample> = {}): MachineSample => ({
  at: NOW,
  cpuPct: null,
  cores: 8,
  memUsedBytes: 1,
  memTotalBytes: 2,
  diskFreeBytes: 20 * 1024 ** 3,
  diskTotalBytes: 100 * 1024 ** 3,
  agents: null,
  ...over,
});

/** Past the staggered first ticks of the jobs the tests watch (sessions, ta, studio, github, usage, machine, maintenance), before the 15 s loop tick. */
const START_UP_MS = 10_000;
/** When start() first ticks `job`. */
const firstTick = (job: Job): number => STAGGERED_FIRST_DELAY_MS[job] ?? 0;

function stubs(over: Partial<Collectors> = {}): Collectors {
  return {
    ta: vi.fn(async () => undefined),
    studio: vi.fn(async () => undefined),
    launchctl: vi.fn(async () => ({ code: 0, stdout: "" })),
    sessions: vi.fn(() => []),
    githubToken: vi.fn(async () => "tok"),
    makeGql: vi.fn(() => async () => ({})),
    makeRest: vi.fn(() => async () => ({ status: 200, headers: new Headers(), body: [] })),
    notifications: vi.fn(async () => ({ changed: true })),
    github: vi.fn(async () => ({ boards: true, escalations: true })),
    githubPrs: vi.fn(async () => ({ boards: false, escalations: false })),
    followPrs: vi.fn(async () => false),
    prSweep: vi.fn(async () => ({ boards: true, escalations: false })),
    flow: vi.fn(async () => undefined),
    backfill: vi.fn(() => ({ folded: 0, left: 0, failed: 0 })),
    rewriteSummaries: vi.fn(() => ({ rewritten: 0, done: true })),
    fillTitles: vi.fn(async () => ({ filled: 0, done: true })),
    cli: vi.fn(async () => ({ cask: false as const, found: true })),
    cliOps: vi.fn(() => null),
    claude: vi.fn(async () => []),
    codex: vi.fn(async () => []),
    machine: vi.fn(async (_prevCpus, prev, now) => ({
      sample: machineSample({ at: now, cpuPct: prev ? 5 : null }),
      cpus: [],
      errors: [],
    })),
    sessionSpend: vi.fn(() => ({ files: 0, added: 0 })),
    ...over,
  };
}

const row = (collector: string) => store.status().find((s) => s.collector === collector);

/** Sends the topics queued in the current coalescing window (needs fake timers). */
const flushEmits = () => vi.advanceTimersByTime(EMIT_COALESCE_MS);

/** A run of the ta loop, to make a crew row change. */
const taRun = (seq: number): Run => ({
  id: `ta-${seq}`,
  agentId: "shop-app-ta",
  repoId: "shop-app",
  seq,
  startedAt: NOW,
  endedAt: null,
  status: "running",
  sessionId: null,
  model: null,
  branch: null,
  ticket: null,
  costUsd: null,
  tokens: null,
  transcriptPath: "/x/y.log",
  prs: [],
  summary: null,
  reviewId: null,
});

describe("scheduler", () => {
  it("closes unwatched Needs-you items at start and on a later sweep", async () => {
    vi.useFakeTimers({ now: NOW });
    const addUnwatchedQuestion = (id: string, n: number) => {
      store.upsertRun({
        id,
        agentId: "gone-seat",
        repoId: "studio",
        seq: 1,
        startedAt: NOW - 60_000,
        endedAt: null,
        status: "running",
        sessionId: "cli",
        model: "x",
        branch: "studio/1",
        ticket: `studio#${n}`,
        costUsd: null,
        tokens: null,
        transcriptPath: "/x",
        prs: [],
        summary: null,
      } satisfies Run);
      const question = store.addQuestion({
        agentId: "gone-seat",
        runId: id,
        text: `Studio question ${n}`,
        at: NOW - 60_000,
      });
      return `ask:${question}`;
    };
    const first = addUnwatchedQuestion("studio-run-1", 1);
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });

    s.start();
    await vi.advanceTimersByTimeAsync(firstTick("ta"));
    expect(store.questionClosure(first, NOW - 60_000)).toMatchObject({
      kind: "repo-unwatched",
      reason: REPO_UNWATCHED_REASON,
    });
    await vi.advanceTimersByTimeAsync(EMIT_COALESCE_MS);
    expect(topics).toContain("attention");

    const second = addUnwatchedQuestion("studio-run-2", 2);
    await s.tick("ta");
    expect(store.questionClosure(second, NOW - 60_000)).toMatchObject({
      kind: "repo-unwatched",
      reason: REPO_UNWATCHED_REASON,
    });
    expect(store.flightDecisions(0, 10).filter((d) => d.ref === "studio#2")).toHaveLength(1);
    await s.stop();
  });

  it("runs transcript maintenance with default retention", async () => {
    const transcripts = vi.fn(async () => ({ gzipped: 1, deleted: 0, skippedLive: 0, failed: [] }));
    const log = vi.fn();
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      collectors: stubs({ transcripts }),
      log,
    });
    await s.tick("transcripts");
    expect(transcripts).toHaveBeenCalledWith({
      store,
      now: NOW,
      retention: TRANSCRIPT_RETENTION_DEFAULTS,
    });
    expect(log).toHaveBeenCalledWith("transcripts: 1 gzipped, 0 deleted, 0 failed");
  });

  it("starts transcript maintenance after one minute, then every six hours", async () => {
    vi.useFakeTimers();
    config.crew = {
      worktrees: join(dir, "worktrees"),
      maxSeats: 1,
      transcripts: { gzipAfterHours: 2, deleteAfterDays: 3 },
      sessions: [],
    };
    const transcripts = vi.fn(async () => ({ gzipped: 0, deleted: 0, skippedLive: 0, failed: [] }));
    const log = vi.fn();
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      collectors: stubs({ transcripts }),
      log,
    });
    s.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(transcripts).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(transcripts).toHaveBeenCalledTimes(1);
    expect(transcripts).toHaveBeenLastCalledWith({
      store,
      now: NOW,
      retention: { gzipAfterHours: 2, deleteAfterDays: 3 },
    });
    expect(log).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(transcripts).toHaveBeenCalledTimes(2);
    await s.stop();
  });

  it("skips a job tick while the previous run of that job is still in flight", async () => {
    let release: () => void = () => undefined;
    const ta = vi.fn(
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs({ ta }) });
    const first = s.tick("ta");
    expect(await s.tick("ta")).toBe("skipped");
    expect(ta).toHaveBeenCalledTimes(1);
    expect(await s.tick("studio")).toBe("ran"); // other jobs are not blocked
    release();
    expect(await first).toBe("ran");
    const again = s.tick("ta");
    release();
    expect(await again).toBe("ran");
    expect(ta).toHaveBeenCalledTimes(2);
  });

  describe("starts and a waiting Update", () => {
    const SEAT = "guido-1";
    let hold: CliHold;
    let started: number[];
    let logs: string[];
    const card = (n: number): BoardItem => ({
      repoId: "shop-app",
      issueNumber: n,
      title: `Ticket ${n}`,
      status: "Ready",
      state: "planned",
      labels: [],
      assignees: [],
      priority: null,
      updatedAt: NOW,
      url: "u",
      stage: null,
      owner: null,
      parent: null,
      subIssues: null,
      blockedBy: [],
      milestone: null,
      size: "S",
      closed: false,
      prioritySource: null,
      createdAt: NOW - 1000,
      itemId: `I${n}`,
      projectId: "P1",
    });
    const rules: RepoRules = freezeRules({
      pickFrom: ["Ready"],
      promoteBacklog: false,
      needs: [],
      areas: {},
      hardRules: ["CLAUDE.md"],
      hardRulesSet: true,
      hardRulesBy: "operator",
      alwaysAsk: [],
      uat: { labels: [], paths: [] },
      checks: [],
    });
    /** The real queue take, with a start that refuses while new runs are held, as the supervisor's does. */
    const takeDeps = (): TakeDeps => ({
      config,
      store,
      enabled: true,
      login: "me",
      rules: async () => rules,
      readCard: async (_repoId, issue) => store.boardItem("shop-app", issue),
      git: async () => "",
      transientTakes: new Map(),
      now: () => NOW,
      log: (line) => logs.push(line),
      supervisor: {
        async startRun(seatId, issue) {
          if (hold.reason !== null) throw new SupervisorError(409, hold.reason);
          started.push(issue);
          store.upsertRun({
            id: `${seatId}:${issue}`,
            agentId: seatId,
            repoId: "shop-app",
            seq: 1,
            startedAt: NOW,
            endedAt: null,
            status: "running",
            sessionId: null,
            model: "haiku",
            branch: `feature/${issue}-x`,
            ticket: `shop-app#${issue}`,
            ticketTitle: "x",
            costUsd: null,
            tokens: null,
            transcriptPath: "",
            prs: [],
            summary: null,
          });
          return { runId: `${seatId}:${issue}`, branch: `feature/${issue}-x` };
        },
      },
    });
    const schedulerWith = (over: Partial<SchedulerDeps> = {}) => {
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs(),
        cliHold: hold,
        ...over,
      });
      s.setEngine({
        tick: () => takeNext(takeDeps(), SEAT),
        reconcileRepo: async () => undefined,
      });
      return s;
    };

    beforeEach(() => {
      hold = new CliHold();
      started = [];
      logs = [];
      config.repos = [{ ...defined(config.repos[0]), autonomy: "merge" }];
      config.crew = {
        worktrees: join(dir, "worktrees"),
        maxSeats: 2,
        sessions: [
          {
            id: "shop-crew",
            repoId: "shop-app",
            checkout: join(dir, "clone"),
            seats: [
              { id: SEAT, role: "GUIDO", accountId: "claude-main", model: "haiku", area: [] },
            ],
          },
        ],
      };
      store.replaceBoard("shop-app", [card(5)]);
      store.replaceQueues([{ seatId: SEAT, items: [{ repoId: "shop-app", issue: 5 }] }]);
    });

    it("starts a start the hold refused exactly once after the Update runs", async () => {
      const s = schedulerWith();
      hold.hold(UPDATE_HOLD_TEXT, UPDATE_HOLD_OWNER);
      await s.tick("engine");
      expect(started).toEqual([]);
      expect(logs).toEqual([`${SEAT}: could not take shop-app#5: ${UPDATE_HOLD_TEXT}`]);
      expect(store.queue(SEAT).map((q) => [q.issue, q.takenAt])).toEqual([[5, null]]);
      // the Update has run: the hold lifts, and nothing else wakes the queue
      hold.release(UPDATE_HOLD_OWNER);
      await vi.waitFor(() => expect(started).toEqual([5]));
      await s.stop();
      expect(started).toEqual([5]);
      expect(store.queue(SEAT)).toEqual([]);
    });

    it("retries after an engine pass that was running when the hold lifted", async () => {
      let passes = 0;
      let finish: () => void = () => undefined;
      const s = schedulerWith();
      s.setEngine({
        tick: async () => {
          passes++;
          // the first pass is refused under the hold and is still running when the hold lifts
          if (passes === 1)
            await new Promise<void>((r) => {
              finish = r;
            });
          await takeNext(takeDeps(), SEAT);
        },
        reconcileRepo: async () => undefined,
      });
      hold.hold(UPDATE_HOLD_TEXT, UPDATE_HOLD_OWNER);
      const first = s.tick("engine");
      hold.release(UPDATE_HOLD_OWNER);
      hold.hold(UPDATE_HOLD_TEXT, UPDATE_HOLD_OWNER);
      // no second pass overlaps the running one
      expect(passes).toBe(1);
      finish();
      await first;
      expect(started).toEqual([]);
      hold.release(UPDATE_HOLD_OWNER);
      await vi.waitFor(() => expect(started).toEqual([5]));
      await s.stop();
      expect(passes).toBe(3);
    });

    it("counts each start the Update hold refused until the Update runs", async () => {
      store.replaceBoard("shop-app", [card(5), card(6)]);
      const s = schedulerWith();
      hold.hold(UPDATE_HOLD_TEXT, UPDATE_HOLD_OWNER);
      await s.tick("engine");
      await s.tick("engine");
      store.replaceQueues([{ seatId: SEAT, items: [{ repoId: "shop-app", issue: 6 }] }]);
      await s.tick("engine");
      expect(started).toEqual([]);
      // two tickets refused, the first one twice: each ticket counts once
      expect(heldStarts(store)).toEqual(["shop-app#5", "shop-app#6"]);
      // the Update has run: its count goes with its note
      createHeldUpdateNote(store, bus)(null);
      expect(heldStarts(store)).toEqual([]);
      await s.stop();
    });

    it("records an engine pass the release starts that fails", async () => {
      const s = schedulerWith();
      s.setEngine({
        tick: async () => {
          throw new Error("engine pass failed");
        },
        reconcileRepo: async () => undefined,
      });
      hold.hold(UPDATE_HOLD_TEXT, UPDATE_HOLD_OWNER);
      hold.release(UPDATE_HOLD_OWNER);
      await vi.waitFor(() =>
        expect(row("scheduler:engine")).toMatchObject({ ok: false, error: "engine pass failed" }),
      );
      await s.stop();
    });

    it("starts a free seat's Ready ticket while a hard-rule Update waits for a person", async () => {
      config.updates = { hub: "auto", cli: "off" };
      const update = vi.fn(async () => ({ swapped: true as const }));
      const autoUpdate = createAutoUpdate({
        enabled: true,
        updater: {
          check: async () => ({
            sha: "a".repeat(40),
            checkedAt: NOW,
            behind: 1,
            canUpdate: true,
            reason: null,
          }),
          changes: async () => ({ commits: ["a1 hard rule"], paths: ["CLAUDE.md"] }),
          update,
          restart: () => undefined,
        } as unknown as AutoUpdateDeps["updater"],
        held: createHeldUpdateNote(store, bus),
        blocked: () => null,
        locked: () => null,
        headSha: async () => null,
        record: () => undefined,
      });
      const s = schedulerWith({ autoUpdate: async () => void (await autoUpdate()) });
      await s.tick("update");
      // the Update is waiting for someone to run it, and does not run itself
      expect(update).not.toHaveBeenCalled();
      expect(store.notes().some((n) => n.key === HUB_UPDATE_HELD_KEY)).toBe(true);
      await s.tick("engine");
      expect(started).toEqual([5]);
      expect(hold.reason).toBeNull();
      expect(store.notes().some((n) => n.key === HUB_UPDATE_HELD_KEY)).toBe(true);
      await s.stop();
    });
  });

  it("records a throwing collector in collector status and never throws", async () => {
    vi.useFakeTimers();
    const ta = vi.fn(async () => {
      throw new Error("disk on fire");
    });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs({ ta }) });
    await expect(s.tick("ta")).resolves.toBe("ran");
    expect(row("ta-loop:shop-app-ta")).toMatchObject({ ok: false, error: "disk on fire" });
    flushEmits();
    expect(topics).toEqual(expect.arrayContaining(["agents", "health"]));
  });

  it("survives a store that cannot record status (e.g. database is locked): tick never rejects", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      store.setStatus = () => {
        throw new Error("database is locked");
      };
      const c = stubs({
        ta: vi.fn(async () => {
          throw new Error("collector broke");
        }),
        githubToken: vi.fn(async () => {
          throw new Error("gh: could not read a GitHub token (run `gh auth login`)");
        }),
        makeGql: vi.fn(() => {
          throw new Error("unreachable");
        }),
        sessions: vi.fn(() => []),
      });
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      for (const job of ["ta", "studio", "sessions", "github", "usage"] as const) {
        await expect(s.tick(job)).resolves.toBe("ran");
      }
      // A job that rejects outright (here: the gql factory throws) is also contained.
      const c2 = stubs({
        makeGql: vi.fn(() => {
          throw new Error("factory broke");
        }),
      });
      const s2 = createScheduler({ config, store, bus, now: () => NOW, collectors: c2 });
      await expect(s2.tick("github")).resolves.toBe("ran");
      // The timer path (`void tick`) must not produce an unhandled rejection either.
      vi.useFakeTimers();
      const s3 = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      s3.start();
      await vi.advanceTimersByTimeAsync(15_000);
      await s3.stop();
      const written = stderr.mock.calls.map((a) => String(a[0])).join("");
      expect(written).toContain(
        "could not record status for ta-loop:shop-app-ta: database is locked",
      );
      expect(written).not.toContain("collector broke"); // only the name and the DB error
    } finally {
      stderr.mockRestore();
    }
  });

  it("passes each loop of the right kind to its collector, with the operator timezone for studio", async () => {
    const c = stubs();
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("ta");
    await s.tick("studio");
    expect(c.ta).toHaveBeenCalledTimes(1);
    expect(vi.mocked(c.ta).mock.calls[0]?.slice(0, 3)).toEqual([config.loops[0], store, NOW]);
    expect(vi.mocked(c.studio).mock.calls[0]?.slice(0, 4)).toEqual([
      config.loops[1],
      store,
      "Europe/London",
      NOW,
    ]);
  });

  it("shows a paused loop's failing read as paused, not as a failure from days ago", async () => {
    mkdirSync(join(dir, "ta"), { recursive: true });
    writeFileSync(join(dir, "ta", "PAUSE"), "");
    const c = stubs({
      ta: vi.fn(async (loop: { id: string }, st: Store) => {
        st.setStatus(`ta-loop:${loop.id}`, false, "launchd job not running");
      }),
      studio: vi.fn(async (loop: { id: string }, st: Store) => {
        st.setStatus(`studio-loop:${loop.id}`, false, "launchd job not running");
      }),
    });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("ta");
    await s.tick("studio");
    const row = (name: string) => store.status().find((r) => r.collector === name);
    expect(row("ta-loop:shop-app-ta")).toMatchObject({
      ok: true,
      error: "paused (read failed: launchd job not running)",
    });
    // the studio loop is not paused: its failure stays
    expect(row("studio-loop:studio-builder")).toMatchObject({ ok: false });
  });

  it("writes a paused loop's failure once: a steady failure does not move readVersion", async () => {
    mkdirSync(join(dir, "ta"), { recursive: true });
    writeFileSync(join(dir, "ta", "PAUSE"), "");
    const c = stubs({
      ta: vi.fn(async (loop: { id: string }, st: Store) => {
        st.setStatus(`ta-loop:${loop.id}`, false, "launchd job not running");
      }),
    });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("ta");
    const v = store.readVersion();
    await s.tick("ta");
    expect(store.readVersion()).toBe(v);
  });

  it("shows a paused repo's failing PR read as paused; an unpaused repo's stays failing", async () => {
    const failing = vi.fn(async () => {
      throw new Error("HTTP 502");
    });
    const run = async () => {
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ prSweep: failing }),
      });
      await s.tick("prs");
    };
    await run();
    expect(row("github:shop-app:prs")).toMatchObject({ ok: false, error: "HTTP 502" });
    mkdirSync(join(dir, "ta"), { recursive: true });
    writeFileSync(join(dir, "ta", "PAUSE"), "");
    config.loops = config.loops.filter((l) => l.kind === "ta-loop");
    await run();
    expect(row("github:shop-app:prs")).toMatchObject({
      ok: true,
      error: "paused (read failed: HTTP 502)",
    });
  });

  it("hands both loop collectors the launchctl runner", async () => {
    const c = stubs();
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("ta");
    await s.tick("studio");
    expect(vi.mocked(c.ta).mock.calls[0]?.[5]).toBe(c.launchctl);
    expect(vi.mocked(c.studio).mock.calls[0]?.[6]).toBe(c.launchctl);
  });

  it("keeps the latest live sessions in memory", async () => {
    const live = [
      { pid: 1, sessionId: "s", cwd: "/x", startedAt: 1, status: null, name: "", alive: true },
    ];
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      collectors: stubs({ sessions: () => live }),
    });
    expect(s.sessions()).toEqual([]);
    await s.tick("sessions");
    expect(s.sessions()).toEqual(live);
  });

  it("hands the studio collector the sessions tick's live sessions, without re-reading them", async () => {
    const live = [
      { pid: 1, sessionId: "s", cwd: "/x", startedAt: 1, status: null, name: "", alive: true },
    ];
    const sessions = vi.fn(() => live);
    const c = stubs({ sessions });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("sessions");
    await s.tick("studio");
    await s.tick("studio");
    expect(sessions).toHaveBeenCalledTimes(1);
    expect(vi.mocked(c.studio).mock.calls.map((call) => call[5])).toEqual([live, live]);
  });

  it("reads sessions once before the first studio tick if no sessions tick has run yet", async () => {
    const live = [
      { pid: 1, sessionId: "s", cwd: "/x", startedAt: 1, status: null, name: "", alive: true },
    ];
    const sessions = vi.fn(() => live);
    const c = stubs({ sessions });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("studio");
    expect(sessions).toHaveBeenCalledTimes(1);
    expect(vi.mocked(c.studio).mock.calls[0]?.[5]).toEqual(live);
  });

  it("passes null sessions (no liveness check) when the registry cannot be read", async () => {
    const c = stubs({
      sessions: () => {
        throw new Error("EACCES");
      },
    });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("studio");
    expect(vi.mocked(c.studio).mock.calls[0]?.[5]).toBeNull();
    expect(row("sessions")).toMatchObject({ ok: false, error: "EACCES" });
  });

  it("reads the GitHub token once when it succeeds and reuses one gql client", async () => {
    vi.useFakeTimers();
    const c = stubs();
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    s.start();
    await vi.advanceTimersByTimeAsync(firstTick("github"));
    await s.stop(); // waits for the start-up ticks
    expect(await s.tick("github")).toBe("ran");
    expect(c.githubToken).toHaveBeenCalledTimes(1);
    expect(c.makeGql).toHaveBeenCalledTimes(1);
    expect(c.makeGql).toHaveBeenCalledWith("tok", expect.any(Object));
    expect(c.github).toHaveBeenCalledTimes(2);
    expect(vi.mocked(c.github).mock.calls[0]?.[0]).toBe(config.repos[0]);
    flushEmits();
    expect(topics).toEqual(expect.arrayContaining(["boards", "escalations", "agents"]));
  });

  it("the github tick reads notifications once, for the configured repos, with the REST client", async () => {
    vi.useFakeTimers();
    const rest = vi.fn(async () => ({ status: 200, headers: new Headers(), body: [] }));
    const c = stubs({ makeRest: vi.fn(() => rest) });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("github");
    expect(c.makeRest).toHaveBeenCalledWith("tok");
    expect(c.notifications).toHaveBeenCalledTimes(1);
    expect(c.notifications).toHaveBeenCalledWith(config.repos, store, rest, NOW);
    flushEmits();
    expect(topics).toContain("attention");
  });

  it("a GitHub poll emits limits so the GitHub budget row refreshes", async () => {
    vi.useFakeTimers();
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
    await s.tick("github");
    flushEmits();
    expect(topics).toContain("limits");
  });

  it("frees waiting:operator cards after a due board poll, and refreshes boards when it freed some", async () => {
    vi.useFakeTimers();
    const releaseWaiting = vi.fn(async () => 1);
    const c = stubs({ github: vi.fn(async () => ({ boards: false, escalations: false })) });
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      collectors: c,
      releaseWaiting,
    });
    await s.tick("github");
    expect(releaseWaiting).toHaveBeenCalledTimes(1);
    flushEmits();
    expect(topics).toContain("boards");
  });

  it("does not free waiting:operator cards on a preview or when GitHub cannot be reached", async () => {
    vi.useFakeTimers();
    const releaseWaiting = vi.fn(async () => 1);
    const preview = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      collectors: stubs(),
      releaseWaiting,
      boardWrites: false,
    });
    await preview.tick("github");
    const down = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      collectors: stubs({
        githubToken: vi.fn(async () => {
          throw new Error("gh: could not read a GitHub token");
        }),
      }),
      releaseWaiting,
    });
    await down.tick("github");
    expect(releaseWaiting).not.toHaveBeenCalled();
  });

  it("retries a failed githubToken on each GitHub tick until it succeeds", async () => {
    const githubToken = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("gh: could not read a GitHub token (run `gh auth login`)"))
      .mockRejectedValueOnce(new Error("gh: could not read a GitHub token (run `gh auth login`)"))
      .mockResolvedValue("tok");
    const c = stubs({ githubToken });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("github");
    expect(row("github:shop-app")).toMatchObject({ ok: false });
    await s.tick("github");
    expect(c.github).not.toHaveBeenCalled();
    await s.tick("github");
    await s.tick("github");
    expect(githubToken).toHaveBeenCalledTimes(3);
    expect(c.makeGql).toHaveBeenCalledTimes(1);
    expect(c.github).toHaveBeenCalledTimes(2);
  });

  it("a missing-scope poll drops the cached client so a refreshed token is read on the next tick", async () => {
    const githubToken = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("old")
      .mockResolvedValueOnce("new");
    const github = vi
      .fn<Collectors["github"]>()
      .mockRejectedValueOnce(
        new Error(`${MISSING_SCOPE_PREFIX}read:project scope: run gh auth refresh -s project`),
      )
      .mockImplementation(async (repo) => {
        store.setStatus(`github:${repo.id}`, true, null); // the real collector records its own success
        return { boards: false, escalations: false };
      });
    const c = stubs({ githubToken, github });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("github");
    expect(row("github:shop-app")).toMatchObject({ ok: false });
    await s.tick("github");
    expect(githubToken).toHaveBeenCalledTimes(2);
    expect(c.makeGql).toHaveBeenLastCalledWith("new", expect.any(Object));
    expect(row("github:shop-app")).toMatchObject({ ok: true });
  });

  it("a missing-scope poll reads gh again on the next tick, through the real token cache", async () => {
    const bin = mkdtempSync(join(tmpdir(), "mc-gh-"));
    const tokenFile = join(bin, "token");
    writeFileSync(tokenFile, "old");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncat "${tokenFile}"\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    forgetGithubToken();
    try {
      const github = vi
        .fn<Collectors["github"]>()
        .mockRejectedValueOnce(
          new Error(`${MISSING_SCOPE_PREFIX}read:project scope: run gh auth refresh -s project`),
        )
        .mockImplementation(async (repo) => {
          store.setStatus(`github:${repo.id}`, true, null);
          return { boards: false, escalations: false };
        });
      const c = stubs({ githubToken: readGithubToken, forgetGithubToken, github });
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      await s.tick("github");
      expect(c.makeGql).toHaveBeenLastCalledWith("old", expect.any(Object));
      writeFileSync(tokenFile, "new"); // the operator ran `gh auth refresh -s project`
      await s.tick("github");
      expect(c.makeGql).toHaveBeenLastCalledWith("new", expect.any(Object));
      expect(c.makeRest).toHaveBeenLastCalledWith("new");
    } finally {
      process.env.PATH = path;
      forgetGithubToken();
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("a failing githubToken is a GitHub collector error; the other jobs keep running", async () => {
    vi.useFakeTimers();
    const c = stubs({
      githubToken: vi.fn(async () => {
        throw new Error("gh: could not read a GitHub token (run `gh auth login`)");
      }),
    });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    s.start();
    await vi.advanceTimersByTimeAsync(START_UP_MS);
    await s.stop();
    await s.tick("github");
    await s.tick("ta");
    expect(row("github:shop-app")).toMatchObject({ ok: false });
    expect(row("github:shop-app")?.error).toContain("gh: could not read a GitHub token");
    expect(c.github).not.toHaveBeenCalled();
    expect(c.makeGql).not.toHaveBeenCalled();
    expect(c.ta).toHaveBeenCalledTimes(2);
    expect(c.claude).toHaveBeenCalledTimes(1);
  });

  it("does not read a GitHub token when no repos are configured", async () => {
    config.repos = [];
    config.loops = [];
    const c = stubs();
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    s.start();
    await s.stop();
    expect(c.githubToken).not.toHaveBeenCalled();
  });

  it("stores usage samples per account with status, skipping an already-stored sample", async () => {
    const samples = [sample({}), sample({ window: "7d", pct: 40, resetAt: NOW + 86400e3 })];
    const c = stubs({
      claude: vi.fn(async () => samples),
      codex: vi.fn(async (_acct, onError) => {
        onError("app-server", new Error("codex app-server timed out"));
        onError("rollout", new Error("no rollout"));
        return [];
      }),
    });
    vi.useFakeTimers();
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("usage");
    await s.tick("usage");
    flushEmits();
    expect(store.usage("claude-main", "5h", 0)).toEqual([samples[0]]);
    expect(store.usage("claude-main", "7d", 0)).toEqual([samples[1]]);
    expect(row("usage:claude-main")).toMatchObject({ ok: true, error: null });
    expect(row("usage:codex-main")).toMatchObject({ ok: false });
    expect(row("usage:codex-main")?.error).toContain("app-server: codex app-server timed out");
    expect(topics).toContain("limits");
  });

  it("notes an earlier source failure when a later source succeeds", async () => {
    const c = stubs({
      claude: vi.fn(async (_acct, onError) => {
        onError("oauth-usage", new Error("usage endpoint returned HTTP 429"));
        return [sample({}), sample({ window: "7d", pct: 40, resetAt: NOW + 86400e3 })];
      }),
    });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("usage");
    expect(row("usage:claude-main")).toMatchObject({
      ok: true,
      error: "oauth-usage: usage endpoint returned HTTP 429",
    });
  });

  it("joins source failures with a missing-window note", async () => {
    const c = stubs({
      claude: vi.fn(async (_acct, onError) => {
        onError("oauth-usage", new Error("boom"));
        return [sample({})];
      }),
    });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("usage");
    expect(row("usage:claude-main")).toMatchObject({
      ok: true,
      error: "oauth-usage: boom; no usable 7d reading",
    });
  });

  it("notes a missing window without failing the account", async () => {
    const c = stubs({ claude: vi.fn(async () => [sample({})]) });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    await s.tick("usage");
    expect(row("usage:claude-main")).toMatchObject({ ok: true, error: "no usable 7d reading" });
  });

  it("starts the sessions read at once and each other job a little later, in turn, then on its own interval, until stop()", async () => {
    vi.useFakeTimers();
    const c = stubs();
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.sessions).toHaveBeenCalledTimes(1);
    // nothing expensive shares time zero with the sessions read
    for (const job of [c.ta, c.studio, c.github, c.claude, c.machine])
      expect(job).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(firstTick("ta"));
    expect(c.ta).toHaveBeenCalledTimes(1);
    expect(c.github).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(firstTick("github") - firstTick("ta"));
    expect(c.github).toHaveBeenCalledTimes(1);
    expect(c.claude).not.toHaveBeenCalled();
    expect(c.machine).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(firstTick("usage") - firstTick("github"));
    expect(c.claude).toHaveBeenCalledTimes(1);
    expect(c.machine).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(firstTick("machine") - firstTick("usage"));
    expect(c.machine).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(firstTick("studio") + 15_000 - firstTick("machine"));
    expect(c.ta).toHaveBeenCalledTimes(2);
    expect(c.studio).toHaveBeenCalledTimes(2);
    expect(c.sessions).toHaveBeenCalledTimes(2);
    expect(c.github).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(46_000);
    expect(c.github).toHaveBeenCalledTimes(2);
    expect(c.claude).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(c.claude).toHaveBeenCalledTimes(2);
    await s.stop();
    const calls = vi.mocked(c.ta).mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.ta).toHaveBeenCalledTimes(calls);
  });
  it("maintenance prunes run digests older than 30 days, hourly", async () => {
    expect(JOBS).toContain("maintenance");
    expect(MAINTENANCE_INTERVAL_MS).toBe(60 * 60_000);
    expect(DIGEST_RETENTION_MS).toBe(30 * 24 * 60 * 60_000);
    const prune = vi.spyOn(store, "pruneDigests");
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
    expect(await s.tick("maintenance")).toBe("ran");
    expect(prune).toHaveBeenCalledWith(NOW - 30 * 24 * 60 * 60_000);

    // An hour of fake time runs the 15 s loop ticks 240 times each; with the real crew read and
    // ack sweep behind them that took seconds, and under CI load past the test's timeout.
    vi.spyOn(hud, "crew").mockReturnValue({ rows: [], firstRunToday: null });
    vi.spyOn(hud, "attentionItems").mockReturnValue([]);
    vi.useFakeTimers();
    prune.mockClear();
    const t = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
    t.start();
    const first = STAGGERED_FIRST_DELAY_MS.maintenance as number;
    await vi.advanceTimersByTimeAsync(first - 1);
    expect(prune).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(prune).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MAINTENANCE_INTERVAL_MS - 1);
    expect(prune).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(prune).toHaveBeenCalledTimes(2);
    await t.stop();
  });

  it("sessionSpend runs every 30 s", async () => {
    expect(JOBS).toContain("sessionSpend");
    expect(SESSION_SPEND_INTERVAL_MS).toBeLessThanOrEqual(60_000);
    vi.spyOn(hud, "crew").mockReturnValue({ rows: [], firstRunToday: null });
    vi.spyOn(hud, "attentionItems").mockReturnValue([]);
    vi.useFakeTimers();
    const read = vi.fn((_now: number) => ({ files: 1, added: 2 }));
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      collectors: stubs({ sessionSpend: read }),
    });
    s.start();
    const first = STAGGERED_FIRST_DELAY_MS.sessionSpend as number;
    await vi.advanceTimersByTimeAsync(first - 1);
    expect(read).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(NOW);
    await vi.advanceTimersByTimeAsync(SESSION_SPEND_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(2);
    expect(row("sessionSpend")?.ok).toBe(true);
    await s.stop();
  });

  it("a failed sessionSpend pass is reported as its status", async () => {
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      collectors: stubs({
        sessionSpend: () => {
          throw new Error("disk gone");
        },
      }),
    });
    expect(await s.tick("sessionSpend")).toBe("ran");
    expect(row("sessionSpend")).toMatchObject({ ok: false, error: "disk gone" });
  });

  it("maintenance prunes recorded state changes older than 30 days", async () => {
    const prune = vi.spyOn(store, "pruneAgentEvents");
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
    await s.tick("maintenance");
    expect(prune).toHaveBeenCalledWith(NOW - 30 * 24 * 60 * 60_000);
  });

  describe("state changes", () => {
    let states: Record<string, HudState>;
    let at: number;
    const fake = (id: string): CrewRow =>
      ({
        id,
        repoId: "shop-app",
        hudState: states[id],
        stop: null,
        sourceError: null,
        run: null,
        lastOutputAt: null,
      }) as unknown as CrewRow;
    beforeEach(() => {
      states = { "shop-app-ta": "running", "studio-builder": "idle" };
      at = NOW;
      vi.spyOn(hud, "crew").mockImplementation(() => ({
        rows: Object.keys(states).map(fake),
        firstRunToday: null,
      }));
    });
    const sched = () => createScheduler({ config, store, bus, now: () => at, collectors: stubs() });

    it("records running → stalled → running, and nothing for idle → running", async () => {
      const s = sched();
      await s.tick("ta");
      states["shop-app-ta"] = "stalled";
      at = NOW + 15_000;
      await s.tick("ta");
      states["shop-app-ta"] = "running";
      states["studio-builder"] = "running";
      at = NOW + 30_000;
      await s.tick("studio");
      expect(store.agentEvents(0).map((e) => [e.agentId, e.at, e.text])).toEqual([
        ["shop-app-ta", NOW + 15_000, "Running → Stalled: no output for 10 min"],
        ["shop-app-ta", NOW + 30_000, "Stalled → Running"],
      ]);
    });

    it("builds the crew rows and the attention items with the test lock's state", async () => {
      const lock = {
        holder: { runId: "r", seatId: "guido-1", command: "pnpm -s test", since: 1 },
        waiting: [],
      };
      const items = vi.spyOn(hud, "attentionItems");
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => at,
        collectors: stubs(),
        lockState: () => lock,
      });
      await s.tick("ta");
      expect(hud.crew).toHaveBeenCalledWith(config, store, NOW, lock);
      expect(items.mock.calls[0]?.[3]).toBe(lock);
    });

    describe("crew seats", () => {
      const seat = (id: string): CrewRow =>
        ({ ...fake(id), kind: "crew", loopKind: "crew" }) as unknown as CrewRow;
      const loop = (id: string): CrewRow =>
        ({ ...fake(id), kind: "loop", loopKind: "ta-loop" }) as unknown as CrewRow;
      beforeEach(() => {
        states = { "seat-guido": "idle", "shop-app-ta": "idle" };
        vi.spyOn(hud, "crew").mockImplementation(() => ({
          rows: [seat("seat-guido"), loop("shop-app-ta")],
          firstRunToday: null,
        }));
      });

      it("records a seat's idle → running → idle, and a loop's none", async () => {
        const s = sched();
        await s.tick("ta");
        states["seat-guido"] = "running";
        states["shop-app-ta"] = "running";
        at = NOW + 15_000;
        await s.tick("ta");
        states["seat-guido"] = "idle";
        states["shop-app-ta"] = "idle";
        at = NOW + 30_000;
        await s.tick("ta");
        expect(store.agentEvents(0).map((e) => [e.agentId, e.at, e.text])).toEqual([
          ["seat-guido", NOW + 15_000, "Idle → Running"],
          ["seat-guido", NOW + 30_000, "Running → Idle (turn ended)"],
        ]);
      });

      describe("between loop ticks", () => {
        // Only reads against this test's own store: a scheduler an earlier, timed-out test left
        // ticking calls the same spy with its own store.
        const crewCalls = () => vi.mocked(hud.crew).mock.calls.filter((c) => c[1] === store).length;
        /** Starts the scheduler and lets the start-up ticks' emits and their re-reads settle. */
        const started = async () => {
          vi.useFakeTimers();
          const s = sched();
          s.start();
          await vi.advanceTimersByTimeAsync(START_UP_MS);
          topics.length = 0;
          return s;
        };

        it("records a seat change on the agents event, one read for a burst of events", async () => {
          const s = await started();
          const before = crewCalls();
          states["seat-guido"] = "running";
          at = NOW + 1;
          bus.emit("agents");
          bus.emit("agents");
          expect(store.agentEvents(0)).toEqual([]);
          await vi.advanceTimersByTimeAsync(1000);
          expect(crewCalls()).toBe(before + 1);
          expect(store.agentEvents(0).map((e) => e.text)).toEqual(["Idle → Running"]);
          await s.stop();
        });

        it("announces a recorded event with one more agents emit, which finds no change and stops", async () => {
          const s = await started();
          states["seat-guido"] = "running";
          at = NOW + 1;
          bus.emit("agents");
          topics.length = 0;
          await vi.advanceTimersByTimeAsync(1000);
          expect(store.agentEvents(0)).toHaveLength(1);
          expect(topics).not.toContain("agents");
          await vi.advanceTimersByTimeAsync(EMIT_COALESCE_MS);
          expect(topics).toContain("agents");
          expect(topics).toContain("attention");
          const settled = crewCalls();
          await vi.advanceTimersByTimeAsync(1000);
          expect(crewCalls()).toBe(settled + 1);
          topics.length = 0;
          await vi.advanceTimersByTimeAsync(400);
          expect(crewCalls()).toBe(settled + 1);
          expect(topics).not.toContain("agents");
          expect(store.agentEvents(0)).toHaveLength(1);
          await s.stop();
        });

        it("records nothing and reads nothing after stop()", async () => {
          const s = await started();
          states["seat-guido"] = "running";
          at = NOW + 1;
          bus.emit("agents");
          await vi.advanceTimersByTimeAsync(1000);
          expect(store.agentEvents(0)).toHaveLength(1);
          await s.stop();
          const after = crewCalls();
          states["seat-guido"] = "idle";
          at = NOW + 5000;
          bus.emit("agents");
          await vi.advanceTimersByTimeAsync(3000);
          expect(crewCalls()).toBe(after);
          expect(store.agentEvents(0)).toHaveLength(1);
        });

        it("stop() with the read still pending cancels it", async () => {
          const s = await started();
          const before = crewCalls();
          states["seat-guido"] = "running";
          at = NOW + 1;
          bus.emit("agents");
          await s.stop();
          await vi.advanceTimersByTimeAsync(3000);
          expect(crewCalls()).toBe(before);
          expect(store.agentEvents(0)).toEqual([]);
        });

        it("builds no crew view across loop ticks and agents events while no browser is connected", async () => {
          vi.useFakeTimers();
          const timelines = vi.spyOn(views, "runEventsIndex");
          const s = createScheduler({
            config,
            store,
            bus,
            now: () => at,
            collectors: stubs(),
            hasViewClients: () => false,
          });
          s.start();
          await vi.advanceTimersByTimeAsync(3000);
          const before = crewCalls();
          for (let i = 0; i < 4; i++) {
            states["seat-guido"] = i % 2 === 0 ? "running" : "idle";
            at = NOW + 15_000 * (i + 1);
            await s.tick("ta");
            await s.tick("studio");
            bus.emit("agents");
            await vi.advanceTimersByTimeAsync(1500);
          }
          expect(crewCalls()).toBe(before);
          expect(timelines).not.toHaveBeenCalled();
          expect(store.agentEvents(0)).toEqual([]);
          await s.stop();
        });

        // A loop's state turns with its run's output, which the state inputs do not read; a crew
        // seat's turns with its session row, which they do (see the next test).
        it("records state changes from the summary crew while no browser is connected and a loop's run is open", async () => {
          store.upsertRun({
            id: "open",
            agentId: "shop-app-ta",
            repoId: "shop-app",
            seq: 1,
            startedAt: NOW,
            endedAt: null,
            status: "running",
            sessionId: null,
            model: null,
            branch: null,
            ticket: "shop-app#1",
            costUsd: null,
            tokens: null,
            transcriptPath: "/x/y.log",
            prs: [],
            summary: null,
            reviewId: null,
          });
          const s = createScheduler({
            config,
            store,
            bus,
            now: () => at,
            collectors: stubs(),
            hasViewClients: () => false,
          });
          await s.tick("ta");
          const before = vi.mocked(hud.crew).mock.calls.length;
          states["seat-guido"] = "running";
          at = NOW + 15_000;
          await s.tick("ta");
          states["seat-guido"] = "idle";
          at = NOW + 30_000;
          await s.tick("ta");
          expect(store.agentEvents(0).length).toBeGreaterThan(0);
          const calls = vi.mocked(hud.crew).mock.calls.slice(before);
          expect(calls.length).toBeGreaterThan(0);
          expect(calls.every((call) => call[5] === true)).toBe(true);
        });

        it("counts a loop's run left open for over a day as dead: its ticks go quiet", async () => {
          store.upsertRun({
            id: "dead",
            agentId: "shop-app-ta",
            repoId: "shop-app",
            seq: 1,
            startedAt: NOW - 30 * 86_400_000,
            endedAt: null,
            status: "running",
            sessionId: null,
            model: null,
            branch: null,
            ticket: null,
            costUsd: null,
            tokens: null,
            transcriptPath: "/x/dead.log",
            prs: [],
            summary: null,
            reviewId: null,
          });
          const s = createScheduler({
            config,
            store,
            bus,
            now: () => at,
            collectors: stubs(),
            hasViewClients: () => false,
          });
          await s.tick("ta");
          await s.tick("ta");
          const before = vi.mocked(hud.crew).mock.calls.length;
          at = NOW + 15_000;
          await s.tick("ta");
          expect(vi.mocked(hud.crew).mock.calls.length).toBe(before);
          expect(store.run("dead")?.endedAt).toBeNull();
        });

        it("reads no crew on quiet ticks while a crew seat's run is open and the seat is unchanged", async () => {
          store.upsertRun({
            id: "open-seat",
            agentId: "seat-guido",
            repoId: "shop-app",
            seq: 1,
            startedAt: NOW,
            endedAt: null,
            status: "running",
            sessionId: null,
            model: null,
            branch: null,
            ticket: "shop-app#1",
            costUsd: null,
            tokens: null,
            transcriptPath: "/x/y.log",
            prs: [],
            summary: null,
            reviewId: null,
          });
          const s = createScheduler({
            config,
            store,
            bus,
            now: () => at,
            collectors: stubs(),
            hasViewClients: () => false,
          });
          await s.tick("ta");
          await s.tick("ta");
          const before = vi.mocked(hud.crew).mock.calls.length;
          at = NOW + 15_000;
          await s.tick("ta");
          at = NOW + 30_000;
          await s.tick("ta");
          expect(vi.mocked(hud.crew).mock.calls.length).toBe(before);
        });

        it("records a loop's error while no browser is connected and no run is open", async () => {
          const s = createScheduler({
            config,
            store,
            bus,
            now: () => at,
            collectors: stubs(),
            hasViewClients: () => false,
          });
          await s.tick("ta");
          await s.tick("ta");
          expect(store.agentEvents(0)).toEqual([]);
          const quietCalls = vi.mocked(hud.crew).mock.calls.length;
          await s.tick("ta");
          expect(vi.mocked(hud.crew).mock.calls.length).toBe(quietCalls);
          store.setStatus(collectorName("ta-loop", "shop-app-ta"), false, "boom");
          states["shop-app-ta"] = "error";
          at = NOW + 15_000;
          await s.tick("ta");
          expect(store.agentEvents(0).filter((e) => e.to === "error")).toHaveLength(1);
        });

        describe("a blocked loop or a removed agent's old event, with no browser", () => {
          const quietCalls = async (seed?: () => void) => {
            seed?.();
            const s = createScheduler({
              config,
              store,
              bus,
              now: () => at,
              collectors: stubs(),
              hasViewClients: () => false,
            });
            states["shop-app-ta"] = "blocked";
            await s.tick("ta");
            await s.tick("ta");
            const quiet = crewCalls();
            for (let i = 1; i <= 4; i++) {
              at = NOW + 15_000 * i;
              await s.tick(i % 2 ? "ta" : "studio");
            }
            expect(crewCalls()).toBe(quiet);
          };

          it("builds no crew view on later ticks for a blocked loop", async () => {
            await quietCalls();
          });

          it("builds no crew view on later ticks for an agent no longer in config", async () => {
            // its last state is a timed one, which would force a read for a configured seat
            await quietCalls(() =>
              store.addAgentEvent({
                agentId: "gone-loop",
                at: 1,
                from: "idle",
                to: "running",
                text: "x",
              }),
            );
          });
        });

        it("records a loop's ended run turning blocked while no browser is connected", async () => {
          const s = createScheduler({
            config,
            store,
            bus,
            now: () => at,
            collectors: stubs(),
            hasViewClients: () => false,
          });
          await s.tick("ta");
          await s.tick("ta");
          store.upsertRun({
            id: "short",
            agentId: "shop-app-ta",
            repoId: "shop-app",
            seq: 9,
            startedAt: NOW + 1000,
            endedAt: NOW + 5000,
            status: "blocked",
            sessionId: null,
            model: null,
            branch: null,
            ticket: null,
            costUsd: null,
            tokens: null,
            transcriptPath: "/x/z.log",
            prs: [],
            summary: null,
            reviewId: null,
          });
          states["shop-app-ta"] = "blocked";
          at = NOW + 15_000;
          await s.tick("ta");
          expect(store.agentEvents(0).filter((e) => e.to === "blocked")).toHaveLength(1);
        });

        it("ignores topics other than agents", async () => {
          const s = await started();
          const before = crewCalls();
          states["seat-guido"] = "running";
          at = NOW + 1;
          bus.emit("health");
          bus.emit("attention");
          await vi.advanceTimersByTimeAsync(1000);
          expect(crewCalls()).toBe(before);
          expect(store.agentEvents(0)).toEqual([]);
          await s.stop();
        });

        it("records a failing crew read as scheduler:crew, and the next event still works", async () => {
          const s = await started();
          vi.mocked(hud.crew).mockImplementationOnce(() => {
            throw new Error("database is locked");
          });
          states["seat-guido"] = "running";
          at = NOW + 1;
          bus.emit("agents");
          await vi.advanceTimersByTimeAsync(1000);
          expect(row("scheduler:crew")).toMatchObject({ ok: false, error: "database is locked" });
          expect(store.agentEvents(0)).toEqual([]);
          bus.emit("agents");
          await vi.advanceTimersByTimeAsync(1000);
          expect(store.agentEvents(0).map((e) => e.text)).toEqual(["Idle → Running"]);
          expect(row("scheduler:crew")).toMatchObject({ ok: true, error: null });
          await s.stop();
        });
      });
    });

    it("builds the crew once per tick", async () => {
      const s = sched();
      await s.tick("ta");
      expect(hud.crew).toHaveBeenCalledTimes(1);
    });

    it("a restart seeds from the table and does not record the same change twice", async () => {
      const first = sched();
      await first.tick("ta");
      states["shop-app-ta"] = "stalled";
      at = NOW + 15_000;
      await first.tick("ta");
      const second = sched();
      at = NOW + 30_000;
      await second.tick("ta");
      expect(store.agentEvents(0)).toHaveLength(1);
      states["shop-app-ta"] = "running";
      at = NOW + 45_000;
      await second.tick("ta");
      expect(store.agentEvents(0).map((e) => e.text)).toEqual([
        "Running → Stalled: no output for 10 min",
        "Stalled → Running",
      ]);
    });
  });

  it("records a failing maintenance run without throwing", async () => {
    vi.spyOn(store, "pruneDigests").mockImplementation(() => {
      throw new Error("database is locked");
    });
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
    await expect(s.tick("maintenance")).resolves.toBe("ran");
    expect(row("scheduler:maintenance")).toMatchObject({ ok: false, error: "database is locked" });
  });

  it("finishes a job when its heartbeat write fails, so its next tick can run", async () => {
    const original = store.setSetting.bind(store);
    vi.spyOn(store, "setSetting").mockImplementation((key, value) => {
      if (key === FLIGHT_LOOPS_SETTING) throw new Error("heartbeat database is locked");
      original(key, value);
    });
    const ta = vi.fn(async () => {});
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs({ ta }) });

    await expect(s.tick("ta")).resolves.toBe("ran");
    await expect(s.tick("ta")).resolves.toBe("ran");

    expect(ta).toHaveBeenCalledTimes(2);
  });

  it("emits attention whenever it emits agents or escalations, and not otherwise", async () => {
    vi.useFakeTimers();
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
    let seq = 0;
    for (const job of ["ta", "studio", "github"] as const) {
      topics.length = 0;
      store.upsertRun(taRun(++seq)); // each job finds the crew changed
      await s.tick(job);
      flushEmits();
      expect(topics, job).toContain("agents");
      expect(topics, job).toContain("attention");
    }
    expect(topics).toContain("escalations");
    topics.length = 0;
    await s.tick("usage");
    flushEmits();
    expect(topics).not.toContain("attention");
  });

  // #26 A1: the ta and studio ticks fire together every 15 s; the Board refetched twice for them.
  describe("emit coalescing", () => {
    it("the ta and studio ticks back to back send agents and attention once, after the window", async () => {
      vi.useFakeTimers();
      expect(EMIT_COALESCE_MS).toBe(1000);
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
      await s.tick("ta");
      await s.tick("studio");
      expect(topics).toEqual([]);
      vi.advanceTimersByTime(EMIT_COALESCE_MS - 1);
      expect(topics).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(topics.filter((t) => t === "agents")).toHaveLength(1);
      expect(topics.filter((t) => t === "attention")).toHaveLength(1);
      expect(topics.filter((t) => t === "health")).toHaveLength(1);
      // the next window starts afresh; this tick changes a run, so agents goes out again
      const ta = vi.fn<Collectors["ta"]>(async () => {
        store.upsertRun(taRun(2));
      });
      const s2 = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ ta }),
      });
      await s2.tick("ta");
      flushEmits();
      expect(topics.filter((t) => t === "agents")).toHaveLength(2);
    });

    it("an unchanged ta tick emits nothing; a changed one emits agents and attention once", async () => {
      vi.useFakeTimers();
      const ta = vi.fn<Collectors["ta"]>(async () => undefined);
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs({ ta }) });
      await s.tick("ta");
      flushEmits();
      topics.length = 0;
      await s.tick("ta");
      flushEmits();
      expect(topics).toEqual([]);
      ta.mockImplementation(async () => {
        store.upsertRun(taRun(1));
      });
      await s.tick("ta");
      flushEmits();
      expect(topics.filter((t) => t === "agents")).toHaveLength(1);
      expect(topics.filter((t) => t === "attention")).toHaveLength(1);
    });

    it("a Needs-you item that turns due with no crew row changing still sends attention", async () => {
      vi.useFakeTimers();
      const T = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + 3_600_000;
      let at = T;
      const s = createScheduler({ config, store, bus, now: () => at, collectors: stubs() });
      store.addComms({
        at: T - 14 * 60_000,
        from: "alpha",
        to: "beta",
        label: "question",
        text: "which way?",
        ticket: null,
        mentions: [],
      });
      await s.tick("ta");
      flushEmits();
      topics.length = 0;
      at = T + 2 * 60_000;
      await s.tick("ta");
      flushEmits();
      expect(topics).toContain("attention");
      expect(topics.filter((t) => t === "attention")).toHaveLength(1);
      expect(topics).not.toContain("agents");
    });

    it("an unchanged GitHub poll emits limits but not agents or health", async () => {
      vi.useFakeTimers();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
      await s.tick("github");
      flushEmits();
      topics.length = 0;
      await s.tick("github");
      flushEmits();
      expect(topics).toContain("limits");
      expect(topics).not.toContain("agents");
      expect(topics).not.toContain("health");
    });

    it("a GitHub poll that changed no row emits no boards or escalations; one that did, does", async () => {
      vi.useFakeTimers();
      const github = vi
        .fn<Collectors["github"]>()
        .mockResolvedValueOnce({ boards: false, escalations: false })
        .mockResolvedValueOnce({ boards: true, escalations: false })
        .mockResolvedValueOnce({ boards: false, escalations: true });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ github }),
      });
      await s.tick("github");
      flushEmits();
      expect(topics).not.toContain("boards");
      expect(topics).not.toContain("escalations");
      expect(topics).toEqual(expect.arrayContaining(["agents", "health"]));
      topics.length = 0;
      await s.tick("github");
      flushEmits();
      expect(topics).toContain("boards");
      expect(topics).not.toContain("escalations");
      topics.length = 0;
      await s.tick("github");
      flushEmits();
      expect(topics).not.toContain("boards");
      expect(topics).toEqual(expect.arrayContaining(["escalations", "attention"]));
    });

    it("a PR sweep that changed no row emits no boards", async () => {
      vi.useFakeTimers();
      const prSweep = vi
        .fn<Collectors["prSweep"]>()
        .mockResolvedValue({ boards: false, escalations: false });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ prSweep }),
      });
      await s.tick("prs");
      flushEmits();
      expect(topics).not.toContain("boards");
    });

    it("stop() sends what is queued and leaves no timer behind", async () => {
      vi.useFakeTimers();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
      await s.tick("ta");
      expect(topics).toEqual([]);
      await s.stop();
      expect(topics).toEqual(expect.arrayContaining(["agents", "health", "attention"]));
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // Review Focus 5
  it("after loop ticks and GitHub polls, drops acks whose key has been absent over 7 days", async () => {
    store.replaceEscalations("shop-app", [
      {
        id: "shop-app#9",
        repoId: "shop-app",
        issueNumber: 9,
        title: "[operator-decision] pick",
        kind: "operator-decision",
        source: "title",
        openedAt: NOW - 3600e3,
        url: "https://github.com/o/shop-app/issues/9",
        question: null,
      },
    ]);
    store.ack(["esc:shop-app#9", "esc:gone"], NOW - 30 * 86_400_000);
    let t = NOW;
    const s = createScheduler({ config, store, bus, now: () => t, collectors: stubs() });
    await s.tick("ta");
    t = NOW + ACK_ABSENT_MS;
    await s.tick("studio");
    expect([...store.acks().keys()].sort()).toEqual(["esc:gone", "esc:shop-app#9"]);
    t = NOW + ACK_ABSENT_MS + 1;
    await s.tick("github");
    expect([...store.acks().keys()]).toEqual(["esc:shop-app#9"]);
  });

  it("the studio tick alone drops an ack absent over 7 days", async () => {
    store.ack(["esc:gone"], NOW);
    let t = NOW;
    const s = createScheduler({ config, store, bus, now: () => t, collectors: stubs() });
    await s.tick("studio");
    t = NOW + ACK_ABSENT_MS + 1;
    await s.tick("studio");
    expect(store.acks().has("esc:gone")).toBe(false);
  });

  it("does not sweep acks from the usage or machine jobs", async () => {
    store.ack(["esc:gone"], NOW);
    const sweep = vi.spyOn(store, "sweepAcks");
    const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
    await s.tick("usage");
    await s.tick("machine");
    await s.tick("maintenance");
    expect(sweep).not.toHaveBeenCalled();
    await s.tick("ta");
    expect(sweep).toHaveBeenCalledWith(new Set(), NOW);
  });

  describe("machine job", () => {
    it("passes the current test-lock command to the collector, or null when free", async () => {
      let lock: TestLockState = {
        holder: { runId: "r", seatId: "guido-1", command: "pnpm -s test", since: 0 },
        waiting: [],
      };
      const c = stubs();
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: c,
        lockState: () => lock,
      });
      await s.tick("machine");
      expect(c.machine).toHaveBeenLastCalledWith(null, null, NOW, "pnpm -s test", true);

      lock = hud.NO_LOCK;
      const prev = s.machine();
      await s.tick("machine");
      expect(c.machine).toHaveBeenLastCalledWith([], prev, NOW, null, true);
    });

    it("runs every 10 s, keeps the latest sample in memory and emits machine", async () => {
      vi.useFakeTimers();
      expect(JOBS).toContain("machine");
      expect(MACHINE_INTERVAL_MS).toBe(10_000);
      let t = NOW;
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => t, collectors: c });
      expect(s.machine()).toBeNull();
      await s.tick("machine");
      expect(s.machine()).toMatchObject({ at: NOW, cpuPct: null });
      flushEmits();
      expect(topics).toContain("machine");
      t += MACHINE_INTERVAL_MS;
      await s.tick("machine");
      expect(s.machine()).toMatchObject({ at: NOW + MACHINE_INTERVAL_MS, cpuPct: 5 });
      // The previous sample is handed back to the collector.
      expect(vi.mocked(c.machine).mock.calls[1]?.[1]).toMatchObject({ at: NOW });

      const calls = vi.mocked(c.machine).mock.calls.length;
      const u = createScheduler({ config, store, bus, now: () => t, collectors: c });
      u.start();
      await vi.advanceTimersByTimeAsync(firstTick("machine") - 1);
      expect(c.machine).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(c.machine).toHaveBeenCalledTimes(calls + 1);
      await vi.advanceTimersByTimeAsync(MACHINE_INTERVAL_MS - 1);
      expect(c.machine).toHaveBeenCalledTimes(calls + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(c.machine).toHaveBeenCalledTimes(calls + 2);
      await u.stop();
    });

    it("does not sample an idle hub without a browser or machine guard", async () => {
      const c = stubs();
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: c,
        hasViewClients: () => false,
      });
      await s.tick("machine");
      expect(c.machine).not.toHaveBeenCalled();
    });

    it("samples the default capacity guard without a browser", async () => {
      config.crew = {
        worktrees: join(dir, "worktrees"),
        maxSeats: 1,
        sessions: [{ id: "crew", repoId: "shop-app", checkout: join(dir, "checkout"), seats: [] }],
      } as NonNullable<CcConfig["crew"]>;
      const c = stubs();
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: c,
        hasViewClients: () => false,
      });

      await s.tick("machine");

      expect(c.machine).toHaveBeenCalledOnce();
      // os values only: nothing waits at the guard, so no vm_stat, sysctl, memory_pressure or ps
      expect(vi.mocked(c.machine).mock.calls[0]?.[4]).toBe(false);
    });

    it("spawns the machine commands for a browser, a start at the guard, or a held guard", async () => {
      config.crew = {
        worktrees: join(dir, "worktrees"),
        maxSeats: 1,
        sessions: [{ id: "crew", repoId: "shop-app", checkout: join(dir, "checkout"), seats: [] }],
      } as NonNullable<CcConfig["crew"]>;
      const spawnFor = async (over: Partial<Parameters<typeof createScheduler>[0]>) => {
        const c = stubs();
        const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c, ...over });
        await s.tick("machine");
        return vi.mocked(c.machine).mock.calls[0]?.[4];
      };
      expect(await spawnFor({ hasViewClients: () => true, startPending: () => false })).toBe(true);
      expect(await spawnFor({ hasViewClients: () => false, startPending: () => true })).toBe(true);
      expect(await spawnFor({ hasViewClients: () => false, startPending: () => false })).toBe(
        false,
      );
      // the default pending check reads the store: a queued ticket is a start at the guard
      expect(await spawnFor({ hasViewClients: () => false })).toBe(false);
      // a Ready card on a repo with a crew session is a start about to reach the guard
      const card = {
        repoId: "shop-app",
        issueNumber: 7,
        title: "t",
        status: "Ready",
        state: "planned",
        labels: [],
        priority: null,
        updatedAt: NOW,
        url: "u",
        stage: null,
        owner: null,
        parent: null,
        subIssues: null,
        blockedBy: [],
        milestone: null,
        size: null,
        closed: false,
        prioritySource: null,
        createdAt: 1,
        itemId: null,
        projectId: null,
      } as Parameters<typeof store.replaceBoard>[1][number];
      store.replaceBoard("shop-app", [card]);
      expect(await spawnFor({ hasViewClients: () => false })).toBe(true);
      store.replaceBoard("shop-app", []);
      store.replaceQueue("seat-a", [{ repoId: "shop-app", issue: 1 }]);
      expect(await spawnFor({ hasViewClients: () => false })).toBe(true);
    });

    it("stores the first spawned reading at once when spawning resumes inside a stored minute", async () => {
      config.crew = {
        worktrees: join(dir, "worktrees"),
        maxSeats: 1,
        sessions: [{ id: "crew", repoId: "shop-app", checkout: join(dir, "checkout"), seats: [] }],
      } as NonNullable<CcConfig["crew"]>;
      const minute = Math.floor(NOW / 60_000) * 60_000;
      let t = minute + 1000;
      let pending = false;
      const c = stubs({
        machine: vi.fn(async (_p, _prev, at, _cmd, spawn) => ({
          sample: machineSample({ at, swapUsedBytes: spawn ? 777 : null }),
          cpus: [],
          errors: [],
        })),
      });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => t,
        collectors: c,
        hasViewClients: () => false,
        startPending: () => pending,
      });
      await s.tick("machine");
      expect(store.machineSamples(0).map((m) => m.swapUsedBytes)).toEqual([null]);
      pending = true;
      t += 10_000;
      await s.tick("machine");
      expect(store.machineSamples(0).map((m) => m.swapUsedBytes)).toEqual([null, 777]);
    });

    it("writes the first sample of each minute to the store, not every tick", async () => {
      const minute = Math.floor(NOW / 60_000) * 60_000;
      let t = minute + 1000;
      const add = vi.spyOn(store, "addMachineSample");
      const s = createScheduler({ config, store, bus, now: () => t, collectors: stubs() });
      for (let i = 0; i < 29; i++) {
        await s.tick("machine");
        t += 2000;
      }
      // 29 ticks from +1 s to +57 s: all in one minute.
      expect(add).toHaveBeenCalledTimes(1);
      await s.tick("machine"); // +59 s
      t += 2000;
      await s.tick("machine"); // +61 s: next minute
      expect(add).toHaveBeenCalledTimes(2);
      expect(store.machineSamples(0).map((m) => m.at)).toEqual([minute + 1000, minute + 61_000]);
    });

    it("names what the hub holds on disk when the disk is what is tight", async () => {
      const minute = Math.floor(NOW / 60_000) * 60_000;
      const gb = 1024 ** 3;
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => minute + 1000,
        hubDiskUse: () => ({
          worktrees: 12.1 * gb,
          pictures: 0.8 * gb,
          evidence: 1.2 * gb,
          scratch: 4 * gb,
          database: 0.4 * gb,
          total: 18.5 * gb,
        }),
        collectors: stubs({
          machine: vi.fn(async (_p, _prev, at) => ({
            sample: machineSample({
              at,
              diskFreeBytes: 10 * gb,
              diskTotalBytes: 100 * gb,
              memTotalBytes: 24 * gb,
              swapUsedBytes: gb,
              swapTotalBytes: 20 * gb,
              memoryPressureFreePct: 20,
              load1: 1,
            }),
            cpus: [],
            errors: [],
          })),
        }),
      });
      await s.tick("machine");
      expect(store.notes().find((n) => n.key === "machine-capacity")?.text).toContain(
        "The hub holds: worktrees 12.1 GB, scratch 4.0 GB, evidence 1.2 GB, pictures 0.8 GB, database 0.4 GB.",
      );
    });

    it("raises one machine-capacity item and closes it after five minutes of headroom", async () => {
      const minute = Math.floor(NOW / 60_000) * 60_000;
      let t = minute + 1000;
      let tight = true;
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => t,
        collectors: stubs({
          machine: vi.fn(async (_p, _prev, at) => ({
            sample: machineSample({
              at,
              diskFreeBytes: tight ? 14 * 1024 ** 3 : 20 * 1024 ** 3,
              diskTotalBytes: 100 * 1024 ** 3,
              memTotalBytes: 24 * 1024 ** 3,
              swapUsedBytes: (tight ? 18 : 1) * 1024 ** 3,
              swapTotalBytes: 20 * 1024 ** 3,
              memoryPressureFreePct: tight ? 8 : 20,
              load1: tight ? 15 : 1,
              topConsumers: [{ pid: 42, command: "Docker", rssBytes: 4 * 1024 ** 3, cpuPct: 90 }],
              agents: { count: 2, rssBytes: 3 * 1024 ** 3, cpuPct: 10 },
            }),
            cpus: [],
            errors: [],
          })),
        }),
      });
      await s.tick("machine");
      expect(store.notes().find((n) => n.key === "machine-capacity")?.text).toContain(
        "Disk: 14.0 GB free (14.0%). Swap used: 18.0 GB. RAM: 24.0 GB. Memory pressure free: 8.0%. Load: 15.0 on 8 cores. Top consumers: Docker (pid 42, 4.0 GB, 90.0% CPU)",
      );
      tight = false;
      t += 5 * 60_000 + 1;
      await s.tick("machine");
      expect(store.notes().find((n) => n.key === "machine-capacity")).toBeUndefined();
    });

    it("raises one disk notice below ten percent and clears it on recovery", async () => {
      const minute = Math.floor(NOW / 60_000) * 60_000;
      let t = minute + 1000;
      let free = 9;
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => t,
        collectors: stubs({
          machine: vi.fn(async (_p, _prev, at) => ({
            sample: machineSample({
              at,
              diskFreeBytes: free * 1024 ** 3,
              diskTotalBytes: 100 * 1024 ** 3,
            }),
            cpus: [],
            errors: [],
          })),
        }),
      });
      await s.tick("machine");
      t += 60_000;
      await s.tick("machine");
      const notices = store.notes().filter((n) => n.key === DISK_LOW_NOTE_KEY);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.text).toContain("Disk free is 9.0%, below 10%.");
      free = 11;
      t += 60_000;
      await s.tick("machine");
      expect(store.notes().find((n) => n.key === DISK_LOW_NOTE_KEY)).toBeUndefined();
    });

    describe("a runaway file-change service", () => {
      const mb = 1024 ** 2;
      const make = (
        size: () => number,
        clock: () => number,
        restartFileService: SchedulerDeps["restartFileService"],
        errors: () => string[] = () => [],
      ) =>
        createScheduler({
          config,
          store,
          bus,
          now: clock,
          ...(restartFileService ? { restartFileService } : {}),
          collectors: stubs({
            machine: vi.fn(async (_p, _prev, at) => ({
              sample: machineSample({
                at,
                memTotalBytes: 24 * 1024 ** 3,
                swapUsedBytes: 1024 ** 3,
                swapTotalBytes: 20 * 1024 ** 3,
                memoryPressureFreePct: 44,
                load1: 1,
                fileServiceBytes: size(),
              }),
              cpus: [],
              errors: errors(),
            })),
          }),
        });

      it("is restarted on fast growth, once an hour, across hub restarts", async () => {
        let t = Math.floor(NOW / 60_000) * 60_000 + 1000;
        let size = 10 * mb;
        const restart = vi.fn(async () => ({
          restarted: true,
          diagnostics: "/data/diagnostics/fseventsd-x.txt",
        }));
        const s = make(
          () => size,
          () => t,
          restart,
        );
        await s.tick("machine");
        expect(restart).not.toHaveBeenCalled();
        t += 30 * 60_000;
        size = 300 * mb;
        await s.tick("machine");
        await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
        expect(restart).toHaveBeenCalledWith(expect.any(Number), { diagnose: true });
        await vi.waitFor(() =>
          expect(store.hubEvents(0).map((e) => e.text)).toContainEqual(
            expect.stringContaining("grew from 10 MB to 300 MB within an hour"),
          ),
        );
        expect(store.hubEvents(0).at(-1)?.text).toContain("/data/diagnostics/fseventsd-x.txt");
        expect(store.notes().find((n) => n.key === "machine-capacity")).toBeUndefined();
        expect(store.notes().find((n) => n.key === FILE_SERVICE_RUNAWAY_KEY)).toBeUndefined();
        // a new hub process on the same database keeps the hour
        t += 10 * 60_000;
        size = 1100 * mb;
        const again = vi.fn(restart);
        await make(
          () => size,
          () => t,
          again,
        ).tick("machine");
        expect(again).not.toHaveBeenCalled();
      });

      it("restarts a flat service holding 2.3 GB without holding the crew, and leaves a carried-forward figure alone", async () => {
        let t = Math.floor(NOW / 60_000) * 60_000 + 1000;
        let fresh = false;
        const restart = vi.fn(async () => ({ restarted: true }));
        const s = make(
          () => 2300 * mb,
          () => t,
          restart,
          () => (fresh ? [] : ["fseventsd: unrecognised top output"]),
        );
        // the figure was not read this minute (an idle hub carries the last one forward)
        await s.tick("machine");
        t += 60_000;
        await s.tick("machine");
        expect(restart).not.toHaveBeenCalled();
        fresh = true;
        t += 60_000;
        await s.tick("machine");
        await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
        await vi.waitFor(() =>
          expect(store.hubEvents(0).at(-1)?.text).toContain(
            "holds 2300 MB; healthy, it holds a few MB. The hub restarted it.",
          ),
        );
        expect(store.notes().find((n) => n.key === "machine-capacity")).toBeUndefined();
      });

      it("judges only readings the hub took: an idle hub's carried figure neither triggers a restart nor starts a growth window", async () => {
        config.crew = {
          worktrees: join(dir, "worktrees"),
          maxSeats: 1,
          sessions: [
            { id: "crew", repoId: "shop-app", checkout: join(dir, "checkout"), seats: [] },
          ],
        } as NonNullable<CcConfig["crew"]>;
        let t = Math.floor(NOW / 60_000) * 60_000 + 1000;
        let size = 50 * mb;
        let pending = true;
        const restart = vi.fn(async () => ({ restarted: true }));
        const s = createScheduler({
          config,
          store,
          bus,
          now: () => t,
          restartFileService: restart,
          hasViewClients: () => false,
          startPending: () => pending,
          collectors: stubs({
            machine: vi.fn(async (_p, _prev, at) => ({
              sample: machineSample({
                at,
                memTotalBytes: 24 * 1024 ** 3,
                swapUsedBytes: 1024 ** 3,
                swapTotalBytes: 20 * 1024 ** 3,
                memoryPressureFreePct: 44,
                load1: 1,
                fileServiceBytes: size,
              }),
              cpus: [],
              errors: [],
            })),
          }),
        });
        await s.tick("machine");
        // idle for five hours: the stored figure is carried, even a stuck-looking one
        pending = false;
        size = 2300 * mb;
        for (let i = 0; i < 5 * 60; i += 30) {
          t += 30 * 60_000;
          await s.tick("machine");
        }
        expect(restart).not.toHaveBeenCalled();
        // a fresh 50 MB, then an hour and a half carried at 50 MB, then a fresh 210 MB: the
        // carried minutes are not readings, so this is not 160 MB of growth within an hour
        pending = true;
        size = 50 * mb;
        t += 60_000;
        await s.tick("machine");
        pending = false;
        for (let i = 0; i < 90; i += 10) {
          t += 10 * 60_000;
          await s.tick("machine");
        }
        pending = true;
        size = 210 * mb;
        t += 60_000;
        await s.tick("machine");
        expect(restart).not.toHaveBeenCalled();
      });

      it("restarts when the stored time is ahead of now (the clock moved back)", async () => {
        let t = Math.floor(NOW / 60_000) * 60_000 + 1000;
        let size = 10 * mb;
        store.setSetting(FILE_SERVICE_RESTART_SETTING, String(t + 24 * 3_600_000));
        const restart = vi.fn(async () => ({ restarted: true }));
        const s = make(
          () => size,
          () => t,
          restart,
        );
        await s.tick("machine");
        t += 30 * 60_000;
        size = 300 * mb;
        await s.tick("machine");
        await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
      });

      it("raises one unchanging alert when it cannot be restarted, keeps the first capture, and clears only when the service is small again", async () => {
        let t = Math.floor(NOW / 60_000) * 60_000 + 1000;
        let size = 10 * mb;
        const restart = vi.fn(async (_at: number, opts: { diagnose: boolean }) => ({
          restarted: false,
          error: "a password is required",
          ...(opts.diagnose ? { diagnostics: "/data/diagnostics/first.txt" } : {}),
        }));
        let gone = false;
        const s = make(
          () => size,
          () => t,
          restart,
          () => (gone ? ["fseventsd: unrecognised top output"] : []),
        );
        const grow = async (minutes: number, to: number) => {
          t += minutes * 60_000;
          size = to * mb;
          await s.tick("machine");
        };
        const item = () => store.notes().find((n) => n.key === FILE_SERVICE_RUNAWAY_KEY);
        await s.tick("machine");
        await grow(30, 300);
        await vi.waitFor(() =>
          expect(item()?.text).toContain("could not restart it (a password is required)"),
        );
        const text = item()?.text ?? "";
        expect(text).toContain("/data/diagnostics/first.txt");
        expect(text).toContain("sudo killall fseventsd");
        expect(text).toContain("NOPASSWD: /usr/bin/killall fseventsd");
        // an hour later, still growing: tried again without a new capture, the alert unchanged
        await grow(31, 450);
        await grow(30, 700);
        await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(2));
        expect(restart).toHaveBeenLastCalledWith(expect.any(Number), { diagnose: false });
        await vi.waitFor(() =>
          expect(store.hubEvents(0).at(-1)?.text).toContain("grew from 450 MB to 700 MB"),
        );
        expect(item()?.text).toBe(text);
        // growth pauses but the service still holds 700 MB: the alert stays
        await grow(61, 700);
        expect(item()).toBeDefined();
        // figures the hub did not read neither clear nor restart: a small one does not clear the
        // alert over the last reading taken (700 MB), and a stuck-looking one does not restart it
        const before = restart.mock.calls.length;
        gone = true;
        await grow(1, 8);
        expect(item()).toBeDefined();
        await grow(61, 2300);
        expect(restart.mock.calls.length).toBe(before);
        // a fresh small reading clears it
        gone = false;
        await grow(1, 8);
        expect(item()).toBeUndefined();
      });

      it("clears an open alert when a later restart works", async () => {
        let t = Math.floor(NOW / 60_000) * 60_000 + 1000;
        let size = 10 * mb;
        let works = false;
        const restart = vi.fn(async () =>
          works ? { restarted: true } : { restarted: false, error: "a password is required" },
        );
        const s = make(
          () => size,
          () => t,
          restart,
        );
        await s.tick("machine");
        t += 30 * 60_000;
        size = 300 * mb;
        await s.tick("machine");
        await vi.waitFor(() =>
          expect(store.notes().find((n) => n.key === FILE_SERVICE_RUNAWAY_KEY)).toBeDefined(),
        );
        works = true;
        t += 31 * 60_000;
        size = 450 * mb;
        await s.tick("machine");
        t += 30 * 60_000;
        size = 700 * mb;
        await s.tick("machine");
        await vi.waitFor(() =>
          expect(store.notes().find((n) => n.key === FILE_SERVICE_RUNAWAY_KEY)).toBeUndefined(),
        );
      });

      it("captures once in 6 hours and alerts when restarts that work keep recurring", async () => {
        let t = Math.floor(NOW / 60_000) * 60_000 + 1000;
        let size = 10 * mb;
        const restart = vi.fn(async (_at: number, opts: { diagnose: boolean }) => ({
          restarted: true,
          ...(opts.diagnose ? { diagnostics: "/data/diagnostics/onset.txt" } : {}),
        }));
        const s = make(
          () => size,
          () => t,
          restart,
        );
        const item = () => store.notes().find((n) => n.key === FILE_SERVICE_RUNAWAY_KEY);
        await s.tick("machine");
        // stuck again after each restart: small, then 200 MB more within the hour
        for (let i = 1; i <= 3; i++) {
          t += 30 * 60_000;
          size = 8 * mb;
          await s.tick("machine");
          t += 31 * 60_000;
          size = 220 * mb;
          await s.tick("machine");
          await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(i));
        }
        expect(restart.mock.calls.map((c) => c[1].diagnose)).toEqual([true, false, false]);
        await vi.waitFor(() =>
          expect(item()?.text).toContain("has restarted it 3 times in 6 hours"),
        );
        // small again, but restarts are still recent: the alert stays until they age out
        t += 30 * 60_000;
        size = 8 * mb;
        await s.tick("machine");
        expect(item()).toBeDefined();
        t += 6 * 60 * 60_000;
        await s.tick("machine");
        expect(item()).toBeUndefined();
      });

      it("does nothing when no restart is wired (main.ts wires it only off previews)", async () => {
        let t = Math.floor(NOW / 60_000) * 60_000 + 1000;
        let size = 10 * mb;
        const s = make(
          () => size,
          () => t,
          undefined,
        );
        await s.tick("machine");
        t += 30 * 60_000;
        size = 900 * mb;
        await s.tick("machine");
        expect(store.notes().find((n) => n.key === "file-service-runaway")).toBeUndefined();
      });
    });

    it("tells the operator to restart the file-change service, and drops the item when it recovers", async () => {
      const minute = Math.floor(NOW / 60_000) * 60_000;
      let t = minute + 1000;
      let swollen = true;
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => t,
        collectors: stubs({
          machine: vi.fn(async (_p, _prev, at) => ({
            sample: machineSample({
              at,
              memTotalBytes: 24 * 1024 ** 3,
              swapUsedBytes: 1024 ** 3,
              swapTotalBytes: 20 * 1024 ** 3,
              memoryPressureFreePct: 44,
              load1: 1,
              topConsumers: [
                {
                  pid: 7,
                  command: "fseventsd",
                  rssBytes: (swollen ? 28 : 0.1) * 1024 ** 3,
                  cpuPct: 1,
                },
              ],
            }),
            cpus: [],
            errors: [],
          })),
        }),
      });
      await s.tick("machine");
      const note = store.notes().filter((n) => n.key === "machine-capacity");
      expect(note).toHaveLength(1);
      expect(note[0]?.text).toContain("file-change service (fseventsd) holds 28.0 GB");
      expect(note[0]?.text).toContain("sudo killall fseventsd");
      expect(note[0]?.text).toContain("about 15 seconds");
      swollen = false;
      t += 5 * 60_000 + 1;
      await s.tick("machine");
      expect(store.notes().find((n) => n.key === "machine-capacity")).toBeUndefined();
    });

    it("keeps one disk-capacity item and FLIGHT wake while headroom flaps around the percentage floor", async () => {
      let t = Math.floor(NOW / 60_000) * 60_000;
      const diskFreeGb = [4.5, 5.3, 4.6];
      let reading = 0;
      config.crew = {
        worktrees: join(dir, "worktrees"),
        maxSeats: 1,
        sessions: [
          {
            id: "flight-session",
            repoId: "shop-app",
            checkout: join(dir, "checkout"),
            seats: [
              {
                id: "flight-1",
                role: "FLIGHT",
                accountId: "claude-main",
                model: "opus",
                area: [],
              },
            ],
          },
        ],
        machineCapacity: {
          diskFreeGb: 1,
          diskFreePct: 5,
          swapUsedPct: 60,
          memoryFreePct: 10,
          loadPerCore: 1.5,
          loadWindowMin: 5,
          clearAfterMin: 5,
        },
      };
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => t,
        collectors: stubs({
          machine: vi.fn(async (_p, _prev, at) => ({
            sample: machineSample({
              at,
              diskFreeBytes: (diskFreeGb[reading] ?? 0) * 1024 ** 3,
              diskTotalBytes: 100 * 1024 ** 3,
            }),
            cpus: [],
            errors: [],
          })),
        }),
      });
      const state = () => flightState({ config, store, busy: [], now: t });

      await s.tick("machine");
      const first = store.notes().find((n) => n.key === MACHINE_CAPACITY_KEY);
      if (first === undefined) throw new Error("machine-capacity note was not raised");
      const firstWake = state();
      expect(firstWake.wake?.fresh).toEqual([
        `note:${DISK_LOW_NOTE_KEY}`,
        `note:${MACHINE_CAPACITY_KEY}`,
      ]);
      markItemsShown(store, firstWake);

      for (reading = 1; reading < diskFreeGb.length; reading++) {
        t += 60_000;
        await s.tick("machine");
      }

      const notes = store.notes().filter((n) => n.key === MACHINE_CAPACITY_KEY);
      expect(notes).toEqual([expect.objectContaining({ at: first.at })]);
      expect(notes[0]?.text).toContain("disk free is 4.6%");
      expect(state().wake?.fresh).toEqual([]);

      diskFreeGb.push(6.1);
      reading = diskFreeGb.length - 1;
      t += 60_000;
      await s.tick("machine");
      for (let minute = 1; minute < 10; minute++) {
        t += 60_000;
        await s.tick("machine");
        expect(store.notes().find((n) => n.key === MACHINE_CAPACITY_KEY)).toBeDefined();
      }
      t += 60_000;
      await s.tick("machine");
      expect(store.notes().find((n) => n.key === MACHINE_CAPACITY_KEY)).toBeUndefined();

      // A new episode is a fresh item, so it wakes FLIGHT again.
      diskFreeGb.push(4.5);
      reading = diskFreeGb.length - 1;
      t += 60_000;
      await s.tick("machine");
      expect(store.notes().find((n) => n.key === MACHINE_CAPACITY_KEY)?.at).toBe(t);
      expect(state().wake?.fresh).toEqual([`note:${MACHINE_CAPACITY_KEY}`]);
    });

    it("the minute tick opens a restart-storm alarm for an agent with 7 starts in the hour", async () => {
      const minute = Math.floor(NOW / 60_000) * 60_000;
      for (let i = 0; i < 7; i++)
        store.upsertRun({
          id: `storm-${i}`,
          agentId: "guido-1",
          repoId: "mc",
          seq: i + 1,
          startedAt: minute - i * 60_000,
          endedAt: minute - i * 60_000 + 1000,
          status: "ok",
          sessionId: "cli",
          model: "m",
          branch: null,
          ticket: null,
          costUsd: null,
          tokens: null,
          transcriptPath: "/x",
          prs: [],
          summary: null,
        });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => minute + 1000,
        collectors: stubs({
          machine: vi.fn(async (_p, _prev, at) => ({
            sample: machineSample({ at }),
            cpus: [],
            errors: [],
          })),
        }),
      });
      await s.tick("machine");
      expect(store.notes()).toEqual([]);
    });

    it("the minute tick raises no Needs-you note for a weekly pace past 100%", async () => {
      const minute = Math.floor(NOW / 60_000) * 60_000;
      const resetAt = minute + 24 * 3600e3;
      for (const [at, pct] of [
        [minute - 6 * 3600e3, 40],
        [minute, 60],
      ] as const)
        store.addUsage({ accountId: "claude-main", window: "7d", at, resetAt, pct, source: "t" });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => minute + 1000,
        collectors: stubs({
          machine: vi.fn(async (_p, _prev, at) => ({
            sample: machineSample({ at }),
            cpus: [],
            errors: [],
          })),
        }),
      });
      await s.tick("machine");
      expect(store.notes()).toEqual([]);
    });

    it.each([
      ["absolute disk", { diskFreeBytes: 14 * 1024 ** 3 }, "disk free is 14.0 GB"],
      [
        "percentage disk",
        { diskFreeBytes: 20 * 1024 ** 3, diskTotalBytes: 500 * 1024 ** 3 },
        "disk free is 4.0%",
      ],
      [
        "swap",
        {
          swapUsedBytes: 18 * 1024 ** 3,
          memTotalBytes: 24 * 1024 ** 3,
          memoryPressureFreePct: 9,
        },
        "swap used is 18.0 GB of 24.0 GB RAM (above 60%) and memory free is 9.0% (below 10%)",
      ],
      ["memory", { memoryPressureFreePct: 9 }, "memory free is 9.0%"],
    ])("raises exactly one capacity item for %s", async (_name, over, reason) => {
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({
          machine: vi.fn(async (_p, _prev, at) => ({
            sample: machineSample({
              at,
              diskFreeBytes: 20 * 1024 ** 3,
              diskTotalBytes: 100 * 1024 ** 3,
              swapUsedBytes: 1,
              swapTotalBytes: 100,
              memoryPressureFreePct: 20,
              load1: 1,
              ...over,
            }),
            cpus: [],
            errors: [],
          })),
        }),
      });
      await s.tick("machine");
      const notes = store.notes().filter((n) => n.key === "machine-capacity");
      expect(notes).toHaveLength(1);
      expect(notes[0]?.text).toContain(reason);
    });

    it("updates the capacity item without renewing its age when the active threshold changes", async () => {
      let t = NOW;
      let disk = true;
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => t,
        collectors: stubs({
          machine: vi.fn(async (_p, _prev, at) => ({
            sample: machineSample({
              at,
              diskFreeBytes: disk ? 14 * 1024 ** 3 : 20 * 1024 ** 3,
              diskTotalBytes: 100 * 1024 ** 3,
              swapUsedBytes: disk ? 1 : 18,
              swapTotalBytes: 20,
              memTotalBytes: 20,
              memoryPressureFreePct: disk ? 20 : 9,
              load1: 1,
              topConsumers: [
                {
                  pid: disk ? 1 : 2,
                  command: disk ? "Docker" : "node",
                  rssBytes: 4 * 1024 ** 3,
                  cpuPct: 90,
                },
              ],
            }),
            cpus: [],
            errors: [],
          })),
        }),
      });
      await s.tick("machine");
      disk = false;
      t += 60_000;
      await s.tick("machine");
      const notes = store.notes().filter((n) => n.key === "machine-capacity");
      expect(notes).toHaveLength(1);
      expect(notes[0]?.text).toContain("swap used is 0.0 GB of 0.0 GB RAM (above 60%)");
      expect(notes[0]?.text).toContain("node (pid 2");
    });

    it("writes collector status when ok/error changes and otherwise once a minute", async () => {
      let t = NOW;
      let errors: string[] = [];
      const c = stubs({
        machine: vi.fn(async (_p, _prev, now) => ({
          sample: machineSample({ at: now }),
          cpus: [],
          errors,
        })),
      });
      const set = vi.spyOn(store, "setStatus");
      const s = createScheduler({ config, store, bus, now: () => t, collectors: c });
      await s.tick("machine");
      expect(set).toHaveBeenCalledTimes(1);
      expect(row(MACHINE_COLLECTOR)).toMatchObject({ ok: true, error: null });
      for (let i = 0; i < 5; i++) {
        t += 2000;
        await s.tick("machine");
      }
      expect(set).toHaveBeenCalledTimes(1); // unchanged: not every tick
      errors = ["ps: boom"];
      t += 2000;
      await s.tick("machine");
      expect(set).toHaveBeenCalledTimes(2);
      expect(row(MACHINE_COLLECTOR)).toMatchObject({ ok: false, error: "ps: boom" });
      errors = ["ps: boom", "disk: EIO"]; // a different error text is a change
      t += 2000;
      await s.tick("machine");
      expect(set).toHaveBeenCalledTimes(3);
      t += MACHINE_STATUS_MS - 2000;
      await s.tick("machine"); // 58 s after the last write: not yet
      expect(set).toHaveBeenCalledTimes(3);
      t += 2000;
      await s.tick("machine"); // a minute: refreshed
      expect(set).toHaveBeenCalledTimes(4);
    });

    it("records a throwing collector as scheduler:machine without throwing", async () => {
      const c = stubs({
        machine: vi.fn(async () => {
          throw new Error("spawn failed");
        }),
      });
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      await expect(s.tick("machine")).resolves.toBe("ran");
      expect(row("scheduler:machine")).toMatchObject({ ok: false, error: "spawn failed" });
      expect(s.machine()).toBeNull();
    });
  });

  describe("prs job", () => {
    it("sweeps every repo, emits boards, and records a token failure as the sweep status", async () => {
      vi.useFakeTimers();
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      expect(JOBS).toContain("prs");
      await s.tick("prs");
      flushEmits();
      expect(c.prSweep).toHaveBeenCalledTimes(1);
      expect(vi.mocked(c.prSweep).mock.calls[0]?.[0]).toBe(config.repos[0]);
      expect(topics).toContain("boards");

      const bad = stubs({
        githubToken: vi.fn(async () => {
          throw new Error("gh: no token");
        }),
      });
      const s2 = createScheduler({ config, store, bus, now: () => NOW, collectors: bad });
      await s2.tick("prs");
      expect(bad.prSweep).not.toHaveBeenCalled();
      expect(row("github:shop-app:prs")).toMatchObject({ ok: false, error: "gh: no token" });
    });

    it("first runs 5 minutes after start(), then hourly; the other jobs start in turn", async () => {
      vi.useFakeTimers();
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      s.start();
      await vi.advanceTimersByTimeAsync(firstTick("github"));
      expect(c.github).toHaveBeenCalledTimes(1);
      expect(c.prSweep).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(PR_SWEEP_FIRST_DELAY_MS - firstTick("github") - 1);
      expect(c.prSweep).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(c.prSweep).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(PR_SWEEP_MS - PR_SWEEP_FIRST_DELAY_MS);
      expect(c.prSweep).toHaveBeenCalledTimes(2);
      await s.stop();
      await vi.advanceTimersByTimeAsync(PR_SWEEP_MS);
      expect(c.prSweep).toHaveBeenCalledTimes(2);
    });
  });

  describe("engine job", () => {
    it("leaves a hung loop's heartbeat unchanged, then refreshes it on completion", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const s = createScheduler({ config, store, bus, now: Date.now, collectors: stubs() });
      const e = hooks();
      let release = () => {};
      e.tick.mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            release = () => resolve(undefined);
          }),
      );
      s.setEngine(e);
      s.start();
      await vi.advanceTimersByTimeAsync(ENGINE_FIRST_DELAY_MS);
      const heartbeat = () => JSON.parse(store.getSetting(FLIGHT_LOOPS_SETTING) ?? "{}").engine;
      const first = heartbeat();
      await vi.advanceTimersByTimeAsync(2 * ENGINE_TICK_MS);
      expect(heartbeat()).toEqual(first);
      expect(Date.now() - first.at).toBeGreaterThanOrEqual(2 * first.interval);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(heartbeat().at).toBe(Date.now());
      await s.stop();
      expect(store.getSetting(FLIGHT_LOOPS_SETTING)).toBe("{}");
    });

    const hooks = () => ({
      tick: vi.fn(async () => undefined),
      reconcileRepo: vi.fn(async () => undefined),
    });

    it("does nothing until the engine is set, then ticks it", async () => {
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      expect(JOBS).toContain("engine");
      await expect(s.tick("engine")).resolves.toBe("ran");
      await s.tick("github");
      const e = hooks();
      s.setEngine(e);
      await s.tick("engine");
      expect(e.tick).toHaveBeenCalledTimes(1);
    });

    it("reconciles each repo's looped runs after a GitHub poll", async () => {
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      const e = hooks();
      s.setEngine(e);
      await s.tick("github");
      expect(e.reconcileRepo.mock.calls).toEqual([["shop-app"]]);
    });

    it("first ticks 30 seconds after start(), then every minute", async () => {
      vi.useFakeTimers();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
      const e = hooks();
      s.setEngine(e);
      s.start();
      await vi.advanceTimersByTimeAsync(ENGINE_FIRST_DELAY_MS - 1);
      expect(e.tick).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(e.tick).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(ENGINE_TICK_MS - ENGINE_FIRST_DELAY_MS);
      expect(e.tick).toHaveBeenCalledTimes(2);
      await s.stop();
    });
  });

  describe("update job", () => {
    it("has no timer without an auto-update check, and runs it every two minutes with one", async () => {
      vi.useFakeTimers();
      const none = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
      expect(JOBS).toContain("update");
      none.start();
      await vi.advanceTimersByTimeAsync(AUTO_UPDATE_INTERVAL_MS);
      await none.stop();
      const autoUpdate = vi.fn(async () => "waiting");
      const s = createScheduler({
        config: { ...config, updates: { hub: "auto", cli: "off" } },
        store,
        bus,
        now: () => NOW,
        collectors: stubs(),
        autoUpdate,
      });
      s.start();
      const first = STAGGERED_FIRST_DELAY_MS.update as number;
      await vi.advanceTimersByTimeAsync(first - 1);
      expect(autoUpdate).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(autoUpdate).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(AUTO_UPDATE_INTERVAL_MS);
      expect(autoUpdate).toHaveBeenCalledTimes(2);
      await s.stop();
    });

    it("never runs the check with updates.hub off, timer or direct tick", async () => {
      vi.useFakeTimers();
      const autoUpdate = vi.fn(async () => "waiting");
      const s = createScheduler({
        config: { ...config, updates: { hub: "off", cli: "off" } },
        store,
        bus,
        now: () => NOW,
        collectors: stubs(),
        autoUpdate,
      });
      s.start();
      await vi.advanceTimersByTimeAsync(VERSION_CHECK_MS);
      await s.tick("update");
      expect(autoUpdate).not.toHaveBeenCalled();
      await s.stop();
    });
  });

  describe("flow job", () => {
    it("runs the flow collector per repo and records a token failure as flow:<repo>", async () => {
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      expect(JOBS).toContain("flow");
      await s.tick("flow");
      expect(c.flow).toHaveBeenCalledTimes(1);
      expect(vi.mocked(c.flow).mock.calls[0]?.[0]).toBe(config.repos[0]);

      const bad = stubs({
        githubToken: vi.fn(async () => {
          throw new Error("gh: no token");
        }),
      });
      const s2 = createScheduler({ config, store, bus, now: () => NOW, collectors: bad });
      await s2.tick("flow");
      expect(bad.flow).not.toHaveBeenCalled();
      expect(row("flow:shop-app")).toMatchObject({ ok: false, error: "gh: no token" });
    });

    it("keeps cached flow figures when the shared GitHub budget cannot fund the run", async () => {
      store.setSetting(
        GITHUB_RATE_SETTING,
        JSON.stringify({
          queries: {
            Board: { cost: 53, limit: 5000, remaining: 249, resetAt: NOW + 60_000, at: NOW },
          },
          pollCost: 53,
        }),
      );
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });

      await s.tick("flow");

      expect(c.flow).not.toHaveBeenCalled();
      expect(row("flow:shop-app")).toMatchObject({
        ok: true,
        error: expect.stringContaining("budget low"),
      });
    });

    it("runs flow after an expired low-budget reading", async () => {
      store.setSetting(
        GITHUB_RATE_SETTING,
        JSON.stringify({
          queries: {
            Board: { cost: 53, limit: 5000, remaining: 249, resetAt: NOW - 1, at: NOW - 60_000 },
          },
          pollCost: 53,
        }),
      );
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });

      await s.tick("flow");

      expect(c.flow).toHaveBeenCalledTimes(1);
    });

    it("first runs 10 minutes after start(), after the first PR sweep, then hourly", async () => {
      expect(FLOW_FIRST_DELAY_MS).toBe(10 * 60_000);
      expect(FLOW_FIRST_DELAY_MS).toBeGreaterThan(PR_SWEEP_FIRST_DELAY_MS);
      vi.useFakeTimers();
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      s.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(c.flow).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(FLOW_FIRST_DELAY_MS - 1);
      expect(c.flow).not.toHaveBeenCalled();
      expect(c.prSweep).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(c.flow).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(FLOW_INTERVAL_MS - FLOW_FIRST_DELAY_MS);
      expect(c.flow).toHaveBeenCalledTimes(2);
      await s.stop();
    });
  });

  describe("backfill job", () => {
    it("runs one budgeted job per tick: summaries, then titles, then the fold backfill", async () => {
      vi.useFakeTimers();
      const rewriteSummaries = vi
        .fn<Collectors["rewriteSummaries"]>()
        .mockReturnValueOnce({ rewritten: 4, done: false })
        .mockReturnValueOnce({ rewritten: 2, done: true });
      const fillTitles = vi
        .fn<Collectors["fillTitles"]>()
        .mockResolvedValueOnce({ filled: 3, done: false })
        .mockResolvedValueOnce({ filled: 1, done: true });
      const backfill = vi.fn<Collectors["backfill"]>(() => ({ folded: 0, left: 0, failed: 0 }));
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ rewriteSummaries, fillTitles, backfill }),
      });
      await s.tick("backfill");
      await s.tick("backfill"); // the tick that finishes the rewrite does not also fold
      expect(rewriteSummaries).toHaveBeenCalledTimes(2);
      expect(fillTitles).not.toHaveBeenCalled();
      expect(backfill).not.toHaveBeenCalled();
      await s.tick("backfill");
      await s.tick("backfill"); // the tick that finishes the titles does not also fold
      expect(fillTitles).toHaveBeenCalledTimes(2);
      expect(backfill).not.toHaveBeenCalled();
      await s.tick("backfill");
      expect(backfill).toHaveBeenCalledTimes(1);
      await s.tick("backfill");
      expect(rewriteSummaries).toHaveBeenCalledTimes(2); // done: not asked again
      expect(fillTitles).toHaveBeenCalledTimes(2);
    });

    it("rewrites past crew summaries first, one budgeted slice per tick, until done", async () => {
      vi.useFakeTimers();
      const rewriteSummaries = vi
        .fn<Collectors["rewriteSummaries"]>()
        .mockReturnValueOnce({ rewritten: 4, done: false })
        .mockReturnValueOnce({ rewritten: 2, done: true });
      const backfill = vi.fn<Collectors["backfill"]>(() => ({ folded: 0, left: 0, failed: 0 }));
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ rewriteSummaries, backfill }),
      });
      await s.tick("backfill");
      expect(rewriteSummaries).toHaveBeenCalledWith({
        config,
        store,
        budgetMs: BACKFILL_BUDGET_MS,
      });
      expect(backfill).not.toHaveBeenCalled();
      await s.tick("backfill");
      expect(backfill).not.toHaveBeenCalled(); // finishing the rewrite spent the tick
      await s.tick("backfill");
      expect(backfill).toHaveBeenCalledTimes(1);
      await s.tick("backfill");
      expect(rewriteSummaries).toHaveBeenCalledTimes(2); // done: not asked again
    });

    it("reads older runs with its budget, before the fold window, and notes how many are left", async () => {
      expect(JOBS).toContain("backfill");
      expect(BACKFILL_BUDGET_MS).toBe(1500);
      vi.useFakeTimers();
      const backfill = vi
        .fn<Collectors["backfill"]>()
        .mockReturnValueOnce({ folded: 3, left: 7, failed: 0 })
        .mockReturnValueOnce({ folded: 0, left: 7, failed: 0 })
        .mockReturnValueOnce({ folded: 7, left: 0, failed: 0 });
      const debug = vi.fn<(line: string) => void>();
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ backfill }),
        debug,
      });
      await s.tick("backfill");
      flushEmits();
      expect(debug).toHaveBeenCalledWith(
        expect.stringMatching(/^backfill: 3 runs in \d+ ms, 7 left$/),
      );
      expect(backfill).toHaveBeenCalledWith({
        config,
        store,
        now: NOW,
        budgetMs: BACKFILL_BUDGET_MS,
      });
      expect(row(BACKFILL_COLLECTOR)).toMatchObject({
        ok: true,
        error: "7 older runs left to read",
      });
      expect(topics).toContain("agents");

      topics.length = 0;
      await s.tick("backfill");
      flushEmits();
      expect(topics).toEqual([]);
      expect(row(BACKFILL_COLLECTOR)).toMatchObject({ error: "7 older runs left to read" });

      await s.tick("backfill");
      flushEmits();
      expect(row(BACKFILL_COLLECTOR)).toMatchObject({ ok: true, error: null });
      expect(topics).toContain("agents");
    });

    it("notes how many runs failed to read this tick", async () => {
      const backfill = vi
        .fn<Collectors["backfill"]>()
        .mockReturnValueOnce({ folded: 3, left: 5, failed: 1 })
        .mockReturnValueOnce({ folded: 2, left: 3, failed: 0 })
        .mockReturnValueOnce({ folded: 3, left: 0, failed: 2 });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ backfill }),
      });
      await s.tick("backfill");
      expect(row(BACKFILL_COLLECTOR)).toMatchObject({
        ok: true,
        error: "5 older runs left to read · 1 failed",
      });
      await s.tick("backfill");
      expect(row(BACKFILL_COLLECTOR)).toMatchObject({ error: "3 older runs left to read" });
      await s.tick("backfill");
      expect(row(BACKFILL_COLLECTOR)).toMatchObject({
        error: "0 older runs left to read · 2 failed",
      });
    });

    it("once done, returns after one countToFold query until older runs appear again", async () => {
      const backfill = vi.fn<Collectors["backfill"]>(() => ({ folded: 0, left: 0, failed: 0 }));
      const count = vi.spyOn(store, "countToFold");
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ backfill }),
      });
      await s.tick("backfill");
      expect(backfill).toHaveBeenCalledTimes(1);
      await s.tick("backfill");
      await s.tick("backfill");
      expect(backfill).toHaveBeenCalledTimes(1);
      expect(count).toHaveBeenCalledTimes(2);
      expect(count).toHaveBeenLastCalledWith(NOW - FOLD_WINDOW_MS);
      count.mockReturnValueOnce(4);
      await s.tick("backfill");
      expect(backfill).toHaveBeenCalledTimes(2);
    });

    it("records a throwing backfill as its status without throwing", async () => {
      const backfill = vi.fn<Collectors["backfill"]>(() => {
        throw new Error("database is locked");
      });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ backfill }),
      });
      await expect(s.tick("backfill")).resolves.toBe("ran");
      expect(row(BACKFILL_COLLECTOR)).toMatchObject({ ok: false, error: "database is locked" });
    });

    it("first runs a minute after start(), then every 30 s", async () => {
      expect(BACKFILL_FIRST_DELAY_MS).toBe(60_000);
      expect(BACKFILL_INTERVAL_MS).toBe(30_000);
      vi.useFakeTimers();
      const backfill = vi.fn<Collectors["backfill"]>(() => ({ folded: 1, left: 1, failed: 0 }));
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ backfill }),
      });
      s.start();
      await vi.advanceTimersByTimeAsync(BACKFILL_FIRST_DELAY_MS - 1);
      expect(backfill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(backfill).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(BACKFILL_INTERVAL_MS);
      expect(backfill).toHaveBeenCalledTimes(2);
      await s.stop();
    });
  });

  describe("GitHub back-off near the rate limit", () => {
    const RESET = NOW + 600_000;
    const SECOND = 1000;

    /** A github collector that reads `remaining()` into the scheduler's rate sink on each run. */
    function withRemaining(remaining: () => number) {
      let rates: RateLimits | undefined;
      const makeGql = vi.fn((_token: string, r: RateLimits) => {
        rates = r;
        return async () => ({});
      });
      const github = vi.fn<Collectors["github"]>(async (repo, st) => {
        rates?.record("Board", {
          cost: 1,
          limit: 5000,
          remaining: remaining(),
          resetAt: RESET,
          at: Date.now(),
        });
        st.setStatus(`github:${repo.id}`, true, null);
        return { boards: false, escalations: false };
      });
      return { collectors: stubs({ makeGql, github }), github };
    }

    it("doubles the interval up to 8x while below 10% of the budget, and ends at the reset", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      let remaining = 400;
      const { collectors, github } = withRemaining(() => remaining);
      const s = createScheduler({ config, store, bus, now: () => Date.now(), collectors });
      const runs = async (afterMs: number) => {
        await vi.advanceTimersByTimeAsync(afterMs);
        return github.mock.calls.length;
      };
      s.start();
      expect(await runs(firstTick("github"))).toBe(1); // first run at start(); the reading is low -> next in 2x
      expect(await runs(60 * SECOND)).toBe(1);
      expect(await runs(60 * SECOND)).toBe(2); // 120 s; still low -> next in 4x
      expect(await runs(239 * SECOND)).toBe(2);
      expect(await runs(1 * SECOND)).toBe(3); // 360 s; still low -> next in 8x
      expect(await runs(239 * SECOND)).toBe(3); // 599 s: 8x would wait until 840 s
      remaining = 5000;
      expect(await runs(1 * SECOND)).toBe(4); // 600 s: the reset ends the back-off early
      expect(await runs(60 * SECOND)).toBe(5); // and the next run is at the configured interval
      await s.stop();
    });

    it("ends at the reset of the reading that caused it, not a later reading from another job", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      let rates: RateLimits | undefined;
      const github = vi.fn<Collectors["github"]>(async () => {
        rates?.record("Board", {
          cost: 1,
          limit: 5000,
          remaining: 400,
          resetAt: RESET,
          at: Date.now(),
        });
        return { boards: false, escalations: false };
      });
      const makeGql = vi.fn((_t: string, r: RateLimits) => {
        rates = r;
        return async () => ({});
      });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => Date.now(),
        collectors: stubs({ makeGql, github }),
      });
      const runs = async (afterMs: number) => {
        await vi.advanceTimersByTimeAsync(afterMs);
        return github.mock.calls.length;
      };
      s.start();
      expect(await runs(firstTick("github"))).toBe(1);
      expect(await runs(120 * SECOND)).toBe(2);
      expect(await runs(240 * SECOND)).toBe(3); // 360 s: next in 8x, at 840 s
      expect(await runs(239 * SECOND)).toBe(3); // 599 s
      // the hourly PR sweep sees a fresh window, whose reset is an hour on
      rates?.record("PullRequests", {
        cost: 1,
        limit: 5000,
        remaining: 5000,
        resetAt: RESET + 3_600_000,
        at: Date.now(),
      });
      expect(await runs(1 * SECOND)).toBe(4); // 600 s: the first reset still ends the back-off
      await s.stop();
    });

    describe("a PR sweep reading that lands in the middle of a poll", () => {
      /** A github run that reads low (reset RESET), then the sweep's reading `mid` lands before it ends. */
      function pollWithSweepReading(mid: { remaining: number; resetAt: number }) {
        let rates: RateLimits | undefined;
        const github = vi.fn<Collectors["github"]>(async () => {
          rates?.record("Board", {
            cost: 1,
            limit: 5000,
            remaining: 400,
            resetAt: RESET,
            at: Date.now(),
          });
          rates?.record("PullRequests", { cost: 1, limit: 5000, ...mid, at: Date.now() });
          return { boards: false, escalations: false };
        });
        const makeGql = vi.fn((_t: string, r: RateLimits) => {
          rates = r;
          return async () => ({});
        });
        const s = createScheduler({
          config,
          store,
          bus,
          now: () => Date.now(),
          collectors: stubs({ makeGql, github }),
        });
        return { s, github };
      }

      it("does not move the reset the back-off ends at", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        const { s, github } = pollWithSweepReading({
          remaining: 300,
          resetAt: RESET + 3_600_000,
        });
        s.start();
        await vi.advanceTimersByTimeAsync(firstTick("github"));
        await vi.advanceTimersByTimeAsync(120 * SECOND); // run 2 (2x); then 4x until 360 s
        await vi.advanceTimersByTimeAsync(240 * SECOND); // run 3; then 8x until 840 s
        expect(github).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(239 * SECOND); // 599 s
        expect(github).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1 * SECOND); // 600 s: the poll's own reset
        expect(github).toHaveBeenCalledTimes(4);
        await s.stop();
      });

      it("does not hide the low reading that caused the back-off", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        const { s, github } = pollWithSweepReading({
          remaining: 5000,
          resetAt: RESET + 3_600_000,
        });
        s.start();
        await vi.advanceTimersByTimeAsync(firstTick("github"));
        expect(github).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(60 * SECOND);
        expect(github).toHaveBeenCalledTimes(1); // still backed off: next run at 120 s
        await vi.advanceTimersByTimeAsync(60 * SECOND);
        expect(github).toHaveBeenCalledTimes(2);
        await s.stop();
      });
    });

    it("backs off one 8x interval when a low reading carries no reset time", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      let rates: RateLimits | undefined;
      const github = vi.fn<Collectors["github"]>(async () => {
        rates?.record("Board", {
          cost: 1,
          limit: 5000,
          remaining: 10,
          resetAt: 0,
          at: Date.now(),
        });
        return { boards: false, escalations: false };
      });
      const makeGql = vi.fn((_t: string, r: RateLimits) => {
        rates = r;
        return async () => ({});
      });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => Date.now(),
        collectors: stubs({ makeGql, github }),
      });
      s.start();
      await vi.advanceTimersByTimeAsync(firstTick("github"));
      expect(github).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(479 * SECOND);
      expect(github).toHaveBeenCalledTimes(1); // 8x of 60 s is 480 s: the ticks before it skip
      await vi.advanceTimersByTimeAsync(1 * SECOND);
      expect(github).toHaveBeenCalledTimes(2);
      await s.stop();
    });

    it("keeps the collector's other notes and never adds the slowed note twice", async () => {
      let rates: RateLimits | undefined;
      let runs = 0;
      const github = vi.fn<Collectors["github"]>(async (repo, st) => {
        rates?.record("Board", {
          cost: 1,
          limit: 5000,
          remaining: 400,
          resetAt: RESET,
          at: NOW,
        });
        // only the first run writes the collector's status; later runs leave the slowed note in place
        if (runs++ === 0) {
          st.setStatus(`github:${repo.id}`, true, "truncated: search hit the page bound");
        }
        return { boards: false, escalations: false };
      });
      const makeGql = vi.fn((_t: string, r: RateLimits) => {
        rates = r;
        return async () => ({});
      });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ makeGql, github }),
      });
      const expected =
        "truncated: search hit the page bound; slowed: rate limit low (400 left, resets 13:10)";
      await s.tick("github");
      expect(row("github:shop-app")?.error).toBe(expected);
      await s.tick("github");
      expect(row("github:shop-app")?.error).toBe(expected);
    });

    it("never goes past 8x the configured interval", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const far = NOW + 100 * 60_000;
      let rates: RateLimits | undefined;
      const github = vi.fn<Collectors["github"]>(async () => {
        rates?.record("Board", {
          cost: 1,
          limit: 5000,
          remaining: 10,
          resetAt: far,
          at: Date.now(),
        });
        return { boards: false, escalations: false };
      });
      const makeGql = vi.fn((_t: string, r: RateLimits) => {
        rates = r;
        return async () => ({});
      });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => Date.now(),
        collectors: stubs({ makeGql, github }),
      });
      s.start();
      // runs at 0, 2, 6, 14 min (gaps 2x, 4x, 8x), then every 8 min, counted from its first tick
      await vi.advanceTimersByTimeAsync(firstTick("github") + 14 * 60 * SECOND);
      expect(github).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(7 * 60 * SECOND);
      expect(github).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(60 * SECOND);
      expect(github).toHaveBeenCalledTimes(5);
      await s.stop();
    });

    it("says so on the GitHub collector while slowed, with what is left and when it resets", async () => {
      const { collectors } = withRemaining(() => 400);
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors });
      await s.tick("github");
      expect(row("github:shop-app")).toMatchObject({
        ok: true,
        error: "slowed: rate limit low (400 left, resets 13:10)", // 12:10 UTC is 13:10 in London
      });
    });

    it("builds the slowed note from the core prefix", async () => {
      const { collectors } = withRemaining(() => 400);
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors });
      await s.tick("github");
      expect(row("github:shop-app")?.error?.startsWith(GITHUB_SLOWED_PREFIX)).toBe(true);
    });

    it("leaves the collector note alone when the limit is not low", async () => {
      const { collectors } = withRemaining(() => 500);
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors });
      await s.tick("github");
      expect(row("github:shop-app")?.error).toBeNull();
    });

    it("keeps a failure the collector recorded and does not add the note to it", async () => {
      let rates: RateLimits | undefined;
      const github = vi.fn<Collectors["github"]>(async (repo, st) => {
        rates?.record("Board", { cost: 1, limit: 5000, remaining: 1, resetAt: RESET, at: NOW });
        st.setStatus(`github:${repo.id}`, false, "board: boom");
        return { boards: false, escalations: false };
      });
      const makeGql = vi.fn((_t: string, r: RateLimits) => {
        rates = r;
        return async () => ({});
      });
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: stubs({ makeGql, github }),
      });
      await s.tick("github");
      expect(row("github:shop-app")).toMatchObject({ ok: false, error: "board: boom" });
    });
  });
});

describe("board and PR cadence", () => {
  const MIN = 60_000;
  const githubPrs = () =>
    vi.fn<Collectors["githubPrs"]>(async () => ({ boards: false, escalations: false }));

  it.each(["github", "prs"] as const)(
    "follows PRs for every repo after a changed %s poll",
    async (job) => {
      config.repos.push({ ...config.repos[0], id: "other", github: "o/other" });
      const c = stubs();
      const s = createScheduler({ config, store, bus, now: () => NOW, collectors: c });
      await s.tick(job);
      expect(vi.mocked(c.followPrs).mock.calls.map((call) => call[1])).toEqual([
        "shop-app",
        "other",
      ]);
      const poll = job === "github" ? c.github : c.prSweep;
      expect(vi.mocked(poll).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(c.followPrs).mock.invocationCallOrder[0],
      );
      await s.stop();
    },
  );

  it.each(["github", "prs"] as const)(
    "a preview polls on %s but never follows PRs",
    async (job) => {
      const c = stubs();
      const s = createScheduler({
        config,
        store,
        bus,
        now: () => NOW,
        collectors: c,
        boardWrites: false,
      });
      await s.tick(job);
      const poll = job === "github" ? c.github : c.prSweep;
      expect(poll).toHaveBeenCalled();
      expect(c.followPrs).not.toHaveBeenCalled();
      await s.stop();
    },
  );

  it("a preview does not follow PRs after a waited PR poll either", async () => {
    vi.useFakeTimers({ now: NOW });
    config.poll = { usageMinutes: 30, githubSeconds: 60, boardMinutes: 15 };
    const c = stubs({ followPrs: vi.fn(async () => true) });
    const s = createScheduler({
      config,
      store,
      bus,
      now: Date.now,
      collectors: c,
      waitedPrs: () => [7],
      boardWrites: false,
    });
    await s.tick("github");
    await s.tick("github");
    expect(c.githubPrs).toHaveBeenCalled();
    expect(c.followPrs).not.toHaveBeenCalled();
    await s.stop();
  });

  it("main.ts hands the scheduler boardWrites: !preview", async () => {
    const { readFileSync } = await import("node:fs");
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toContain("boardWrites: !preview,");
  });

  it("follows PRs after a waited PR poll and emits a board move", async () => {
    vi.useFakeTimers({ now: NOW });
    config.poll = { usageMinutes: 30, githubSeconds: 60, boardMinutes: 15 };
    const c = stubs({ followPrs: vi.fn(async () => true) });
    const s = createScheduler({
      config,
      store,
      bus,
      now: Date.now,
      collectors: c,
      waitedPrs: () => [7],
    });
    await s.tick("github");
    flushEmits();
    topics.length = 0;
    vi.mocked(c.followPrs).mockClear();
    await s.tick("github");
    expect(c.githubPrs).toHaveBeenCalledTimes(1);
    expect(c.followPrs).toHaveBeenCalledTimes(1);
    flushEmits();
    expect(topics).toContain("boards");
    await s.stop();
  });

  function cadence(over: { waited?: (repoId: string) => number[] } = {}) {
    vi.useFakeTimers({ now: NOW });
    config.poll = { usageMinutes: 30, githubSeconds: 60, boardMinutes: 15 };
    const prs = githubPrs();
    const collectors = stubs({ githubPrs: prs });
    const s = createScheduler({
      config,
      store,
      bus,
      now: Date.now,
      collectors,
      waitedPrs: over.waited ?? (() => []),
    });
    return { s, prs, github: collectors.github as ReturnType<typeof vi.fn> };
  }

  it("with board_minutes 15 reads the boards once at start, then not for 15 min", async () => {
    const { s, prs, github } = cadence();
    s.start();
    await vi.advanceTimersByTimeAsync(firstTick("github"));
    expect(github).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * MIN - 1000);
    expect(github).toHaveBeenCalledTimes(1);
    expect(prs).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(github).toHaveBeenCalledTimes(2);
    await s.stop();
  });

  it("spaces triggered board reads by the remaining GraphQL budget", async () => {
    vi.useFakeTimers({ now: NOW });
    config.poll = { usageMinutes: 30, githubSeconds: 60, boardMinutes: 15 };
    const reading = (remaining: number) => ({
      cost: 53,
      limit: 5000,
      remaining,
      resetAt: NOW + 60 * MIN,
      at: NOW,
    });
    expect(boardRefreshGap(reading(2500), NOW)).toBeGreaterThan(
      boardRefreshGap(reading(5000), NOW),
    );
    store.setSetting(
      GITHUB_RATE_SETTING,
      JSON.stringify({ queries: { Board: reading(5000) }, pollCost: 53 }),
    );
    const github = vi.fn<Collectors["github"]>(async () => ({ boards: false, escalations: false }));
    const s = createScheduler({
      config,
      store,
      bus,
      now: Date.now,
      collectors: stubs({ github }),
    });
    await s.tick("github");
    expect(github).toHaveBeenCalledTimes(1);
    s.refreshBoards();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(github).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(github).toHaveBeenCalledTimes(2);
    await s.stop();
  });

  it("runs a queued board read as soon as its low-budget window resets", async () => {
    vi.useFakeTimers({ now: NOW });
    config.poll = { usageMinutes: 30, githubSeconds: 60, boardMinutes: 15 };
    store.setSetting(
      GITHUB_RATE_SETTING,
      JSON.stringify({
        queries: {
          Board: { cost: 53, limit: 5000, remaining: 100, resetAt: NOW + 10 * MIN, at: NOW },
        },
        pollCost: 53,
      }),
    );
    const github = vi.fn<Collectors["github"]>(async () => ({ boards: false, escalations: false }));
    const s = createScheduler({ config, store, bus, now: Date.now, collectors: stubs({ github }) });

    await s.tick("github");
    s.refreshBoards();
    await vi.advanceTimersByTimeAsync(10 * MIN + 3000);

    expect(github).toHaveBeenCalledTimes(2);
    await s.stop();
  });

  it("logs one GitHub budget warning per reset window", async () => {
    let rates: RateLimits | undefined;
    const log = vi.fn();
    let resetAt = NOW + 60 * MIN;
    const github = vi.fn<Collectors["github"]>(async () => {
      rates?.record("Board", { cost: 53, limit: 5000, remaining: 1200, resetAt, at: NOW });
      return { boards: false, escalations: false };
    });
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      log,
      collectors: stubs({
        github,
        makeGql: vi.fn((_token: string, recorded: RateLimits) => {
          rates = recorded;
          return async () => ({});
        }),
      }),
    });

    await s.tick("github");
    await s.tick("github");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("github GraphQL budget warning: 1200/5000"),
    );
    resetAt += 60 * MIN;
    await s.tick("github");

    expect(log).toHaveBeenCalledTimes(2);
  });

  it("logs no GitHub budget warning while more than 25% of the points remain", async () => {
    let rates: RateLimits | undefined;
    const log = vi.fn();
    let remaining = 1300;
    const github = vi.fn<Collectors["github"]>(async () => {
      rates?.record("Board", {
        cost: 53,
        limit: 5000,
        remaining,
        resetAt: NOW + 60 * MIN,
        at: NOW,
      });
      return { boards: false, escalations: false };
    });
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      log,
      collectors: stubs({
        github,
        makeGql: vi.fn((_token: string, recorded: RateLimits) => {
          rates = recorded;
          return async () => ({});
        }),
      }),
    });

    await s.tick("github");
    expect(log).not.toHaveBeenCalled();
    remaining = 1250; // exactly 25%: not yet below it
    await s.tick("github");
    expect(log).not.toHaveBeenCalled();
    remaining = 1249;
    await s.tick("github");
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("a trigger reads the boards within 5 s; triggers within 30 s make one read", async () => {
    const { s, github } = cadence();
    s.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(github).toHaveBeenCalledTimes(1);
    s.refreshBoards();
    await vi.advanceTimersByTimeAsync(1000);
    s.refreshBoards();
    await vi.advanceTimersByTimeAsync(4000);
    expect(github).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    s.refreshBoards(); // 10 s after the first trigger, inside the 30 s window
    await vi.advanceTimersByTimeAsync(19_000);
    expect(github).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(6000);
    expect(github).toHaveBeenCalledTimes(3);
    await s.stop();
  });

  it("a completed board read drops the pending trigger, so it does not read again", async () => {
    const { s, github } = cadence();
    s.start();
    await vi.advanceTimersByTimeAsync(firstTick("github"));
    expect(github).toHaveBeenCalledTimes(1);
    // the trigger waits its 5 s; the scheduled board read lands first and answers it
    await vi.advanceTimersByTimeAsync(15 * MIN - 1000);
    s.refreshBoards();
    await vi.advanceTimersByTimeAsync(1000);
    expect(github).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(github).toHaveBeenCalledTimes(2);
    await s.stop();
  });

  it("a trigger does not read the boards while the rate-limit back-off holds", async () => {
    vi.useFakeTimers({ now: NOW });
    config.poll = { usageMinutes: 30, githubSeconds: 60, boardMinutes: 15 };
    let rates: RateLimits | undefined;
    const makeGql = vi.fn((_t: string, r: RateLimits) => {
      rates = r;
      return async () => ({});
    });
    const github = vi.fn<Collectors["github"]>(async () => {
      rates?.record("Board", {
        cost: 1,
        limit: 5000,
        remaining: 400,
        resetAt: NOW + 10 * MIN,
        at: Date.now(),
      });
      return { boards: false, escalations: false };
    });
    const s = createScheduler({
      config,
      store,
      bus,
      now: Date.now,
      collectors: stubs({ makeGql, github }),
      waitedPrs: () => [],
    });
    s.start();
    await vi.advanceTimersByTimeAsync(firstTick("github"));
    expect(github).toHaveBeenCalledTimes(1); // low reading: backed off
    await vi.advanceTimersByTimeAsync(10_000);
    s.refreshBoards(); // its timer waits out the 30 s debounce, so run past it
    await vi.advanceTimersByTimeAsync(25_000);
    expect(github).toHaveBeenCalledTimes(1);
    await s.stop();
  });

  it("waited PRs are read every github_seconds, others only with the board", async () => {
    const { s, prs, github } = cadence({ waited: (r) => (r === "shop-app" ? [7] : []) });
    s.start();
    await vi.advanceTimersByTimeAsync(firstTick("github"));
    expect(github).toHaveBeenCalledTimes(1);
    expect(prs).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(prs).toHaveBeenCalledTimes(1);
    expect(prs.mock.calls[0]?.[3]).toEqual([7]);
    expect(github).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(13 * MIN);
    expect(prs).toHaveBeenCalledTimes(14);
    expect(github).toHaveBeenCalledTimes(1);
    await s.stop();
  });

  it("reads no PR on the off ticks when the engine waits on none", async () => {
    const { s, prs } = cadence();
    s.start();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(prs).not.toHaveBeenCalled();
    await s.stop();
  });
});

describe("refreshOnSeatFree", () => {
  it("asks for a read on run-ended only; the returned function unsubscribes", () => {
    let listener: (e: SupervisorEvent) => void = () => undefined;
    const off = vi.fn();
    const on = (fn: (e: SupervisorEvent) => void) => {
      listener = fn;
      return off;
    };
    const refresh = vi.fn();
    const unsubscribe = refreshOnSeatFree(on, refresh);
    listener({ kind: "run-ended", seatId: "s", runId: "r", endedBy: "exit" });
    expect(refresh).toHaveBeenCalledTimes(1);
    listener({ kind: "idle", seatId: "s" } as SupervisorEvent);
    listener({ kind: "evidence", seatId: "s", runId: "r" } as SupervisorEvent);
    listener({ kind: "findings", seatId: "s", runId: "r" } as SupervisorEvent);
    expect(refresh).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(off).toHaveBeenCalledTimes(1);
  });
});

describe("waitedPrNumbers", () => {
  it("picks ci, review and pre-merge runs of the repo", () => {
    const run = (repoId: string, loop: Record<string, unknown>) =>
      ({ repoId, loop: { prNumber: null, ...loop } }) as unknown as Run;
    const runs = [
      run("shop-app", { phase: "ci", prNumber: 3 }),
      run("shop-app", { phase: "review", prNumber: 5 }),
      run("shop-app", { phase: "done", prNumber: 9, merging: { done: ["ready"] } }),
      run("shop-app", { phase: "done", prNumber: 11, merging: { done: ["ready", "merge"] } }),
      run("shop-app", { phase: "parked", prNumber: 12 }),
      run("shop-app", { phase: "ci", prNumber: null }),
      run("other", { phase: "ci", prNumber: 4 }),
      run("shop-app", { phase: "ci", prNumber: 3 }),
      { repoId: "shop-app", loop: null } as unknown as Run,
    ];
    expect(waitedPrNumbers(runs, "shop-app")).toEqual([3, 5, 9]);
  });
});

describe("scheduler scope log", () => {
  it("logs a missing gh scope once per repo, after the first poll", async () => {
    const lines: string[] = [];
    const github = vi.fn(async (r: { id: string }, st: Store) => {
      st.setStatus(
        `github:${r.id}`,
        false,
        "board: gh token lacks the read:project scope: run gh auth refresh -s project; prs: boom at 2026-01-01T00:00:00.000Z",
      );
      return { boards: false, escalations: false };
    });
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => NOW,
      log: (l) => lines.push(l),
      collectors: stubs({ github: github as never }),
    });
    await s.tick("github");
    await s.tick("github");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      `github ${config.repos[0]?.id}: gh token lacks the read:project scope: run gh auth refresh -s project`,
    );
  });
});

it("maintenance prunes hub history on the existing sweep", async () => {
  const prune = vi.spyOn(store, "pruneHistory");
  const s = createScheduler({ config, store, bus, now: () => NOW, collectors: stubs() });
  await s.tick("maintenance");
  expect(prune).toHaveBeenCalledWith(NOW);
});

describe("Claude usage back-off", () => {
  const MINUTE_MS = 60_000;
  const HOUR_MS = 60 * MINUTE_MS;
  const DAY_MS = 24 * HOUR_MS;
  const TOKEN = "test-secret-token";
  const usageMs = () => config.poll.usageMinutes * MINUTE_MS;
  const slackMs = () => usageMs() / 2;
  const savedBackoff = (): { waitMs: number; notBefore: number } | null =>
    JSON.parse(store.getSetting(USAGE_BACKOFF_SETTING) ?? "null");

  function setup(retryAfter: string | null = null) {
    vi.useFakeTimers({ now: NOW });
    let status = 429;
    const fetch = vi.fn(async () => {
      if (status === 0) throw new Error(`network failed: ${TOKEN}`);
      return new Response(
        status === 200
          ? JSON.stringify({
              five_hour: {
                utilization: 10,
                resets_at: new Date(Date.now() + HOUR_MS).toISOString(),
              },
              seven_day: {
                utilization: 86,
                resets_at: new Date(Date.now() + DAY_MS).toISOString(),
              },
            })
          : TOKEN,
        { status, headers: retryAfter === null ? {} : { "Retry-After": retryAfter } },
      );
    });
    const c = stubs({
      claude: (acct, onError, now) =>
        sampleClaude(
          acct,
          {
            fetchUsage: () =>
              fetchUsage({
                exec: async () => ({
                  stdout: JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } }),
                }),
                fetch,
              }),
            latestTranscriptLimits: () => [],
            onError,
          },
          now,
        ),
    });
    const s = createScheduler({ config, store, bus, now: Date.now, collectors: c });
    return {
      s,
      c,
      fetch,
      setStatus: (next: number) => {
        status = next;
      },
    };
  }

  it.each([
    ["120", 2 * MINUTE_MS],
    ["600", 10 * MINUTE_MS],
    [new Date(NOW + 17 * MINUTE_MS).toUTCString(), 17 * MINUTE_MS],
    [new Date(NOW - MINUTE_MS).toUTCString(), MINUTE_MS],
    [String(USAGE_BACKOFF_CAP_MS / 1000), USAGE_BACKOFF_CAP_MS],
  ])("honours Retry-After %s without retrying early", async (header, delay) => {
    config.poll.usageMinutes = 5;
    const { s, fetch } = setup(header);
    await s.tick("usage");
    expect(savedBackoff()?.notBefore).toBe(NOW + delay);
    vi.setSystemTime(NOW + delay - 1);
    await s.tick("usage");
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + delay);
    await s.tick("usage");
    expect(fetch).toHaveBeenCalledTimes(2);
    await s.stop();
  });

  it("holds every Claude account until Retry-After is due", async () => {
    config.poll.usageMinutes = 5;
    config.accounts.push({ id: "claude-other", vendor: "claude", alertAt: 85, stopAt: 95 });
    const { s, fetch } = setup("120");
    await s.tick("usage");
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + 2 * MINUTE_MS - 1);
    await s.tick("usage");
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + 2 * MINUTE_MS);
    await s.tick("usage");
    expect(fetch).toHaveBeenCalledTimes(2);
    await s.stop();
  });

  it("retries a capped back-off at 30 minutes when the usage poll is four hours", async () => {
    config.poll.usageMinutes = 240;
    const { s, fetch } = setup(String(USAGE_BACKOFF_CAP_MS / 1000));
    s.start();
    await vi.advanceTimersByTimeAsync(firstTick("usage"));
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(USAGE_BACKOFF_CAP_MS - 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await s.stop();
  });

  it.each([String(1e20), "Fri, 31 Dec 9999 23:59:59 GMT"])(
    "caps Retry-After %s at 30 minutes and keeps a healthy reading as a note",
    async (header) => {
      store.addUsage(sample({ window: "7d", pct: 86 }));
      const { s } = setup(header);
      await s.tick("usage");
      expect(savedBackoff()?.notBefore).toBe(NOW + USAGE_BACKOFF_CAP_MS);
      expect(row("usage:claude-main")).toMatchObject({
        ok: true,
        error: "rate limited by Anthropic; last reading 13:00 (86% 7d); next try 13:30",
      });
      expect(row("usage:claude-main")?.error).not.toContain(TOKEN);
      await s.stop();
    },
  );

  it.each(["1e20", "-1", "1.5", "2026-10-18", "tomorrow"])(
    "falls back to doubling for invalid Retry-After %s",
    async (header) => {
      const { s } = setup(header);
      await s.tick("usage");
      expect(savedBackoff()).toEqual({ waitMs: usageMs(), notBefore: NOW + usageMs() });
      vi.setSystemTime(NOW + usageMs());
      await s.tick("usage");
      expect(savedBackoff()?.waitMs).toBe(USAGE_BACKOFF_CAP_MS);
      await s.stop();
    },
  );

  it("doubles consecutive waits up to the cap and resets after success", async () => {
    const { s, fetch, setStatus } = setup();
    await s.tick("usage");
    let calls = 1;
    let at = NOW;
    for (const wait of [
      usageMs(),
      USAGE_BACKOFF_CAP_MS,
      USAGE_BACKOFF_CAP_MS,
      USAGE_BACKOFF_CAP_MS,
      USAGE_BACKOFF_CAP_MS,
    ]) {
      at += wait;
      vi.setSystemTime(at - slackMs() - 1);
      await s.tick("usage");
      expect(fetch).toHaveBeenCalledTimes(calls);
      vi.setSystemTime(at);
      await s.tick("usage");
      expect(fetch).toHaveBeenCalledTimes(++calls);
    }
    setStatus(200);
    at += USAGE_BACKOFF_CAP_MS;
    vi.setSystemTime(at);
    await s.tick("usage");
    expect(row("usage:claude-main")).toMatchObject({ ok: true, error: null });
    expect(savedBackoff()).toBeNull();
    setStatus(429);
    at += usageMs();
    vi.setSystemTime(at);
    await s.tick("usage");
    expect(savedBackoff()).toEqual({ waitMs: usageMs(), notBefore: at + usageMs() });
    await s.stop();
  });

  it("loads shared back-off on restart even with an old reading", async () => {
    store.addUsage(sample({ at: NOW - DAY_MS }));
    const { s, fetch, c, setStatus } = setup(String(USAGE_BACKOFF_CAP_MS / 1000));
    await s.tick("usage");
    await s.stop();
    const second = createScheduler({ config, store, bus, now: Date.now, collectors: c });
    second.start();
    await vi.advanceTimersByTimeAsync(firstTick("usage"));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(savedBackoff()?.notBefore).toBe(NOW + USAGE_BACKOFF_CAP_MS);
    vi.setSystemTime(NOW + USAGE_BACKOFF_CAP_MS - 1);
    await second.tick("usage");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(savedBackoff()?.waitMs).toBe(USAGE_BACKOFF_CAP_MS);
    setStatus(200);
    vi.setSystemTime(savedBackoff()?.notBefore ?? 0);
    await second.tick("usage");
    expect(savedBackoff()).toBeNull();
    await second.stop();
  });

  it.each([
    [10, OAUTH_USAGE_SOURCE, 0],
    [30, OAUTH_USAGE_SOURCE, 1],
    [10, "transcript", 1],
  ])("at start, a %i-minute-old %s sample makes %i requests", async (minutes, source, calls) => {
    store.addUsage(sample({ at: NOW - minutes * MINUTE_MS, source }));
    const { s, fetch, c } = setup();
    s.start();
    await vi.advanceTimersByTimeAsync(firstTick("usage"));
    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(c.codex).toHaveBeenCalledTimes(1);
    if (calls === 0) {
      const notBefore = NOW - minutes * MINUTE_MS + usageMs();
      vi.setSystemTime(notBefore - slackMs() - 1);
      await s.tick("usage");
      expect(fetch).not.toHaveBeenCalled();
      vi.setSystemTime(notBefore - 1);
      await s.tick("usage");
      expect(fetch).not.toHaveBeenCalled();
      vi.setSystemTime(notBefore);
      await s.tick("usage");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    await s.stop();
  });

  it("finds a recent OAuth sample even behind a newer transcript", async () => {
    store.addUsage(sample({ at: NOW - 10 * MINUTE_MS }));
    store.addUsage(sample({ at: NOW - 5 * MINUTE_MS, source: "transcript" }));
    const { s, fetch } = setup();
    s.start();
    await vi.advanceTimersByTimeAsync(firstTick("usage"));
    expect(fetch).not.toHaveBeenCalled();
    await s.stop();
  });

  it("prefers the weekly reading even when the five-hour reading is newer", async () => {
    const last = sample({ window: "7d", at: NOW - 10 * MINUTE_MS, pct: 86 });
    store.addUsage(sample({ at: NOW }));
    store.addUsage(last);
    const { s } = setup();
    await s.tick("usage");
    expect(row("usage:claude-main")).toMatchObject({
      ok: true,
      error: "rate limited by Anthropic; last reading 12:50 (86% 7d); next try 13:30",
    });
    expect(store.latestUsage("claude-main", "7d")).toEqual(last);
    expect(row("usage:claude-main")?.error).not.toContain(TOKEN);
    await s.stop();
  });

  it("dates older readings and turns the note into a failure at the age limit", async () => {
    store.addUsage(sample({ at: NOW - USAGE_RATE_LIMIT_MAX_AGE_MS + 1 }));
    const { s, fetch } = setup(String(USAGE_BACKOFF_CAP_MS / 1000));
    await s.tick("usage");
    expect(row("usage:claude-main")).toMatchObject({
      ok: true,
      error: "rate limited by Anthropic; last reading 16 Oct 2026 13:00 (10% 5h); next try 13:30",
    });
    vi.setSystemTime(NOW + 1);
    await s.tick("usage");
    expect(row("usage:claude-main")?.ok).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    await s.stop();
  });

  it("backs off every Claude account sharing the token", async () => {
    config.accounts.push({ id: "claude-other", vendor: "claude", alertAt: 85, stopAt: 95 });
    store.addUsage(sample({ accountId: "claude-other", at: NOW - usageMs() }));
    const { s, fetch, c } = setup();
    await s.tick("usage");
    expect(row("usage:claude-main")).toMatchObject({
      ok: false,
      error: "rate limited by Anthropic; no previous reading; next try 13:30",
    });
    expect(row("usage:claude-other")).toMatchObject({
      ok: true,
      error: "rate limited by Anthropic; last reading 12:30 (10% 5h); next try 13:30",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + usageMs() - slackMs() - 1);
    await s.tick("usage");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(c.codex).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + usageMs());
    await s.tick("usage");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(savedBackoff()?.waitMs).toBe(USAGE_BACKOFF_CAP_MS);
    await s.stop();
  });

  it.each([
    [503, "HTTP 503"],
    [0, "Error"],
  ])(
    "keeps an expired back-off through a plain failure until the first success on %s",
    async (status, error) => {
      const { s, fetch, setStatus } = setup();
      await s.tick("usage");
      vi.setSystemTime(NOW + usageMs());
      await s.tick("usage");
      const due = savedBackoff()?.notBefore ?? 0;
      setStatus(status);
      for (let poll = 0; poll < 2; poll++) {
        vi.setSystemTime(due + poll * usageMs());
        await s.tick("usage");
        expect(fetch).toHaveBeenCalledTimes(3 + poll);
        expect(savedBackoff()?.notBefore).toBe(due);
        expect(row("usage:claude-main")).toMatchObject({
          ok: false,
          error: `oauth-usage: oauth usage request failed: ${error}`,
        });
        expect(row("usage:claude-main")?.error).not.toContain(TOKEN);
      }
      setStatus(429);
      vi.setSystemTime(due + 2 * usageMs());
      await s.tick("usage");
      expect(savedBackoff()?.waitMs).toBe(USAGE_BACKOFF_CAP_MS);
      await s.stop();
    },
  );
});

it("releases crew holds from a durable idle seat session after the hold", async () => {
  vi.spyOn(hud, "crew").mockReturnValue({
    rows: [
      {
        id: "crew-1",
        kind: "crew",
        role: "GUIDO",
        hudState: "idle",
        stateSince: NOW + 1,
      } as CrewRow,
    ],
    firstRunToday: null,
  });
  holdItem(store, "ask:1", "Waiting", { kind: "crew" }, "operator", NOW);
  store.setSeatSession({
    seatId: "crew-1",
    runId: null,
    cliSessionId: "session",
    state: "idle",
    reason: null,
    worktree: null,
    updatedAt: NOW - 1,
    vendor: "claude",
  });
  const s = createScheduler({ config, store, bus, now: () => NOW + 10, collectors: stubs() });
  await s.tick("ta");
  expect(holds(store)["ask:1"]?.releasedAt).toBeUndefined();
  const seat = store.seatSession("crew-1");
  if (!seat) throw new Error("missing seat session");
  store.setSeatSession({ ...seat, updatedAt: NOW + 1 });
  await s.tick("ta");
  expect(holds(store)["ask:1"]?.releasedAt).toBe(NOW + 10);
});

it("releases an expired hold from a no-client loop tick", async () => {
  vi.spyOn(hud, "crew").mockReturnValue({ rows: [], firstRunToday: null });
  holdItem(store, "ask:expired", "Waiting", { kind: "date", at: NOW }, "operator", NOW);
  const s = createScheduler({
    config,
    store,
    bus,
    now: () => NOW + 1,
    collectors: stubs(),
    hasViewClients: () => false,
  });

  await s.tick("ta");

  expect(holds(store)["ask:expired"]?.releasedAt).toBe(NOW + 1);
});

it("releases a ci hold when the stored PR reaches the state, and an item hold when the item is gone", async () => {
  vi.spyOn(hud, "crew").mockReturnValue({ rows: [], firstRunToday: null });
  const waiting = new Set(["note:other"]);
  vi.spyOn(hud, "attentionItems").mockImplementation(
    () => [...waiting].map((key) => ({ key })) as ReturnType<typeof hud.attentionItems>,
  );
  holdItem(store, "ask:1", "Waiting", { kind: "ci", pr: "r1#5", state: "passing" }, "FLIGHT", NOW);
  holdItem(store, "ask:2", "Waiting", { kind: "item", key: "note:other" }, "FLIGHT", NOW);
  const pr = (ci: "pending" | "passing"): PullRequestView =>
    ({
      repoId: "r1",
      number: 5,
      title: "t",
      url: "u",
      branch: "b",
      ticket: null,
      state: "open",
      isDraft: false,
      review: null,
      ci,
      createdAt: NOW,
      updatedAt: NOW,
      mergedAt: null,
      headSha: null,
      mergeable: null,
    }) as PullRequestView;
  store.replacePullRequests("r1", [pr("pending")], NOW);
  const s = createScheduler({ config, store, bus, now: () => NOW + 10, collectors: stubs() });
  await s.tick("ta");
  expect(holds(store)["ask:1"]?.releasedAt).toBeUndefined();
  expect(holds(store)["ask:2"]?.releasedAt).toBeUndefined();
  store.replacePullRequests("r1", [pr("passing")], NOW + 5);
  waiting.clear();
  await s.tick("ta");
  expect(holds(store)["ask:1"]?.releasedAt).toBe(NOW + 10);
  expect(holds(store)["ask:2"]?.releasedAt).toBe(NOW + 10);
});

it("emits attention at the earliest triage deadline and cancels the timer on stop", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(hud, "crew").mockReturnValue({ rows: [], firstRunToday: null });
  vi.spyOn(hud, "attentionItems").mockImplementation(
    (_config, _store, at) =>
      [
        {
          key: "deadline",
          triageDueAt: NOW + 2000,
          flightTriage: at < NOW + 2000 ? "waiting" : "missed",
        },
      ] as ReturnType<typeof hud.attentionItems>,
  );
  const s = createScheduler({ config, store, bus, now: () => Date.now(), collectors: stubs() });
  s.start();
  await vi.advanceTimersByTimeAsync(EMIT_COALESCE_MS);
  topics.length = 0;
  await vi.advanceTimersByTimeAsync(2000 - EMIT_COALESCE_MS);
  expect(topics).toContain("attention");
  await s.stop();
  topics.length = 0;
  await vi.advanceTimersByTimeAsync(1000);
  expect(topics).toEqual([]);
});

describe("quiet loop ticks", () => {
  const quiet = (hasViewClients: () => boolean) =>
    createScheduler({
      config,
      store,
      bus,
      now: () => clock,
      collectors: stubs(),
      hasViewClients,
    });
  let clock = NOW;
  beforeEach(() => {
    clock = NOW;
  });

  it.each([false, true])(
    "repeats no ack or hold sweep within a minute while nothing was written (browser: %s)",
    async (viewed) => {
      const crew = vi.spyOn(hud, "crew");
      const attention = vi.spyOn(hud, "attentionItems");
      const s = quiet(() => viewed);
      for (const job of ["ta", "studio", "ta", "studio"] as const) await s.tick(job);
      const reads = crew.mock.calls.length + attention.mock.calls.length;
      clock = NOW + 15_000;
      await s.tick("studio");
      clock = NOW + 30_000;
      await s.tick("ta");
      expect(crew.mock.calls.length + attention.mock.calls.length).toBe(reads);
      clock = NOW + 61_000;
      await s.tick("ta");
      expect(crew.mock.calls.length + attention.mock.calls.length).toBeGreaterThan(reads);
    },
  );

  it("reads the crew for a running agent at most once a minute while its inputs are unchanged", async () => {
    const row = { id: "shop-app-ta", kind: "loop", loopKind: "ta-loop", hudState: "running" };
    const reads = vi
      .spyOn(hud, "crew")
      .mockReturnValue({ rows: [row] as unknown as CrewRow[], firstRunToday: null });
    const debug: string[] = [];
    const s = createScheduler({
      config,
      store,
      bus,
      now: () => clock,
      collectors: stubs(),
      hasViewClients: () => false,
      debug: (line) => debug.push(line),
    });
    for (const job of ["ta", "studio", "ta", "studio"] as const) await s.tick(job);
    const settled = reads.mock.calls.length;
    for (const offset of [15_000, 30_000, 45_000]) {
      clock = NOW + offset;
      await s.tick("ta");
    }
    expect(reads.mock.calls.length).toBe(settled);
    clock = NOW + 61_000;
    await s.tick("ta");
    expect(reads.mock.calls.length).toBeGreaterThan(settled);
    expect(debug.some((line) => line.includes("shop-app-ta is running"))).toBe(true);
  });

  it("sweeps again at once after a write, and when a date hold comes due", async () => {
    const attention = vi.spyOn(hud, "attentionItems");
    const s = quiet(() => false);
    await s.tick("ta");
    await s.tick("ta");
    const quietReads = attention.mock.calls.length;
    holdItem(store, "ask:soon", "Waiting", { kind: "date", at: NOW + 20_000 }, "operator", NOW);
    clock = NOW + 15_000;
    await s.tick("ta");
    expect(holds(store)["ask:soon"]?.releasedAt).toBeUndefined();
    clock = NOW + 20_000;
    await s.tick("ta");
    expect(holds(store)["ask:soon"]?.releasedAt).toBe(NOW + 20_000);
    expect(attention.mock.calls.length).toBeGreaterThanOrEqual(quietReads);
  });
});

describe("triage look", () => {
  it("reads attention again only when the store, config or FLIGHT changed, or a minute passed", async () => {
    vi.useFakeTimers();
    let clock = NOW;
    const attention = vi.spyOn(hud, "attentionItems");
    const s = createScheduler({ config, store, bus, now: () => clock, collectors: stubs() });
    try {
      s.start();
      await vi.advanceTimersByTimeAsync(3_000);
      bus.emit("attention"); // one look at the settled store
      const settled = attention.mock.calls.length;
      clock += 5_000;
      bus.emit("attention");
      bus.emit("boards");
      expect(attention.mock.calls.length).toBe(settled);
      store.setSetting("triage-test", "x");
      bus.emit("attention");
      const written = attention.mock.calls.length;
      expect(written).toBeGreaterThan(settled);
      bus.emit("config");
      expect(attention.mock.calls.length).toBeGreaterThan(written);
      const configured = attention.mock.calls.length;
      clock += 61_000;
      bus.emit("attention");
      expect(attention.mock.calls.length).toBeGreaterThan(configured);
    } finally {
      await s.stop();
      vi.useRealTimers();
    }
  });
});

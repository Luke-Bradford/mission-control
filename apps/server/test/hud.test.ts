import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ATTENTION_LABEL,
  auditRepeatNoteKey,
  type BoardItem,
  COMMS_CAPCOM,
  COMMS_CAPCOM_ESCALATION_MS,
  COMMS_FLIGHT_ESCALATION_MS,
  COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT,
  DEFAULT_PROFILES,
  driverStopKey,
  type Escalation,
  FLIGHT_DOWN_NOTE_KEY,
  FLIGHT_NOT_TRIAGING_KEY,
  FLIGHT_NOTE_KEY,
  FLIGHT_OFF_GRACE_MS,
  FLIGHT_RUNAWAY_AUTO_LIFT_MS,
  FLIGHT_RUNAWAY_LIFTED_SETTING,
  FLIGHT_RUNAWAY_SETTING,
  FLIGHT_TRIAGE_WAIT_MS,
  NEW_LOOP,
  needsYouAlert,
  needsYouItems,
  type Profile,
  type PullRequestView,
  QUEUE_REORDER_ITEM_PREFIX,
  type Run,
  type RunDigest,
  type RunLoop,
  runawayTriageDetail,
  type SeatSessionRow,
  type TestLockState,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { protectedDecisionItem } from "../src/attention/holds.ts";
import { CLI_AUTO_NOTE_PREFIX } from "../src/cli/auto.ts";
import { CLI_NOTE_KEY, CLI_UPGRADE_NOTE_KEY } from "../src/cli/update.ts";
import type { CcConfig } from "../src/config.ts";
import { flightTriageItems, operatorItems } from "../src/flight/state.ts";
import {
  agentViews,
  attentionItems,
  crew,
  FLIGHT_ASKED_AGAIN,
  flightNotTriagingDueAt,
  HUB_STOP_KEYS,
  hubAlert,
  isOperatorCall,
  markHubStarted,
  NO_LOCK,
  NOTE_KEY,
  pinned,
  stalledText,
  stateInputs,
} from "../src/hud/hud.ts";
import { INSTRUCTION_FOCUS_NOTE_PREFIX } from "../src/instructions/notices.ts";
import { PREFIX as QUEUE_REORDER_PREFIX } from "../src/queue/queue-reorder.ts";
import { clearLeftovers } from "../src/repo/leftovers.ts";
import { foldTranscript } from "../src/run/streamjson.ts";
import { Store } from "../src/store.ts";
import {
  FILE_SERVICE_RUNAWAY_KEY,
  MACHINE_CAPACITY_KEY,
} from "../src/telemetry/machine-capacity.ts";
import {
  HUB_UPDATE_HELD_KEY,
  HUB_UPDATE_HELD_SINCE,
  HUB_UPDATE_PERSON_KEY,
} from "../src/update.ts";
import { defined } from "./defined.ts";

// 13:00 BST in London: local midnight is 2026-10-16T23:00Z.
const NOW = Date.parse("2026-10-17T12:00:00Z");
const MIN = 60_000;
/** A complete brief's options: the Needs you entry check wants 2 to 4 (#1543). */
const TWO_OPTIONS = [
  { label: "Yes", answer: "Go ahead." },
  { label: "No", answer: "Do not." },
];
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let dir: string;
let store: Store;
let config: CcConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-hud-"));
  mkdirSync(join(dir, "ta"));
  store = new Store(join(dir, "mc.sqlite"));
  config = {
    operator: { id: "operator", timezone: "Europe/London" },
    accounts: [{ id: "claude-main", vendor: "claude", alertAt: 85, stopAt: 95 }],
    repos: [
      { id: "shop-app", github: "o/shop-app", project: 2, statusMap: {}, autonomy: "draft" },
      { id: "site-builder", github: "o/ae", project: 3, statusMap: {}, autonomy: "draft" },
    ],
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
        repoId: "site-builder",
        kind: "studio-loop",
        accountId: "claude-main",
        stateDir: join(dir, "st"),
        logsDir: join(dir, "st-logs"),
        worktree: join(dir, "wt2"),
        launchdLabel: "y",
      },
      {
        id: "shop-app-2",
        repoId: "shop-app",
        kind: "studio-loop",
        accountId: "claude-main",
        stateDir: join(dir, "st2"),
        logsDir: join(dir, "st2-logs"),
        worktree: join(dir, "wt3"),
        launchdLabel: "z",
      },
    ],
    poll: { usageMinutes: 30, githubSeconds: 60 },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const run = (over: Partial<Run>): Run => ({
  id: "r1",
  agentId: "shop-app-ta",
  repoId: "shop-app",
  seq: 1,
  startedAt: NOW - HOUR,
  endedAt: null,
  status: "running",
  sessionId: null,
  model: "claude-opus-5-5",
  branch: null,
  ticket: null,
  costUsd: null,
  tokens: null,
  transcriptPath: "",
  prs: [],
  summary: null,
  ...over,
});

const digest = (over: Partial<RunDigest> = {}): RunDigest => ({
  toolCalls: 1,
  turns: 1,
  lastEventAt: NOW - MIN,
  model: "claude-opus-5-5",
  contextTokens: 100,
  contextWindow: null,
  liveTool: null,
  tools: {},
  subagents: [],
  minuteTokens: [],
  turnUsage: [],
  background: [],
  compactions: 0,
  ...over,
});

const boardItem = (over: Partial<BoardItem>): BoardItem => ({
  repoId: "shop-app",
  issueNumber: 42,
  title: "Fix the fence",
  status: "In progress",
  state: "in progress",
  labels: [],
  priority: null,
  updatedAt: NOW,
  url: "https://github.com/o/shop-app/issues/42",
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
  ...over,
});

const escalation = (over: Partial<Escalation>): Escalation => ({
  id: "shop-app#9",
  repoId: "shop-app",
  issueNumber: 9,
  title: "[operator-decision] pick one",
  kind: "operator-decision",
  source: "title",
  openedAt: NOW - DAY,
  url: "https://github.com/o/shop-app/issues/9",
  question: null,
  ...over,
});

/** A transcript file whose mtime is `ageMs` before NOW. */
function transcript(name: string, lines: string[], ageMs: number): string {
  const path = join(dir, name);
  writeFileSync(path, `${lines.join("\n")}\n`);
  const t = (NOW - ageMs) / 1000;
  utimesSync(path, t, t);
  return path;
}

/** Records a collector status as if written at `at`. */
function statusAt(at: number, collector: string, ok: boolean, error: string | null) {
  vi.spyOn(Date, "now").mockReturnValue(at);
  store.setStatus(collector, ok, error);
  vi.restoreAllMocks();
}

const rowOf = (id: string) => crew(config, store, NOW).rows.find((r) => r.id === id);

describe("crew", () => {
  it("a loop with no runs: run, digest and context null, idle, and no attention item", () => {
    const c = crew(config, store, NOW);
    expect(c.rows.map((r) => [r.id, r.index])).toEqual([
      ["shop-app-ta", 0],
      ["studio-builder", 1],
      ["shop-app-2", 2],
    ]);
    expect(c.rows[0]).toEqual({
      id: "shop-app-ta",
      repoId: "shop-app",
      index: 0,
      hudState: "idle",
      stateSince: 0,
      events: [],
      accountId: "claude-main",
      kind: "loop",
      role: null,
      mode: null,
      area: [],
      model: null,
      sessionId: null,
      cli: { version: null, effort: null },
      review: null,
      reviewing: null,
      loopKind: "ta-loop",
      paused: false,
      note: null,
      stop: null,
      sourceError: null,
      ticket: null,
      ticketTitle: null,
      loop: null,
      offSeatRuns: [],
      queue: [],
      queuedMessages: 0,
      run: null,
      work: null,
      prs: [],
      summary: null,
      digest: null,
      contextWindow: null,
      lastOutputAt: null,
    });
    expect(c.firstRunToday).toBeNull();
    expect(attentionItems(config, store, NOW)).toEqual([]);
  });

  it("carries the latest run, its ticket's board title and its digest", () => {
    store.upsertRun(
      run({ id: "r0", seq: 1, startedAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR, status: "ok" }),
    );
    store.upsertRun(
      run({
        id: "r1",
        seq: 2,
        startedAt: NOW - HOUR,
        endedAt: NOW - 30 * MIN,
        status: "ok",
        branch: "fix/42-fence",
        ticket: "shop-app#42",
        tokens: { input: 1, output: 2, cacheRead: 3, cacheCreate: 4 },
        costUsd: 1.5,
      }),
    );
    store.replaceBoard("shop-app", [boardItem({}), boardItem({ issueNumber: 43, title: "other" })]);
    const d = digest({ contextWindow: 1_000_000 });
    store.setDigest("r1", d);
    const row = rowOf("shop-app-ta");
    expect(row).toMatchObject({
      hudState: "idle",
      stateSince: NOW - 30 * MIN,
      ticket: "shop-app#42",
      ticketTitle: "Fix the fence",
      run: {
        id: "r1",
        seq: 2,
        startedAt: NOW - HOUR,
        endedAt: NOW - 30 * MIN,
        status: "ok",
        model: "claude-opus-5-5",
        branch: "fix/42-fence",
        tokens: { input: 1, output: 2, cacheRead: 3, cacheCreate: 4 },
        costUsd: 1.5,
      },
      digest: d,
      contextWindow: 1_000_000,
      lastOutputAt: NOW - MIN,
    });
    // The run summary carries no transcript path.
    expect(Object.keys(row?.run ?? {}).sort()).toEqual(
      [
        "id",
        "seq",
        "startedAt",
        "endedAt",
        "status",
        "model",
        "branch",
        "tokens",
        "costUsd",
        "costEstimateUsd",
      ].sort(),
    );
  });

  it("ticketTitle is null when the ticket has no board row", () => {
    store.upsertRun(run({ ticket: "shop-app#99", status: "ok", endedAt: NOW - MIN }));
    store.replaceBoard("shop-app", [boardItem({})]);
    expect(rowOf("shop-app-ta")).toMatchObject({ ticket: "shop-app#99", ticketTitle: null });
  });

  it("ticketTitle falls back to the title the run began with, but only for the run's own ticket", () => {
    store.upsertRun(
      run({ ticket: "shop-app#99", ticketTitle: "Fence it", status: "ok", endedAt: NOW - MIN }),
    );
    expect(rowOf("shop-app-ta")).toMatchObject({ ticket: "shop-app#99", ticketTitle: "Fence it" });
    // A run with no ticket of its own takes its PR's; the stored title is not that ticket's.
    store.upsertRun(
      run({
        id: "r2",
        seq: 2,
        startedAt: NOW - 30 * MIN,
        ticket: null,
        ticketTitle: "Fence it",
        prs: [{ repo: "o/shop-app", number: 7 }],
        status: "ok",
        endedAt: NOW - MIN,
      }),
    );
    store.replacePullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 7,
          title: "spec",
          url: "https://github.com/o/shop-app/pull/7",
          branch: "docs/42-spec",
          ticket: "shop-app#42",
          state: "open",
          isDraft: true,
          review: null,
          ci: null,
          createdAt: 1,
          updatedAt: 1,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      0,
    );
    expect(rowOf("shop-app-ta")).toMatchObject({ ticket: "shop-app#42", ticketTitle: null });
  });

  it("contextWindow falls back to the newest earlier run's digest that has one, else null", () => {
    store.upsertRun(run({ id: "r0", seq: 1, startedAt: NOW - 5 * HOUR, status: "ok" }));
    store.upsertRun(run({ id: "r1", seq: 2, startedAt: NOW - 4 * HOUR, status: "ok" }));
    store.upsertRun(run({ id: "r2", seq: 3, startedAt: NOW - 3 * HOUR, status: "ok" }));
    store.upsertRun(run({ id: "r3", seq: 4, startedAt: NOW - 10 * MIN }));
    expect(rowOf("shop-app-ta")?.contextWindow).toBeNull();
    store.setDigest("r0", digest({ contextWindow: 1_000_000 }));
    store.setDigest("r1", digest({ contextWindow: 200_000 }));
    store.setDigest("r2", digest({ contextWindow: null }));
    store.setDigest("r3", digest({ contextWindow: null }));
    const readDigests = vi.spyOn(store, "digests");
    const row = rowOf("shop-app-ta");
    expect(readDigests).toHaveBeenLastCalledWith(["r3"]);
    expect(row?.digest?.contextWindow).toBeNull();
    expect(row?.contextWindow).toBe(200_000);
  });

  it("a paused ta-loop with no running run is parked", () => {
    writeFileSync(join(dir, "ta", "PAUSE"), "");
    expect(rowOf("shop-app-ta")).toMatchObject({ hudState: "parked", paused: true });
  });

  it("an open title-marker escalation of any kind on the loop's repo blocks it", () => {
    store.replaceEscalations("shop-app", [escalation({ kind: "loop-blocked" })]);
    store.replaceEscalations("site-builder", [
      escalation({ id: "ae#2", repoId: "site-builder", kind: "mvp-ready" }),
    ]);
    expect(rowOf("shop-app-ta")?.hudState).toBe("blocked");
    expect(rowOf("studio-builder")?.hudState).toBe("blocked");
  });

  it("a label-only escalation is listed in Needs you but never changes a loop's state", () => {
    store.replaceEscalations("shop-app", [
      escalation({ title: "needs a design", kind: "operator-decision", source: "label" }),
    ]);
    store.replaceEscalations("site-builder", [
      escalation({
        id: "ae#3",
        repoId: "site-builder",
        title: "triaged design",
        kind: "autonomy-question",
        source: "label",
      }),
    ]);
    expect(rowOf("shop-app-ta")?.hudState).toBe("idle");
    expect(rowOf("studio-builder")?.hudState).toBe("idle");
    expect(attentionItems(config, store, NOW).filter((i) => i.escalationId !== null)).toHaveLength(
      2,
    );
  });

  it("carries a studio loop's note", () => {
    store.setStatus("studio-loop:studio-builder:note", true, "stopped: quota");
    expect(rowOf("studio-builder")?.note).toBe("stopped: quota");
  });

  it("carries a TA loop's note (launchd job missing)", () => {
    store.setStatus("ta-loop:shop-app-ta:note", true, "launchd job missing: x");
    expect(rowOf("shop-app-ta")?.note).toBe("launchd job missing: x");
  });

  it("a studio loop whose driver stopped is stopped, with its stop; a paused or running one is not", () => {
    const stop = {
      reason: "7-day quota utilization 88% >= QUOTA_STOP_PCT=80% -- refusing to fire",
      at: NOW - HOUR,
      quota: { usedPct: 88, stopPct: 80 },
      resumesAt: NOW + 5 * HOUR,
    };
    expect(rowOf("studio-builder")).toMatchObject({ hudState: "idle", stop: null });
    store.setSetting(driverStopKey("studio-builder"), JSON.stringify(stop));
    expect(rowOf("studio-builder")).toMatchObject({ hudState: "stopped", stop });
    // Not a Needs-you item.
    expect(
      attentionItems(config, store, NOW).filter((i) => i.agentId === "studio-builder"),
    ).toEqual([]);
    // A garbled value is no stop.
    store.setSetting(driverStopKey("studio-builder"), "{nope");
    expect(rowOf("studio-builder")).toMatchObject({ hudState: "idle", stop: null });
  });

  // Review Focus 3: heartbeats move the file mtime, not the newest event.
  it("a working run whose transcript grew a minute ago is running, though its newest event is 15 min old", () => {
    const path = transcript("t.log", ['{"type":"tool_progress"}'], MIN);
    store.upsertRun(run({ transcriptPath: path }));
    store.setDigest("r1", digest({ lastEventAt: NOW - 15 * MIN }));
    expect(rowOf("shop-app-ta")).toMatchObject({ hudState: "running", lastOutputAt: NOW - MIN });
  });

  it("a working run whose transcript has not grown for 11 min is stalled", () => {
    const path = transcript("t.log", ['{"type":"tool_progress"}'], 11 * MIN);
    store.upsertRun(run({ transcriptPath: path }));
    store.setDigest("r1", digest({ lastEventAt: NOW - 15 * MIN }));
    expect(rowOf("shop-app-ta")).toMatchObject({
      hudState: "stalled",
      lastOutputAt: NOW - 11 * MIN,
    });
  });

  it("a stalled loop's stateSince is when the stall began, not the run start", () => {
    const path = transcript("t.log", ['{"type":"tool_progress"}'], 15 * MIN);
    store.upsertRun(run({ transcriptPath: path, startedAt: NOW - 2 * HOUR }));
    store.setDigest("r1", digest({ lastEventAt: NOW - 15 * MIN }));
    expect(rowOf("shop-app-ta")).toMatchObject({ hudState: "stalled", stateSince: NOW - 5 * MIN });
  });

  it("a running loop keeps its run start as stateSince", () => {
    store.upsertRun(run({ startedAt: NOW - 2 * HOUR }));
    store.setDigest("r1", digest({ lastEventAt: NOW - MIN }));
    expect(rowOf("shop-app-ta")).toMatchObject({ hudState: "running", stateSince: NOW - 2 * HOUR });
  });

  // Review Focus 3 Decision: a printed result, then silence on a background shell, is a stall.
  it("a running run whose transcript ends in a result line and has not grown for 11 min is stalled", () => {
    const at = new Date(NOW - 12 * MIN).toISOString();
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "m" }),
      JSON.stringify({
        type: "assistant",
        message: { id: "m1", content: [{ type: "text", text: "done" }] },
        parent_tool_use_id: null,
        timestamp: at,
      }),
      JSON.stringify({ type: "result", total_cost_usd: 1, is_error: false }),
    ];
    const path = transcript("t.log", lines, 11 * MIN);
    store.upsertRun(run({ transcriptPath: path }));
    store.setDigest("r1", foldTranscript(null, lines, NOW - 11 * MIN).digest);
    expect(rowOf("shop-app-ta")).toMatchObject({
      hudState: "stalled",
      lastOutputAt: NOW - 11 * MIN,
    });
  });

  // Ruling R21 (run #28): a result line, then a background shell the run waits on.
  it("a run waiting on a background task after its result is running for up to 60 min of quiet", () => {
    const at = new Date(NOW - 70 * MIN).toISOString();
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "m" }),
      JSON.stringify({
        type: "system",
        subtype: "task_started",
        task_id: "b1",
        task_type: "local_bash",
        is_backgrounded: true,
        description: "Run the full suite",
      }),
      JSON.stringify({
        type: "assistant",
        message: { id: "m1", content: [{ type: "text", text: "waiting on the suite" }] },
        parent_tool_use_id: null,
        timestamp: at,
      }),
      JSON.stringify({ type: "result", total_cost_usd: 1, is_error: false }),
    ];
    store.upsertRun(run({ seq: 28 }));
    store.setDigest("r1", foldTranscript(null, lines, NOW - 35 * MIN).digest);
    store.upsertRun(run({ seq: 28, transcriptPath: transcript("t.log", lines, 35 * MIN) }));
    expect(rowOf("shop-app-ta")).toMatchObject({
      hudState: "running",
      lastOutputAt: NOW - 35 * MIN,
    });
    expect(attentionItems(config, store, NOW)).toEqual([]);
    store.upsertRun(run({ seq: 28, transcriptPath: transcript("t.log", lines, 61 * MIN) }));
    // 61 min silent against the 60 min limit: the stall began a minute ago.
    expect(rowOf("shop-app-ta")).toMatchObject({
      hudState: "stalled",
      lastOutputAt: NOW - 61 * MIN,
      stateSince: NOW - MIN,
    });
    // Once the task closes, the ordinary 10-minute rule applies again.
    const closed = [
      ...lines,
      JSON.stringify({
        type: "system",
        subtype: "task_notification",
        task_id: "b1",
        status: "completed",
      }),
    ];
    store.setDigest("r1", foldTranscript(null, closed, NOW - 35 * MIN).digest);
    store.upsertRun(run({ seq: 28, transcriptPath: transcript("t.log", closed, 35 * MIN) }));
    expect(rowOf("shop-app-ta")?.hudState).toBe("stalled");
  });

  it("reads a persisted digest without the background field as none", () => {
    const { background: _, ...old } = digest({ lastEventAt: NOW - 35 * MIN });
    store.upsertRun(run({ transcriptPath: transcript("t.log", ["{}"], 35 * MIN) }));
    store.setDigest("r1", old as RunDigest);
    expect(rowOf("shop-app-ta")).toMatchObject({ hudState: "stalled", digest: { background: [] } });
  });

  // Review Focus 4
  it("firstRunToday uses the operator's local midnight: 23:50 yesterday is ignored, 00:10 today wins", () => {
    store.upsertRun(run({ id: "y", startedAt: Date.parse("2026-10-16T22:50:00Z") }));
    store.upsertRun(
      run({
        id: "t2",
        agentId: "studio-builder",
        repoId: "site-builder",
        startedAt: Date.parse("2026-10-17T08:00:00Z"),
        endedAt: Date.parse("2026-10-17T09:00:00Z"),
        status: "ok",
      }),
    );
    store.upsertRun(
      run({
        id: "t1",
        agentId: "shop-app-2",
        startedAt: Date.parse("2026-10-16T23:10:00Z"),
        endedAt: Date.parse("2026-10-16T23:40:00Z"),
        status: "ok",
      }),
    );
    expect(crew(config, store, NOW).firstRunToday).toBe(Date.parse("2026-10-16T23:10:00Z"));
  });

  it("firstRunToday ignores runs of agents that are not configured", () => {
    store.upsertRun(run({ id: "x", agentId: "gone", startedAt: NOW - HOUR }));
    expect(crew(config, store, NOW).firstRunToday).toBeNull();
  });
});

describe("attention items", () => {
  it("lists escalations of every produced kind, a stalled and an error loop, sorted by kind then time", () => {
    store.replaceEscalations("shop-app", [
      escalation({
        id: "shop-app#1",
        issueNumber: 1,
        title: "[operator-decision] a",
        openedAt: NOW - 2 * HOUR,
      }),
      escalation({
        id: "shop-app#2",
        issueNumber: 2,
        title: "[mvp-ready] b",
        kind: "mvp-ready",
        openedAt: NOW - 5 * HOUR,
        url: "https://github.com/o/shop-app/issues/2",
      }),
      escalation({
        id: "shop-app#3",
        issueNumber: 3,
        title: "[loop-blocked] c",
        kind: "loop-blocked",
        openedAt: NOW - 9 * HOUR,
      }),
      escalation({
        id: "shop-app#4",
        issueNumber: 4,
        title: "label only",
        source: "label",
        openedAt: NOW - 3 * HOUR,
      }),
      escalation({
        id: "shop-app#5",
        issueNumber: 5,
        title: "autonomy q",
        kind: "autonomy-question",
        source: "label",
        openedAt: NOW - 4 * HOUR,
      }),
    ]);
    store.replaceEscalations("other", [
      escalation({ id: "other#1", repoId: "other", issueNumber: 1, title: "no loop here" }),
    ]);
    // shop-app-ta stalled on run r7 in Bash.
    const path = transcript("t.log", ["{}"], 20 * MIN);
    store.upsertRun(run({ id: "r7", transcriptPath: path }));
    store.setDigest(
      "r7",
      digest({
        lastEventAt: NOW - 25 * MIN,
        liveTool: {
          name: "Bash",
          since: NOW - 30 * MIN,
          detail: "until [ -s out ]; do sleep 5; done",
          command: "until [ -s out ]; do sleep 5; done",
        },
      }),
    );
    // studio-builder's collector failing, never having succeeded.
    statusAt(NOW - 5 * MIN, "studio-loop:studio-builder", false, "logs dir missing");

    const items = attentionItems(config, store, NOW);
    expect(items.map((i) => [i.kind, i.key])).toEqual([
      ["stalled", `stall:shop-app-ta:r7:${NOW - 20 * MIN}`],
      ["error", "error:studio-builder:never"],
      ["decision", "esc:other#1"],
      ["decision", "esc:shop-app#5"],
      ["decision", "esc:shop-app#1"],
      ["approval", "esc:shop-app#2"],
      ["question", "esc:shop-app#4"],
      ["parked", "esc:shop-app#3"],
    ]);
    expect(items[0]).toEqual({
      key: `stall:shop-app-ta:r7:${NOW - 20 * MIN}`,
      kind: "stalled",
      agentId: "shop-app-ta",
      repoId: "shop-app",
      text: "No output · in Bash for 30m: until [ -s out ]; do sleep 5; done · transcript last written 20m ago",
      tool: "Bash",
      at: NOW - 20 * MIN,
      url: null,
      escalationId: null,
      ticket: null,
      owner: "loop",
      acked: false,
    });
    expect(items[1]).toEqual({
      key: "error:studio-builder:never",
      kind: "error",
      agentId: "studio-builder",
      repoId: "site-builder",
      text: "logs dir missing",
      tool: null,
      at: NOW - 5 * MIN,
      url: null,
      escalationId: null,
      ticket: null,
      owner: "loop",
      acked: false,
    });
    // The first loop on the escalation's repo; none for a repo without a loop.
    expect(items.find((i) => i.key === "esc:shop-app#2")).toEqual({
      key: "esc:shop-app#2",
      kind: "approval",
      agentId: "shop-app-ta",
      repoId: "shop-app",
      text: "[mvp-ready] b",
      tool: null,
      at: NOW - 5 * HOUR,
      url: "https://github.com/o/shop-app/issues/2",
      escalationId: "shop-app#2",
      ticket: "shop-app#2",
      owner: "operator",
      acked: false,
    });
    expect(items.find((i) => i.key === "esc:other#1")?.agentId).toBeNull();
  });

  it("a stall with no live tool has tool null", () => {
    const path = transcript("t.log", ["{}"], 20 * MIN);
    store.upsertRun(run({ transcriptPath: path }));
    store.setDigest("r1", digest({ lastEventAt: NOW - 20 * MIN }));
    expect(attentionItems(config, store, NOW)[0]).toMatchObject({ kind: "stalled", tool: null });
  });

  it("a failing collector that stored no text is an error item reading 'collector failed'", () => {
    statusAt(NOW - 5 * MIN, "ta-loop:shop-app-ta", false, null);
    expect(attentionItems(config, store, NOW)).toEqual([
      expect.objectContaining({ kind: "error", agentId: "shop-app-ta", text: "collector failed" }),
    ]);
  });

  it("a loop that has never succeeded keeps its first failure's time, so a read stays read", () => {
    const c = "ta-loop:shop-app-ta";
    statusAt(NOW - 30 * MIN, c, false, "boom");
    store.ack(["error:shop-app-ta:never"], NOW - 29 * MIN);
    statusAt(NOW - 10 * MIN, c, false, "boom");
    expect(attentionItems(config, store, NOW)).toEqual([
      expect.objectContaining({ key: "error:shop-app-ta:never", at: NOW - 30 * MIN, acked: true }),
    ]);
  });

  it("a rebrief with the same ask stays read; a changed ask is unread again", () => {
    store.raiseNote({
      key: "blocked:y",
      kind: "blocked",
      runId: null,
      seatId: null,
      repoId: null,
      text: "parked",
      at: NOW - 30 * MIN,
    });
    const brief = (ask: string, at: number) =>
      store.addBrief({
        key: "note:blocked:y",
        context: "The crew asked a question and waits for your answer.",
        ask,
        recommendation: "r",
        options: [],
        basis: "b",
        at,
        for: "operator",
      });
    brief("Unpark it?", NOW - 20 * MIN);
    store.ack(["note:blocked:y"], NOW - 15 * MIN);
    brief("Unpark it?", NOW - 10 * MIN);
    const item = () => attentionItems(config, store, NOW).find((i) => i.key === "note:blocked:y");
    expect(item()).toMatchObject({ acked: true, brief: { askAt: NOW - 20 * MIN } });
    brief("End the run instead?", NOW - 5 * MIN);
    expect(item()).toMatchObject({ acked: false, brief: { at: NOW - 5 * MIN } });
    expect(item()?.brief).not.toHaveProperty("askAt");
  });

  it("an ack covers the item as read: a re-raised note is unread again", () => {
    const raise = (at: number) =>
      store.raiseNote({
        key: "blocked:x",
        kind: "blocked",
        runId: null,
        seatId: null,
        repoId: null,
        text: "parked",
        at,
      });
    raise(NOW - 20 * MIN);
    store.ack(["note:blocked:x"], NOW - 10 * MIN);
    expect(attentionItems(config, store, NOW)[0]).toMatchObject({ acked: true });
    store.clearNote("blocked:x", NOW - 5 * MIN);
    raise(NOW - 2 * MIN);
    expect(attentionItems(config, store, NOW)[0]).toMatchObject({ acked: false });
  });

  it("an error that recovers and fails again is a new key, timed at its last success", () => {
    const c = "ta-loop:shop-app-ta";
    statusAt(NOW - 30 * MIN, c, false, "boom");
    expect(attentionItems(config, store, NOW).map((i) => [i.key, i.at])).toEqual([
      ["error:shop-app-ta:never", NOW - 30 * MIN],
    ]);
    store.ack(["error:shop-app-ta:never"], NOW - 29 * MIN);
    statusAt(NOW - 20 * MIN, c, true, null);
    expect(attentionItems(config, store, NOW)).toEqual([]);
    statusAt(NOW - 10 * MIN, c, false, "boom again");
    expect(attentionItems(config, store, NOW)).toEqual([
      expect.objectContaining({
        key: `error:shop-app-ta:${NOW - 20 * MIN}`,
        at: NOW - 20 * MIN,
        text: "boom again",
        acked: false,
      }),
    ]);
  });

  // Review Focus 5
  it("an acked stall stays acked; a new stall on another run is not", () => {
    const path = transcript("t.log", ["{}"], 20 * MIN);
    const key = (runId: string) => `stall:shop-app-ta:${runId}:${NOW - 20 * MIN}`;
    store.upsertRun(run({ id: "r1", transcriptPath: path }));
    store.ack([key("r1")], NOW - MIN);
    expect(attentionItems(config, store, NOW)[0]).toMatchObject({ key: key("r1"), acked: true });
    store.upsertRun(run({ id: "r2", seq: 2, startedAt: NOW - 30 * MIN, transcriptPath: path }));
    expect(attentionItems(config, store, NOW)[0]).toMatchObject({ key: key("r2"), acked: false });
  });

  it("a second stall in the same run is a new key: ack, recover, stall again pulses again", () => {
    store.upsertRun(run({ transcriptPath: transcript("t.log", ["{}"], 20 * MIN) }));
    const first = attentionItems(config, store, NOW)[0];
    expect(first).toMatchObject({ key: `stall:shop-app-ta:r1:${NOW - 20 * MIN}`, acked: false });
    store.ack([first?.key ?? ""], NOW - MIN);
    expect(attentionItems(config, store, NOW)[0]?.acked).toBe(true);
    // The transcript grows again (recovered), then goes quiet for 12 minutes.
    store.upsertRun(run({ transcriptPath: transcript("t.log", ["{}", "{}"], MIN) }));
    expect(attentionItems(config, store, NOW)).toEqual([]);
    store.upsertRun(run({ transcriptPath: transcript("t.log", ["{}", "{}"], 12 * MIN) }));
    expect(attentionItems(config, store, NOW)[0]).toMatchObject({
      key: `stall:shop-app-ta:r1:${NOW - 12 * MIN}`,
      kind: "stalled",
      acked: false,
    });
  });
});

describe("stalledText (#2458)", () => {
  const live = { name: "Bash", since: NOW - 42 * MIN, command: "until [ -s f ]; do sleep 5; done" };
  it("names the open call, its command, how long it has run and the last transcript write", () => {
    const d = digest({ liveTool: live });
    expect(stalledText(d, NOW, NOW - 41 * MIN)).toBe(
      "No output · in Bash for 42m: until [ -s f ]; do sleep 5; done · transcript last written 41m ago",
    );
  });
  it("names repeating output", () => {
    const d = digest({ liveTool: { ...live, repeating: "zsh: no matches found: a" } });
    expect(stalledText(d, NOW, NOW - 41 * MIN)).toContain(
      "repeating output: zsh: no matches found: a",
    );
  });
  it("cuts the command at 200 characters and falls back to the bare text with no open call", () => {
    const long = digest({ liveTool: { ...live, command: "x".repeat(300) } });
    expect(stalledText(long, NOW, NOW)).toContain(`${"x".repeat(200)} ·`);
    expect(stalledText(null, NOW, NOW)).toBe("No output");
    expect(stalledText(digest(), NOW, NOW)).toBe("No output");
  });
});

describe("attention items: Needs you holds decisions only (#1177)", () => {
  const escItem = () => attentionItems(config, store, NOW).find((i) => i.key === "esc:shop-app#9");

  it("a recent escalation of a live loop is the operator's", () => {
    store.replaceEscalations("shop-app", [escalation({ openedAt: NOW - HOUR })]);
    expect(escItem()?.owner).toBe("operator");
  });

  it("an escalation of a paused loop is the loop's, not a Needs-you item", () => {
    writeFileSync(join(dir, "ta", "PAUSE"), "");
    store.replaceEscalations("shop-app", [escalation({ openedAt: NOW - HOUR })]);
    expect(escItem()?.owner).toBe("loop");
  });

  it("a paused loop's old draft PR waits on nobody", () => {
    writeFileSync(join(dir, "ta", "PAUSE"), "");
    store.replaceBoard("shop-app", [boardItem({})]);
    store.replacePullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 7,
          title: "spec",
          url: "https://github.com/o/shop-app/pull/7",
          branch: "docs/42-spec",
          ticket: "shop-app#42",
          state: "open",
          isDraft: true,
          review: null,
          ci: null,
          createdAt: NOW - 9 * DAY,
          updatedAt: NOW - 9 * DAY,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      0,
    );
    expect(attentionItems(config, store, NOW).filter((i) => i.kind === "pr")).toEqual([]);
  });
});

describe("attentionItems: PRs waiting on you", () => {
  const pr = (over: Partial<PullRequestView> = {}): PullRequestView => ({
    repoId: "shop-app",
    number: 7,
    title: "spec",
    url: "https://github.com/o/shop-app/pull/7",
    branch: "docs/42-spec",
    ticket: "shop-app#42",
    state: "open",
    isDraft: true,
    review: null,
    ci: null,
    createdAt: NOW - 9 * DAY,
    updatedAt: NOW - 9 * DAY,
    mergedAt: null,
    headSha: null,
    mergeable: null,
    ...over,
  });
  const seed = (prs: PullRequestView[]) => {
    store.replaceBoard("shop-app", [boardItem({})]);
    store.replacePullRequests("shop-app", prs, 0);
  };
  const prItems = () => attentionItems(config, store, NOW).filter((i) => i.kind === "pr");

  it("gives a newly eligible crew PR a full triage wait", () => {
    config.loops = [];
    config.crew = {
      worktrees: dir,
      maxSeats: 1,
      sessions: [
        {
          id: "s",
          repoId: "shop-app",
          checkout: dir,
          seats: [
            { id: "flight-1", role: "FLIGHT", accountId: "claude-main", model: "opus", area: [] },
          ],
        },
      ],
    };
    store.upsertRun(run({ id: "f", agentId: "flight-1" }));
    store.setSeatSession({
      seatId: "flight-1",
      runId: "f",
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: NOW,
    });
    seed([pr({ isDraft: false, updatedAt: NOW - HOUR })]);
    expect(prItems()[0]).toMatchObject({ owner: "flight", flightTriage: "waiting" });
    const late = attentionItems(config, store, NOW + FLIGHT_TRIAGE_WAIT_MS);
    // missed: still FLIGHT's, counted by the one not-triaging item (#758)
    const prKey = late.find((i) => i.kind === "pr")?.key;
    expect(late.find((i) => i.kind === "pr")).toMatchObject({
      owner: "flight",
      flightTriage: "missed",
    });
    expect(late.find((i) => i.key === FLIGHT_NOT_TRIAGING_KEY)?.notTriaging).toMatchObject({
      cause: "late",
      keys: [prKey],
    });
    store.setSeatSession({
      seatId: "flight-1",
      runId: null,
      cliSessionId: null,
      state: "stopped",
      reason: null,
      worktree: null,
      updatedAt: NOW,
    });
    // stopped: nobody triages, and a PR with no brief fails the Needs you entry check, so it is
    // counted under the one not-triaging alert (#1543)
    expect(prItems()[0]).toMatchObject({ owner: "flight", flightTriage: "down" });
  });

  it("gives an Audit repeat note FLIGHT's triage window; a missed one is counted as late (#2578)", () => {
    config.loops = [];
    config.crew = {
      worktrees: dir,
      maxSeats: 1,
      sessions: [
        {
          id: "s",
          repoId: "shop-app",
          checkout: dir,
          seats: [
            { id: "flight-1", role: "FLIGHT", accountId: "claude-main", model: "opus", area: [] },
          ],
        },
      ],
    };
    store.upsertRun(run({ id: "f", agentId: "flight-1" }));
    store.setSeatSession({
      seatId: "flight-1",
      runId: "f",
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: NOW,
    });
    const key = auditRepeatNoteKey("shop-app#9");
    store.raiseNote({
      key,
      kind: "flag",
      runId: null,
      seatId: null,
      repoId: "shop-app",
      text: "shop-app#9 is an Audit repeat ticket with no area label.",
      at: NOW,
    });
    const find = (at: number) =>
      attentionItems(config, store, at).find((i) => i.key === `${NOTE_KEY}${key}`);
    expect(find(NOW)).toMatchObject({ owner: "flight", flightTriage: "waiting" });
    expect(flightTriageItems(config, store, NOW, null).map((i) => i.key)).toContain(
      `${NOTE_KEY}${key}`,
    );
    const late = attentionItems(config, store, NOW + FLIGHT_TRIAGE_WAIT_MS);
    expect(late.find((i) => i.key === `${NOTE_KEY}${key}`)).toMatchObject({
      owner: "flight",
      flightTriage: "missed",
    });
    expect(late.find((i) => i.key === FLIGHT_NOT_TRIAGING_KEY)?.notTriaging).toMatchObject({
      cause: "late",
      keys: [`${NOTE_KEY}${key}`],
    });
    store.clearNote(key, NOW);
    expect(find(NOW + FLIGHT_TRIAGE_WAIT_MS)).toBeUndefined();
  });

  it("pins the ticket and the PR, with their titles, on the operator's item (#1543)", () => {
    seed([pr()]);
    const item = prItems()[0];
    if (item === undefined) throw new Error("no PR item");
    expect(pinned(item, store, config).pinned).toEqual({
      ticket: {
        ref: "shop-app#42",
        title: "Fix the fence",
        url: boardItem({}).url,
      },
      pr: {
        ref: "shop-app#7",
        number: 7,
        title: "spec",
        url: "https://github.com/o/shop-app/pull/7",
      },
    });
  });

  it("a 9-day-old draft on a board ticket is a pr item", () => {
    seed([pr()]);
    expect(prItems()).toEqual([
      {
        key: `pr:shop-app#7:${NOW - 9 * DAY}`,
        kind: "pr",
        agentId: "shop-app-ta",
        repoId: "shop-app",
        text: "PR #7 · shop-app-ta: decide on the draft",
        tool: null,
        at: NOW - 9 * DAY,
        url: "https://github.com/o/shop-app/pull/7",
        escalationId: null,
        ticket: "shop-app#42",
        owner: "loop",
        acked: false,
      },
    ]);
  });

  it("approved merges, plain reviews", () => {
    seed([
      pr({ isDraft: false, review: "approved" }),
      pr({ number: 8, isDraft: false, updatedAt: NOW - 2 * HOUR }),
    ]);
    expect(prItems().map((i) => i.text)).toEqual([
      "PR #7 · shop-app-ta: merge",
      "PR #8 · shop-app-ta: review",
    ]);
  });

  it("not while an agent is running on the ticket, nor when recent, closed or off-board", () => {
    seed([pr()]);
    store.upsertRun(run({ ticket: "shop-app#42" }));
    expect(prItems()).toEqual([]);
    store.upsertRun(run({ status: "ok", endedAt: NOW - HOUR }));
    expect(prItems()).toHaveLength(1);
    seed([pr({ updatedAt: NOW - 59 * MIN })]);
    expect(prItems()).toEqual([]);
    seed([
      pr({ state: "closed" }),
      pr({ number: 9, ticket: "shop-app#99" }),
      pr({ number: 10, ticket: null }),
    ]);
    expect(prItems()).toEqual([]);
  });

  it("not while the ticket's run is still open, even set aside off its seat", () => {
    seed([pr({ updatedAt: NOW - 2 * HOUR })]);
    // an open run that no seat is running: status is not "running", ended_at is null
    store.upsertRun(run({ ticket: "shop-app#42", status: "ok", endedAt: null }));
    expect(prItems()).toEqual([]);
    store.upsertRun(run({ ticket: "shop-app#42", status: "ok", endedAt: NOW - MIN }));
    expect(prItems().map((i) => i.text)).toEqual(["PR #7 · shop-app-ta: decide on the draft"]);
  });

  it("a run set aside for not reporting leaves its PR needing a run at once", () => {
    seed([pr({ updatedAt: NOW - MIN })]);
    store.upsertRun(run({ ticket: "shop-app#42", status: "ok", endedAt: NOW - MIN }));
    store.setRunLoop(
      "r1",
      {
        ...NEW_LOOP,
        prNumber: 7,
        phase: "parked",
        hold: {
          kind: "silent",
          reason: "stopped after 3 carry-on resumes without reporting",
          ended: true,
          worktree: null,
          wake: false,
        },
      },
      NOW - MIN,
    );
    expect(prItems().map((i) => i.text)).toEqual(["PR #7 · shop-app-ta: decide on the draft"]);
    // another park keeps the ticket the crew's
    store.setRunLoop(
      "r1",
      {
        ...NEW_LOOP,
        prNumber: 7,
        phase: "parked",
        hold: { kind: "budget", reason: "x", ended: false, worktree: null, wake: false },
      },
      NOW - MIN,
    );
    expect(prItems()).toEqual([]);
  });

  it("a PR's item clears once its ticket is closed on the board", () => {
    seed([pr()]);
    expect(prItems()).toHaveLength(1);
    store.replaceBoard("shop-app", [boardItem({ closed: true })]);
    expect(prItems()).toEqual([]);
  });

  it("an observed-loop PR with no run stays with the loop", () => {
    seed([pr({ updatedAt: NOW - 2 * HOUR })]);
    expect(prItems().map((i) => i.text)).toEqual(["PR #7 · shop-app-ta: decide on the draft"]);
  });

  it("a changed PR is a new key, and an ack of the old one does not carry", () => {
    seed([pr()]);
    const old = prItems()[0]?.key as string;
    store.ack([old], NOW);
    expect(prItems()[0]?.acked).toBe(true);
    seed([pr({ updatedAt: NOW - 2 * HOUR })]);
    expect(prItems()[0]).toMatchObject({ acked: false });
    expect(prItems()[0]?.key).not.toBe(old);
  });
});

describe("crew seats in the rows", () => {
  const withCrew = (): CcConfig => ({
    ...config,
    crew: {
      worktrees: join(dir, "crew-wt"),
      maxSeats: 4,
      sessions: [
        {
          id: "shop-app-1",
          repoId: "shop-app",
          checkout: join(dir, "crew-co"),
          seats: [
            {
              id: "GUIDO-1",
              role: "GUIDO",
              accountId: "claude-main",
              model: "sonnet",
              area: ["apps/**"],
            },
            { id: "RETRO-1", role: "RETRO", accountId: "claude-main", model: "haiku", area: [] },
          ],
        },
      ],
    },
  });
  const seat = (over: Partial<SeatSessionRow>): SeatSessionRow => ({
    seatId: "GUIDO-1",
    runId: "c1",
    cliSessionId: null,
    state: "running",
    reason: null,
    worktree: null,
    updatedAt: NOW - 5 * MIN,
    ...over,
  });
  const crewRun = (over: Partial<Run> = {}): Run =>
    run({ id: "c1", agentId: "GUIDO-1", repoId: "shop-app", ...over });
  const rowOf = (c: CcConfig, id: string) => crew(c, store, NOW).rows.find((r) => r.id === id);

  it.each([false, true])(
    "retains a referenced closed PR through the crew cache (held outside recent window: %s)",
    (oldHeld) => {
      const c = withCrew();
      store.upsertRun(
        crewRun({
          startedAt: NOW - 3 * HOUR,
          ticket: null,
          prs: [{ repo: "O/SHOP-APP", number: 73 }],
        }),
      );
      if (oldHeld) {
        for (let i = 0; i < 51; i++)
          store.upsertRun(
            crewRun({
              id: `newer-${i}`,
              seq: i + 2,
              startedAt: NOW - HOUR + i,
              endedAt: NOW - MIN,
              status: "ok",
            }),
          );
      }
      store.setSeatSession(seat({ state: "idle" }));
      const referenced: PullRequestView = {
        repoId: "shop-app",
        number: 73,
        title: "Preserved closed change",
        url: "https://github.com/o/shop-app/pull/73",
        branch: "historical/73",
        ticket: "shop-app#91",
        state: "closed",
        isDraft: false,
        review: null,
        ci: null,
        createdAt: NOW - 4 * HOUR,
        updatedAt: NOW - MIN,
        mergedAt: null,
        headSha: null,
        mergeable: null,
      };
      store.upsertPullRequests(
        "shop-app",
        [
          referenced,
          {
            ...referenced,
            number: 99,
            branch: "unrelated/99",
            title: "Unrelated historical change",
          },
        ],
        NOW,
      );
      const db = new DatabaseSync(join(dir, "mc.sqlite"));
      try {
        db.prepare("UPDATE pull_requests SET checks = ? WHERE repo_id = ? AND number = ?").run(
          "unreadable unrelated checks",
          "shop-app",
          99,
        );
      } finally {
        db.close();
      }
      // First projection builds its own empty PR cache from the real Store.
      const row = rowOf(c, "GUIDO-1");
      expect(row?.run?.id).toBe("c1");
      expect(row?.ticket).toBe("shop-app#91");
      expect(row?.prs).toEqual([
        {
          repoId: "shop-app",
          number: 73,
          title: "Preserved closed change",
          url: "https://github.com/o/shop-app/pull/73",
          state: "closed",
          ticket: "shop-app#91",
        },
      ]);
    },
  );

  it("a seat idle at its prompt with its run unreported says what it waits on, never working (#2318)", () => {
    const c = withCrew();
    store.upsertRun(crewRun({ ticket: "shop-app#91" }));
    store.setRunLoop("c1", { ...NEW_LOOP, phase: "working" }, NOW - HOUR);
    // one reply in two text blocks, the target in the first (round-3 review)
    const reply = JSON.stringify({
      type: "assistant",
      message: {
        id: "m1",
        content: [
          { type: "text", text: "Waiting on FLIGHT to reset my branch." },
          { type: "text", text: "All safe work is complete." },
        ],
      },
      parent_tool_use_id: null,
      timestamp: new Date(NOW - MIN).toISOString(),
    });
    store.setDigest("c1", foldTranscript(null, [reply], 1).digest);
    store.setSeatSession(seat({ state: "idle", updatedAt: NOW - 40 * MIN }));
    store.setSeatTurnEnded("GUIDO-1", NOW - 40 * MIN);
    const row = rowOf(c, "GUIDO-1");
    expect(row?.hudState).toBe("idle");
    expect(row?.note).toBe(
      "waiting on FLIGHT: Waiting on FLIGHT to reset my branch. All safe work is complete.",
    );

    // really at work: still running, no waiting line
    store.setSeatSession(seat({ state: "running", updatedAt: NOW - MIN }));
    const working = rowOf(c, "GUIDO-1");
    expect(working?.hudState).toBe("running");
    expect(working?.note).toBeNull();
  });

  it("shows a transferred run's binding without changing another seat or observed loop", () => {
    const c = withCrew();
    store.upsertRun(crewRun());
    store.setSeatSession(seat({}));
    store.setSetting(
      "account-transfer:c1",
      JSON.stringify({ source: "claude-main", target: "destination", pending: false }),
    );
    expect(rowOf(c, "GUIDO-1")?.accountId).toBe("destination");
    expect(agentViews(c, store, NOW).find((a) => a.id === "GUIDO-1")?.accountId).toBe(
      "destination",
    );
    expect(rowOf(c, "RETRO-1")?.accountId).toBe("claude-main");
    expect(rowOf(c, "shop-app-ta")?.accountId).toBe("claude-main");
  });

  it("lists seats after the loops, with role, mode, area, model and session", () => {
    const c = withCrew();
    store.upsertRun(crewRun());
    store.setSeatSession(seat({}));
    const rows = crew(c, store, NOW).rows;
    expect(rows.map((r) => r.id)).toEqual([
      "shop-app-ta",
      "studio-builder",
      "shop-app-2",
      "GUIDO-1",
      "RETRO-1",
    ]);
    expect(rows.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(rows[0]).toMatchObject({ kind: "loop", role: null, mode: null, area: [], model: null });
    expect(rows[3]).toMatchObject({
      kind: "crew",
      loopKind: "crew",
      role: "GUIDO",
      mode: "writer",
      area: ["apps/**"],
      model: "sonnet",
      sessionId: "shop-app-1",
      repoId: "shop-app",
      accountId: "claude-main",
      hudState: "running",
      stateSince: NOW - 5 * MIN,
    });
    expect(rows[3]?.run?.id).toBe("c1");
    expect(rows[4]).toMatchObject({
      kind: "crew",
      role: "RETRO",
      mode: "read-only",
      hudState: "idle",
    });
    expect(rows[4]?.run).toBeNull();
  });

  it("a crew row's loop names the run's profile and the step for its phase", () => {
    const c = withCrew();
    const feature = DEFAULT_PROFILES.find((p) => p.name === "feature") as Profile;
    store.upsertRun(
      crewRun({
        ticket: "shop-app#5",
        loop: { ...NEW_LOOP, phase: "working" },
        profile: { profile: feature, route: { by: "size", size: "M" }, hash: "h" },
      }),
    );
    store.setSeatSession(seat({}));
    expect(rowOf(c, "GUIDO-1")?.loop).toMatchObject({ profile: "feature", step: "implement" });
    store.setRunLoop("c1", { ...NEW_LOOP, phase: "ci" });
    expect(rowOf(c, "GUIDO-1")?.loop).toMatchObject({ profile: "feature", step: "verify" });
    store.setRunLoop("c1", { ...NEW_LOOP, phase: "parked" });
    expect(rowOf(c, "GUIDO-1")?.loop).toMatchObject({ profile: "feature", step: null });
  });

  it("uses the run profile's review round limit", () => {
    const c = withCrew();
    const profile = { ...DEFAULT_PROFILES[0], rounds: 2 } as Profile;
    store.upsertRun(
      crewRun({
        loop: { ...NEW_LOOP, phase: "review" },
        profile: { profile, route: { by: "size", size: "S" }, hash: "h" },
      }),
    );
    store.setSeatSession(seat({}));
    for (let n = 1; n <= 3; n++)
      store.claimLine(`fix:c1:0:${n}`, {
        runId: "c1",
        seatId: "GUIDO-1",
        origin: "engine",
        text: "fix",
        at: NOW,
      });
    expect(rowOf(c, "GUIDO-1")?.loop?.tries).toMatchObject({ n: 2, max: 2 });
  });

  it("a run without a profile has no profile or step on its loop", () => {
    const c = withCrew();
    store.upsertRun(crewRun({ ticket: "shop-app#5", loop: NEW_LOOP }));
    store.setSeatSession(seat({}));
    expect(rowOf(c, "GUIDO-1")?.loop).not.toHaveProperty("profile");
    expect(rowOf(c, "GUIDO-1")?.loop).not.toHaveProperty("steps");
    expect(rowOf(c, "GUIDO-1")?.loop).not.toHaveProperty("planned");
  });

  it("a parked seat reports its queued messages", () => {
    const c = withCrew();
    store.upsertRun(crewRun());
    const send = (at: number) =>
      store.addComms({ at, from: COMMS_CAPCOM, to: "GUIDO-1", ticket: null, text: "hello" });
    send(NOW - 20 * MIN);
    send(NOW - 10 * MIN - 1);
    send(NOW - 10 * MIN);
    send(NOW - 5 * MIN);
    send(NOW - MIN);
    store.setSeatSession(
      seat({ state: "parked", reason: "rate limited", updatedAt: NOW - 10 * MIN }),
    );
    expect(rowOf(c, "GUIDO-1")).toMatchObject({ hudState: "parked", queuedMessages: 3 });
    store.setSeatSession(seat({ state: "running" }));
    expect(rowOf(c, "GUIDO-1")?.queuedMessages).toBe(0);
  });

  it("a crew row's loop carries the profile's steps and whether a planner's plan landed", () => {
    const c = withCrew();
    const feature = DEFAULT_PROFILES.find((p) => p.name === "feature") as Profile;
    store.upsertRun(
      crewRun({
        ticket: "shop-app#5",
        loop: { ...NEW_LOOP, phase: "ci" },
        profile: { profile: feature, route: { by: "size", size: "M" }, hash: "h" },
      }),
    );
    store.setSeatSession(seat({}));
    const loop = rowOf(c, "GUIDO-1")?.loop;
    expect(loop?.steps).toEqual(feature.steps.map((s) => ({ name: s.name, phase: s.phase })));
    expect(loop?.planned).toBe(false);
    store.upsertRun(
      run({ id: "p1", agentId: "RETRO-1", repoId: "shop-app", ticket: "shop-app#6" }),
    );
    store.addLoopEvent("p1:plan", "p1", "planned", NOW);
    expect(rowOf(c, "GUIDO-1")?.loop?.planned).toBe(false);
    store.upsertRun(
      run({ id: "p2", agentId: "RETRO-1", repoId: "shop-app", ticket: "shop-app#5" }),
    );
    store.addLoopEvent("p2:plan", "p2", "planned", NOW);
    expect(rowOf(c, "GUIDO-1")?.loop?.planned).toBe(true);
  });

  it("a writer seat's row lists its queue in order without the ticket it holds; other rows have none", () => {
    const c = withCrew();
    store.replaceQueue("GUIDO-1", [
      { repoId: "shop-app", issue: 5 },
      { repoId: "shop-app", issue: 3 },
      { repoId: "shop-app", issue: 8 },
    ]);
    store.takeQueued("GUIDO-1", NOW);
    expect(rowOf(c, "GUIDO-1")?.queue).toEqual([
      { ref: "shop-app#3", issue: 3, pos: 1 },
      { ref: "shop-app#8", issue: 8, pos: 2 },
    ]);
    expect(rowOf(c, "RETRO-1")?.queue).toEqual([]);
    expect(rowOf(c, "shop-app-ta")?.queue).toEqual([]);
  });

  const tokens = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheCreate: 0 });

  it("work counts only the latest run's commits and guard refusals; a loop or no run has none", () => {
    const c = withCrew();
    store.upsertRun(crewRun({ id: "c0", startedAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR }));
    store.upsertRun(crewRun({ id: "c1", seq: 2 }));
    store.setSeatSession(seat({}));
    const commit = (runId: string, sha: string) =>
      store.addRunCommit({ runId, repoId: "shop-app", branch: "b", sha, at: NOW });
    commit("c0", "a".repeat(40));
    commit("c1", "b".repeat(40));
    commit("c1", "c".repeat(40));
    const hit = (runId: string) =>
      store.addGuardHit({ agentId: "GUIDO-1", runId, rule: "unreadable", text: "x", at: NOW });
    hit("c0");
    hit("c0");
    hit("c1");
    expect(rowOf(c, "GUIDO-1")?.work).toEqual({ commits: 2, denials: 1 });
    expect(rowOf(c, "RETRO-1")?.work).toBeNull();
    store.upsertRun(run({ id: "l1" }));
    expect(rowOf(c, "shop-app-ta")?.work).toBeNull();
  });

  describe("a running crew run's cost estimate", () => {
    const costRun = (over: Partial<Run>) =>
      crewRun({ model: "sonnet", tokens: tokens(150_000), ...over });
    const estimate = () => rowOf(withCrew(), "GUIDO-1")?.run?.costEstimateUsd;

    it("carries the run's cost per token over the tokens since its last result", () => {
      store.upsertRun(costRun({ costUsd: 1 }));
      store.setSeatSession(seat({}));
      store.setDigest("c1", digest({ costTokens: 100_000 }));
      expect(estimate()).toBeCloseTo(1.5, 10);
    });

    it("with no cost yet, prices the tokens at the newest earlier same-model run's rate", () => {
      store.upsertRun(
        crewRun({
          id: "c0",
          startedAt: NOW - 5 * HOUR,
          endedAt: NOW - 4 * HOUR,
          status: "ok",
          model: "sonnet",
          costUsd: 2,
          tokens: tokens(400_000),
        }),
      );
      store.upsertRun(
        crewRun({
          id: "cx",
          startedAt: NOW - 3 * HOUR,
          endedAt: NOW - 2 * HOUR,
          status: "ok",
          model: "opus",
          costUsd: 90,
          tokens: tokens(1000),
        }),
      );
      store.upsertRun(costRun({ seq: 2 }));
      store.setSeatSession(seat({}));
      expect(estimate()).toBeCloseTo((150_000 * 2) / 400_000, 10);
    });

    it("is null for an ended run, a loop row, and when no rate exists", () => {
      store.upsertRun(costRun({ costUsd: 1 }));
      store.setSeatSession(seat({}));
      expect(estimate()).toBeNull();
      store.upsertRun(run({ id: "l1", costUsd: 1, tokens: tokens(10) }));
      store.setDigest("l1", digest({ costTokens: 5 }));
      expect(rowOf(withCrew(), "shop-app-ta")?.run?.costEstimateUsd).toBeNull();
      store.setDigest("c1", digest({ costTokens: 100_000 }));
      store.setRunEnded("c1", NOW, "ok", "engine");
      expect(estimate()).toBeNull();
    });
  });

  it("a scratch seat's crew row says scratch", () => {
    const c = withCrew();
    const retro = c.crew?.sessions[0]?.seats.find((s) => s.id === "RETRO-1");
    if (retro) retro.mode = "scratch";
    expect(rowOf(c, "RETRO-1")?.mode).toBe("scratch");
  });

  it("a reviewing seat says which PR", () => {
    const c = withCrew();
    const sha = "c".repeat(40);
    store.upsertRun(crewRun());
    store.setSeatSession(seat({}));
    const id = store.requestReview({
      authorRunId: "c1",
      repoId: "shop-app",
      seatId: "RETRO-1",
      prNumber: 12,
      sha,
      epoch: 0,
      attempt: 1,
      round: 1,
      at: NOW - MIN,
    });
    if (id === null) throw new Error("not queued");
    store.upsertRun(
      crewRun({ id: "r1", agentId: "RETRO-1", reviewId: id, ticket: "shop-app#90", loop: null }),
    );
    expect(rowOf(c, "RETRO-1")?.reviewing).toEqual({ prNumber: 12, sha, ref: "shop-app#90" });
    expect(rowOf(c, "GUIDO-1")?.reviewing).toBeNull();
    // an ended review run is no longer reviewing
    store.setRunEnded("r1", NOW, "ok", "engine");
    expect(rowOf(c, "RETRO-1")?.reviewing).toBeNull();
  });

  it("exposes the oldest queued review separately from execution for a paused reviewer", () => {
    const c = withCrew();
    const sha = "c".repeat(40);
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 12,
          title: "Review target",
          url: "https://github.com/example/sample/pull/12",
          branch: "feature/12",
          ticket: "shop-app#90",
          state: "open",
          isDraft: false,
          review: null,
          ci: "passing",
          createdAt: 1,
          updatedAt: 1,
          mergedAt: null,
          headSha: sha,
          mergeable: null,
        },
      ],
      NOW,
    );
    store.requestReview({
      authorRunId: "external-pr:shop-app#12",
      repoId: "shop-app",
      seatId: "RETRO-1",
      prNumber: 12,
      sha,
      epoch: 0,
      attempt: 1,
      round: 1,
      at: NOW - MIN,
    });
    store.setSetting(
      "crew.paused",
      JSON.stringify({
        seats: ["RETRO-1"],
        reason: "Review paused",
        at: NOW - MIN,
        by: "operator",
      }),
    );
    const row = rowOf(c, "RETRO-1");
    expect(row?.reviewing).toBeNull();
    expect(row?.queuedReview).toEqual({
      repoId: "shop-app",
      prNumber: 12,
      sha,
      ref: "shop-app#90",
      position: 1,
      reason: "Review paused",
    });
    store.setSetting("crew.paused", "null");
    store.addUsage({
      accountId: "claude-main",
      window: "7d",
      pct: 99,
      at: NOW,
      resetAt: NOW + HOUR,
      source: "fixture",
    });
    expect(rowOf(c, "RETRO-1")?.queuedReview?.reason).toContain("stop threshold");
    store.upsertPullRequests(
      "shop-app",
      [{ ...defined(store.pullRequests("shop-app")[0]), headSha: "d".repeat(40) }],
      NOW + 1,
    );
    expect(rowOf(c, "RETRO-1")?.queuedReview).toBeUndefined();
  });

  it("shows the hold the engine recorded for a queued review instead of the generic wait", () => {
    const c = withCrew();
    const sha = "c".repeat(40);
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 12,
          title: "Review target",
          url: "https://github.com/example/sample/pull/12",
          branch: "feature/12",
          ticket: "shop-app#90",
          state: "open",
          isDraft: false,
          review: null,
          ci: "passing",
          createdAt: 1,
          updatedAt: 1,
          mergedAt: null,
          headSha: sha,
          mergeable: null,
        },
      ],
      NOW,
    );
    store.requestReview({
      authorRunId: "external-pr:shop-app#12",
      repoId: "shop-app",
      seatId: "RETRO-1",
      prNumber: 12,
      sha,
      epoch: 0,
      attempt: 1,
      round: 1,
      at: NOW - MIN,
    });
    expect(rowOf(c, "RETRO-1")?.queuedReview?.reason).toBe(
      "Waiting for the reviewer to become available.",
    );
  });

  it("carries the CLI version, configured effort and active template dollar cap; a loop has neither", () => {
    const c = withCrew();
    const seatCfg = c.crew?.sessions[0]?.seats[0];
    if (seatCfg) seatCfg.effort = "max";
    store.upsertRun(
      crewRun({
        profile: {
          profile: { ...(DEFAULT_PROFILES[0] as Profile), budgetUsd: 12.5 },
          route: { by: "label", label: "type:feature" },
          hash: "profile-hash",
        },
      }),
    );
    const rows = crew(c, store, NOW, NO_LOCK, () => "2.1.302").rows;
    const by = (id: string) => rows.find((r) => r.id === id);
    expect(by("GUIDO-1")?.cli).toEqual({ version: "2.1.302", effort: "max", budgetUsd: 12.5 });
    expect(by("RETRO-1")?.cli).toEqual({ version: "2.1.302", effort: null, budgetUsd: null });
    expect(by("shop-app-ta")?.cli).toEqual({ version: null, effort: null });
    expect(
      crew(c, store, NOW, NO_LOCK, () => null).rows.find((r) => r.id === "GUIDO-1")?.cli.version,
    ).toBe(null);
  });

  it("asks for the CLI version once per call, however many seats there are", () => {
    const c = withCrew();
    c.crew?.sessions[0]?.seats.push({
      id: "GUIDO-2",
      role: "GUIDO",
      accountId: "claude-main",
      model: "sonnet",
      area: [],
    });
    let calls = 0;
    const rows = crew(c, store, NOW, NO_LOCK, () => {
      calls += 1;
      return "2.1.302";
    }).rows;
    expect(rows.filter((r) => r.cli.version === "2.1.302")).toHaveLength(3);
    expect(calls).toBe(1);
  });

  describe("review", () => {
    const BRANCH = "feature/90-x";
    const pr = (over: Partial<PullRequestView>): PullRequestView => ({
      repoId: "shop-app",
      number: 7,
      title: "t",
      url: "u",
      branch: BRANCH,
      ticket: null,
      state: "open",
      isDraft: false,
      review: null,
      ci: null,
      createdAt: NOW - HOUR,
      updatedAt: NOW - HOUR,
      mergedAt: null,
      headSha: null,
      mergeable: null,
      ...over,
    });
    const reviewOf = (prs: PullRequestView[], runBranch: string | null = BRANCH) => {
      const c = withCrew();
      store.upsertRun(crewRun({ branch: runBranch }));
      store.setSeatSession(seat({ state: "idle" }));
      for (const repoId of ["shop-app", "site-builder"]) {
        store.replacePullRequests(
          repoId,
          prs.filter((p) => p.repoId === repoId),
          NOW,
        );
      }
      return rowOf(c, "GUIDO-1")?.review;
    };

    it("is null when the run's branch has no open PR", () => {
      expect(reviewOf([])).toBeNull();
      expect(reviewOf([pr({ branch: "feature/other" })])).toBeNull();
      expect(reviewOf([pr({ state: "merged" })])).toBeNull();
      expect(reviewOf([pr({ state: "closed" })])).toBeNull();
      expect(reviewOf([pr({})], null)).toBeNull();
      expect(reviewOf([pr({ repoId: "site-builder" })])).toBeNull();
    });

    it("names the open PR and its state", () => {
      expect(reviewOf([pr({ isDraft: true })])).toEqual({
        prNumber: 7,
        state: "draft",
        reviewing: null,
      });
      expect(reviewOf([pr({})])).toEqual({ prNumber: 7, state: "open", reviewing: null });
      expect(reviewOf([pr({ review: "requested" })])).toEqual({
        prNumber: 7,
        state: "open",
        reviewing: null,
      });
      expect(reviewOf([pr({ review: "changes" })])).toEqual({
        prNumber: 7,
        state: "changes",
        reviewing: null,
      });
      expect(reviewOf([pr({ review: "approved" })])).toEqual({
        prNumber: 7,
        state: "approved",
        reviewing: null,
      });
    });

    it("names the newest of several open PRs on the branch", () => {
      expect(reviewOf([pr({ number: 7 }), pr({ number: 9 }), pr({ number: 8 })])).toEqual({
        prNumber: 9,
        state: "open",
        reviewing: null,
      });
      expect(
        reviewOf([pr({ number: 9, state: "closed" }), pr({ number: 7, review: "approved" })]),
      ).toEqual({ prNumber: 7, state: "approved", reviewing: null });
    });

    it("names the review seat while a review of the open PR is queued, starting or running", () => {
      let attempt = 0;
      const ask = (prNumber: number, at: number, repoId = "shop-app") => {
        attempt += 1;
        return store.requestReview({
          authorRunId: "c1",
          repoId,
          seatId: "RETRO-1",
          prNumber,
          sha: "c".repeat(40),
          epoch: 0,
          attempt,
          round: 1,
          at,
        });
      };
      const reviewing = () => reviewOf([pr({ number: 7 })])?.reviewing;
      expect(reviewing()).toBeNull();
      // other PRs, in this repo or another, leave PR 7 alone
      expect(ask(8, NOW - MIN)).not.toBeNull();
      expect(ask(7, NOW - MIN, "site-builder")).not.toBeNull();
      expect(reviewing()).toBeNull();
      const id = ask(7, NOW - MIN) as number;
      expect(reviewing()).toBe("RETRO-1");
      store.setReviewState(id, ["queued"], "running", { at: NOW, runId: "rr" });
      expect(reviewing()).toBe("RETRO-1");
      store.setReviewState(id, ["running"], "superseded", { at: NOW });
      expect(reviewing()).toBeNull();
    });

    it("carries the PR's review state in check", () => {
      const ask = (attempt: number) =>
        store.requestReview({
          authorRunId: "c1",
          repoId: "shop-app",
          seatId: "RETRO-1",
          prNumber: 7,
          sha: "c".repeat(40),
          epoch: 0,
          attempt,
          round: 1,
          at: NOW - MIN,
        });
      expect(reviewOf([pr({ number: 7 })])).not.toHaveProperty("check");
      const id = ask(1) as number;
      expect(reviewOf([pr({ number: 7 })])?.check).toEqual({ kind: "queued", position: 1 });
      store.setReviewState(id, ["queued"], "running", { at: NOW - 12 * MIN, runId: "rr" });
      expect(reviewOf([pr({ number: 7 })])?.check).toEqual({
        kind: "checking",
        seat: "RETRO-1",
        since: NOW - 12 * MIN,
      });
    });

    it("is null for a loop row", () => {
      expect(rowOf(withCrew(), "shop-app-ta")?.review).toBeNull();
    });
  });

  describe("loop on a crew row", () => {
    const loopOf = (over: Partial<RunLoop>): RunLoop => ({ ...NEW_LOOP, ...over });
    it("a looped run's row carries its phase, text, PR and park reason", () => {
      const c = withCrew();
      store.upsertRun(crewRun({ ticket: "mission-control#197" }));
      store.setSeatSession(seat({}));
      store.setRunLoop("c1", loopOf({ phase: "ci", pushFor: "abcdef1234" }));
      expect(rowOf(c, "GUIDO-1")?.loop).toEqual({
        phase: "ci",
        text: "CI on abcdef1",
        prNumber: null,
        hold: null,
        tries: { n: 1, max: 3, failures: 0, runs: 0 },
        wait: "ci",
      });
      store.setRunLoop("c1", loopOf({ phase: "review", prNumber: 208 }));
      expect(rowOf(c, "GUIDO-1")?.loop).toEqual({
        phase: "review",
        text: "In review · PR #208",
        prNumber: 208,
        hold: null,
        tries: { n: 1, max: 3 },
        wait: null,
      });
      store.setRunLoop(
        "c1",
        loopOf({
          phase: "parked",
          hold: {
            kind: "ci",
            reason: "CI failed 3 times",
            ended: false,
            worktree: null,
            wake: false,
          },
        }),
      );
      expect(rowOf(c, "GUIDO-1")?.loop).toEqual({
        phase: "parked",
        text: "Blocked: CI failed 3 times",
        prNumber: null,
        hold: { kind: "ci", reason: "CI failed 3 times", offSeat: false },
        tries: null,
        wait: "operator",
      });
      store.setRunLoop("c1", loopOf({ phase: "working" }));
      expect(rowOf(c, "GUIDO-1")?.loop?.text).toBe("Working on mission-control#197");
    });
    it("a done loop is carried with its PR", () => {
      const c = withCrew();
      store.upsertRun(crewRun());
      store.setSeatSession(seat({}));
      store.setRunLoop("c1", loopOf({ phase: "done", prNumber: 9 }));
      expect(rowOf(c, "GUIDO-1")?.loop).toEqual({
        phase: "done",
        text: "Done · PR #9",
        prNumber: 9,
        hold: null,
        tries: null,
        wait: null,
      });
    });
    it("does not carry a lifted park into a done crew loop", () => {
      const c = withCrew();
      store.upsertRun(crewRun());
      store.setSeatSession(seat({}));
      store.setRunLoop(
        "c1",
        loopOf({
          phase: "done",
          hold: { kind: "uat", reason: "waits", ended: false, worktree: null, wake: false },
        }),
      );
      expect(rowOf(c, "GUIDO-1")?.loop?.hold).toBeNull();
    });
    it("a parked-ended loop on an ended run still carries its reason", () => {
      const c = withCrew();
      store.upsertRun(crewRun({ status: "ok", endedAt: NOW - MIN }));
      store.setRunLoop(
        "c1",
        loopOf({
          phase: "parked",
          hold: { kind: "ci", reason: "gave up", ended: true, worktree: null, wake: false },
        }),
      );
      expect(rowOf(c, "GUIDO-1")?.loop).toMatchObject({
        phase: "parked",
        text: "Blocked: gave up",
        hold: { kind: "ci", reason: "gave up", offSeat: false },
      });
    });
    it("a crew run without a loop has none", () => {
      const c = withCrew();
      store.upsertRun(crewRun());
      store.setSeatSession(seat({}));
      expect(rowOf(c, "GUIDO-1")?.loop).toBeNull();
    });
    it("an observed loop agent has none, whatever its run holds", () => {
      store.upsertRun(run({ id: "l1", agentId: "shop-app-ta", repoId: "shop-app" }));
      store.setRunLoop("l1", loopOf({ phase: "review", prNumber: 3 }));
      expect(rowOf(withCrew(), "shop-app-ta")?.loop).toBeNull();
      expect(rowOf(withCrew(), "shop-app-ta")?.offSeatRuns).toEqual([]);
    });

    describe("set-aside runs", () => {
      const aside = { kind: null, reason: null, ended: false, worktree: "/wt", wake: false };
      it("lists the seat's other set-aside runs; the held run is the row's", () => {
        const c = withCrew();
        store.upsertRun(
          crewRun({ id: "a", startedAt: NOW - 3 * MIN, ticket: "mission-control#5" }),
        );
        store.setRunLoop("a", loopOf({ phase: "review", prNumber: 12, hold: aside }));
        store.upsertRun(crewRun({ id: "b", startedAt: NOW - MIN }));
        store.setRunLoop("b", loopOf({ phase: "working" }));
        store.setSeatSession(seat({ runId: "b" }));
        const row = rowOf(c, "GUIDO-1");
        expect(row?.run?.id).toBe("b");
        expect(row?.offSeatRuns).toHaveLength(1);
        expect(row?.offSeatRuns?.[0]).toMatchObject({
          runId: "a",
          ticket: "mission-control#5",
          loop: { phase: "review", prNumber: 12 },
        });
      });
      it("a lone set-aside run the seat does not hold is the row's run, not an aside run", () => {
        const c = withCrew();
        store.upsertRun(crewRun({ id: "a" }));
        store.setRunLoop("a", loopOf({ phase: "review", prNumber: 12, hold: aside }));
        store.setSeatSession(seat({ runId: null, state: "idle" }));
        const row = rowOf(c, "GUIDO-1");
        expect(row?.run?.id).toBe("a");
        expect(row?.offSeatRuns).toEqual([]);
      });
    });

    describe("wait", () => {
      const aside = { kind: null, reason: null, ended: false, worktree: "/wt", wake: false };
      const waitOf = (c: CcConfig, lock?: TestLockState) =>
        crew(c, store, NOW, lock).rows.find((r) => r.id === "GUIDO-1")?.loop?.wait;
      const start = (over: Partial<RunLoop>, runOver: Partial<Run> = {}) => {
        store.upsertRun(crewRun(runOver));
        store.setSeatSession(seat({}));
        store.setRunLoop("c1", loopOf(over));
      };
      const note = (key: string) =>
        store.raiseNote({
          key,
          kind: "ready",
          runId: "c1",
          seatId: "GUIDO-1",
          repoId: "shop-app",
          text: "t",
          at: NOW,
        });
      it("lock: the run is in line for the test lock", () => {
        start({ phase: "working" });
        const lock: TestLockState = {
          holder: null,
          waiting: [{ runId: "c1", seatId: "GUIDO-1", command: "pnpm -s test", since: NOW - MIN }],
        };
        expect(waitOf(withCrew(), lock)).toBe("lock");
      });
      it("operator: the run is parked", () => {
        start({
          phase: "parked",
          hold: { kind: "ci", reason: "x", ended: false, worktree: null, wake: false },
        });
        expect(waitOf(withCrew())).toBe("operator");
      });
      it("seat: a set-aside run flagged to wake", () => {
        start({ phase: "review", hold: { ...aside, wake: true } });
        // a set-aside run has left its seat
        store.setSeatSession(seat({ runId: null, state: "idle" }));
        expect(waitOf(withCrew())).toBe("seat");
      });
      it("seat: the text names the ticket the seat is on, while it is on one", () => {
        start({ phase: "review", hold: { ...aside, wake: true } });
        const textOf = () =>
          crew(withCrew(), store, NOW).rows.find((r) => r.id === "GUIDO-1")?.loop?.waitText;
        // the seat is free: nothing holds the rework up
        store.setSeatSession(seat({ runId: null, state: "idle" }));
        expect(textOf() ?? null).toBeNull();
        store.upsertRun(crewRun({ id: "c2", ticket: "shop-app#12", startedAt: NOW - MIN }));
        store.setSeatSession(seat({ runId: "c2" }));
        const text = crew(withCrew(), store, NOW)
          .rows.flatMap((r) => [r, ...(r.offSeatRuns ?? [])])
          .map((r) => (r as { loop?: { waitText?: string | null } }).loop?.waitText)
          .find((w) => w);
        expect(text).toBe("rework waiting on GUIDO-1 (behind #12)");
      });
      it("ci: the run is in CI", () => {
        start({ phase: "ci" });
        expect(waitOf(withCrew())).toBe("ci");
      });
      it("operator: a review with an open ready note", () => {
        start({ phase: "review" });
        note("ready:c1:abc");
        expect(waitOf(withCrew())).toBe("operator");
      });
      it.each(["working", "ci", "review"] as const)("main: a %s run updating main", (phase) => {
        start({ phase, mainMerge: { mainSha: "abc", files: ["a.ts"] } });
        expect(waitOf(withCrew())).toBe("main");
      });
      /** A run in review at epoch 1, pushed at abc123, with a queued review of it; its id. */
      const queueReview = (): number => {
        start({ phase: "review", epoch: 1 });
        store.setRunPush({ runId: "c1", sha: "abc123", at: NOW });
        const id = store.requestReview({
          authorRunId: "c1",
          repoId: "shop-app",
          seatId: "RETRO-1",
          prNumber: 4,
          sha: "abc123",
          epoch: 1,
          attempt: 1,
          round: 1,
          at: NOW,
        });
        if (id === null) throw new Error("no review");
        return id;
      };
      /** The crew config with RETRO-1 a scratch seat, which makes it the review seat. */
      const withReviewSeat = (): CcConfig => {
        const c = withCrew();
        const seats = c.crew?.sessions[0]?.seats ?? [];
        for (const s of seats) if (s.id === "RETRO-1") s.mode = "scratch";
        return c;
      };
      it("retro: a review with a review seat, a push and a queued review of it", () => {
        queueReview();
        expect(waitOf(withReviewSeat())).toBe("retro");
      });
      it("null: a review with no review seat", () => {
        queueReview();
        expect(waitOf(withCrew())).toBeNull();
      });
      it("null: a reported review the seat is fixing", () => {
        const id = queueReview();
        store.setReviewState(id, ["queued"], "running", { at: NOW, runId: "rr" });
        store.recordFindings(id, "rr", {
          verdict: { spec: "pass", quality: "fail" },
          summary: "s",
          findings: [
            { severity: "Important", file: "a.ts", line: 1, summary: "s", scenario: "w", fix: "f" },
          ],
          at: NOW,
        });
        store.claimLine(`fix:c1:1:${id}`, {
          runId: "c1",
          seatId: "GUIDO-1",
          origin: "engine",
          text: "fix",
          at: NOW,
        });
        expect(waitOf(withReviewSeat())).toBeNull();
      });
      it("null: working, and an ended run", () => {
        start({ phase: "working" });
        expect(waitOf(withCrew())).toBeNull();
        store.upsertRun(crewRun({ status: "ok", endedAt: NOW - MIN }));
        store.setRunLoop("c1", loopOf({ phase: "ci" }));
        expect(waitOf(withCrew())).toBeNull();
      });
    });

    describe("tries", () => {
      const triesOf = (c: CcConfig) => rowOf(c, "GUIDO-1")?.loop?.tries;
      it("ci: the CI try", () => {
        store.upsertRun(crewRun());
        store.setSeatSession(seat({}));
        store.setRunLoop("c1", loopOf({ phase: "ci", ciFails: 1 }));
        expect(triesOf(withCrew())).toEqual({ n: 2, max: 3, failures: 1, runs: 0 });
      });
      it("review: the round, from the fix lines claimed this epoch", () => {
        store.upsertRun(crewRun());
        store.setSeatSession(seat({}));
        store.setRunLoop("c1", loopOf({ phase: "review", epoch: 0 }));
        store.claimLine("fix:c1:0:7", {
          runId: "c1",
          seatId: "GUIDO-1",
          origin: "engine",
          text: "fix",
          at: NOW,
        });
        expect(triesOf(withCrew())).toEqual({ n: 2, max: 3 });
      });
      it("working: none", () => {
        store.upsertRun(crewRun());
        store.setSeatSession(seat({}));
        store.setRunLoop("c1", loopOf({ phase: "working" }));
        expect(triesOf(withCrew())).toBeNull();
      });
    });
  });

  it("a running seat stalls after STALL_MS without output", () => {
    const c = withCrew();
    store.upsertRun(crewRun());
    store.setSeatSession(seat({}));
    store.setDigest("c1", digest({ lastEventAt: NOW - 11 * MIN }));
    expect(rowOf(c, "GUIDO-1")).toMatchObject({ hudState: "stalled", stateSince: NOW - MIN });
    store.setDigest("c1", digest({ lastEventAt: NOW - 9 * MIN }));
    expect(rowOf(c, "GUIDO-1")?.hudState).toBe("running");
  });

  it("an idle seat without a report still raises a stall item", () => {
    const c = withCrew();
    store.upsertRun(crewRun());
    store.setRunLoop("c1", { ...NEW_LOOP, phase: "working" });
    store.setSeatSession(seat({ state: "idle", updatedAt: NOW - 11 * MIN }));
    store.setSeatTurnEnded("GUIDO-1", NOW - 11 * MIN);
    expect(rowOf(c, "GUIDO-1")).toMatchObject({
      hudState: "stalled",
      lastOutputAt: null,
      stateSince: NOW - MIN,
    });
    expect(attentionItems(c, store, NOW)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: "GUIDO-1",
          key: `stall:GUIDO-1:c1:${NOW - MIN}`,
          at: NOW - MIN,
        }),
      ]),
    );
  });

  it.each([
    ["ci", "CI"],
    ["review", "review"],
  ] as const)(
    "a reported and pushed %s run waits on %s without raising a stall",
    (phase, label) => {
      const c = withCrew();
      store.upsertRun(crewRun());
      store.setSeatSession(seat({ state: "idle", updatedAt: NOW - 11 * MIN }));
      store.setRunLoop("c1", { ...NEW_LOOP, phase, reportedEvidenceId: 1 });
      store.setRunPush({ runId: "c1", sha: "abc123", at: NOW - 2 * MIN });

      expect(rowOf(c, "GUIDO-1")).toMatchObject({
        hudState: "waiting",
        note: `waiting on ${label}`,
      });
      expect(attentionItems(c, store, NOW).some((item) => item.agentId === "GUIDO-1")).toBe(false);
    },
  );

  it("a seat's background task does not stretch its stall: stateSince is never in the future", () => {
    const c = withCrew();
    store.upsertRun(crewRun());
    store.setSeatSession(seat({}));
    store.setDigest(
      "c1",
      digest({
        lastEventAt: NOW - 11 * MIN,
        background: [{ taskId: "b1", description: "sleep", type: "local_bash" }],
      }),
    );
    const row = rowOf(c, "GUIDO-1");
    expect(row).toMatchObject({ hudState: "stalled", stateSince: NOW - MIN });
    expect(row?.stateSince).toBeLessThanOrEqual(NOW);
  });

  it("a stall never began before its run did", () => {
    // silent for 15 min by an old event, but the run only started 2 min ago
    store.upsertRun(run({ startedAt: NOW - 2 * MIN }));
    store.setDigest("r1", digest({ lastEventAt: NOW - 15 * MIN }));
    expect(rowOf(withCrew(), "shop-app-ta")).toMatchObject({
      hudState: "stalled",
      stateSince: NOW - 2 * MIN,
    });
  });

  it("carries the seat's reason, and maps parked, stopped and error", () => {
    const c = withCrew();
    store.upsertRun(crewRun());
    store.setSeatSession(seat({ state: "parked", reason: "rate limited until 14:00" }));
    expect(rowOf(c, "GUIDO-1")).toMatchObject({
      hudState: "parked",
      note: "rate limited until 14:00",
    });
    store.setSeatSession(seat({ state: "stopped", reason: null, runId: null }));
    expect(rowOf(c, "GUIDO-1")?.hudState).toBe("stopped");
    store.setSeatSession(seat({ state: "error", reason: "process exited 1" }));
    expect(rowOf(c, "GUIDO-1")).toMatchObject({
      hudState: "error",
      sourceError: "process exited 1",
    });
  });

  describe("a seat's error once it is dealt with (#2577)", () => {
    const ended = (): Run => crewRun({ endedAt: NOW - 2 * MIN, status: "failed" });
    const errored = (over: Partial<SeatSessionRow> = {}): SeatSessionRow =>
      seat({ state: "error", reason: "the Claude process in cmux ended", ...over });

    it("reads idle once FLIGHT dismisses the error item", () => {
      const c = withCrew();
      store.upsertRun(ended());
      store.setSeatSession(errored({ updatedAt: NOW - MIN }));
      expect(rowOf(c, "GUIDO-1")?.hudState).toBe("error");
      store.ack([`error:GUIDO-1:${NOW - MIN}`], NOW);
      expect(rowOf(c, "GUIDO-1")?.hudState).toBe("idle");
    });

    it("reads idle 30 minutes after the error, not before", () => {
      const c = withCrew();
      store.upsertRun(ended());
      store.setSeatSession(
        errored({ updatedAt: NOW - 30 * MIN + 1, errorSince: NOW - 30 * MIN + 1 }),
      );
      expect(rowOf(c, "GUIDO-1")?.hudState).toBe("error");
      store.setSeatSession(seat({ state: "idle" }));
      store.setSeatSession(errored({ updatedAt: NOW - 30 * MIN }));
      expect(rowOf(c, "GUIDO-1")?.hudState).toBe("idle");
    });

    it("turns stateInputs when the error is dismissed or ages out, so the scheduler records the idle turn", () => {
      const c = withCrew();
      store.upsertRun(ended());
      store.setSeatSession(errored({ updatedAt: NOW - MIN, errorSince: NOW - MIN }));
      const shown = stateInputs(c, store, NOW);
      expect(stateInputs(c, store, NOW)).toBe(shown);
      store.ack([`error:GUIDO-1:${NOW - MIN}`], NOW);
      const dismissed = stateInputs(c, store, NOW);
      expect(dismissed).not.toBe(shown);
      store.setSeatSession(errored({ updatedAt: NOW - MIN, errorSince: NOW - MIN, reason: "x" }));
      store.setSeatSession(errored({ updatedAt: NOW - 2 * MIN, errorSince: NOW - 2 * MIN }));
      expect(stateInputs(c, store, NOW + 30 * MIN)).not.toBe(stateInputs(c, store, NOW));
    });

    it("leaves an errored seat with a live run unchanged", () => {
      const c = withCrew();
      store.upsertRun(crewRun());
      store.setSeatSession(errored({ updatedAt: NOW - 2 * HOUR, errorSince: NOW - 2 * HOUR }));
      store.ack([`error:GUIDO-1:${NOW - 2 * HOUR}`], NOW);
      expect(rowOf(c, "GUIDO-1")?.hudState).toBe("error");
    });
  });

  it("an error seat is an error attention item; a stalled one a stall item", () => {
    const c = withCrew();
    store.upsertRun(crewRun());
    store.setSeatSession(
      seat({ state: "error", reason: "process exited 1", updatedAt: NOW - MIN }),
    );
    const err = attentionItems(c, store, NOW).find((i) => i.agentId === "GUIDO-1");
    expect(err).toMatchObject({
      kind: "error",
      key: `error:GUIDO-1:${NOW - MIN}`,
      text: "process exited 1",
      repoId: "shop-app",
    });
    store.setSeatSession(seat({}));
    store.setDigest("c1", digest({ lastEventAt: NOW - 11 * MIN }));
    const stall = attentionItems(c, store, NOW).find((i) => i.agentId === "GUIDO-1");
    expect(stall).toMatchObject({ kind: "stalled", key: `stall:GUIDO-1:c1:${NOW - 11 * MIN}` });
  });

  it("carries a stalled call's command, elapsed time and last transcript write into Attention", () => {
    const c = withCrew();
    store.upsertRun(crewRun());
    store.setSeatSession(seat({}));
    store.setDigest(
      "c1",
      digest({
        lastEventAt: NOW - 11 * MIN,
        liveTool: {
          name: "Bash",
          since: NOW - 42 * MIN,
          detail: "until [ -s out ]; do sleep 5; done",
          command: "until [ -s out ]; do sleep 5; done",
        },
      }),
    );
    expect(attentionItems(c, store, NOW).find((i) => i.agentId === "GUIDO-1")).toMatchObject({
      key: `stall:GUIDO-1:c1:${NOW - 11 * MIN}`,
      at: NOW - 11 * MIN,
      text: "No output · in Bash for 42m: until [ -s out ]; do sleep 5; done · transcript last written 11m ago",
    });
  });

  it("firstRunToday counts a crew run", () => {
    const c = withCrew();
    store.upsertRun(crewRun({ startedAt: NOW - 2 * HOUR }));
    expect(crew(c, store, NOW).firstRunToday).toBe(NOW - 2 * HOUR);
  });
});

describe("crew items: strays, questions, crew errors and the test lock", () => {
  const withCrew = (): CcConfig => ({
    ...config,
    crew: {
      worktrees: join(dir, "crew-wt"),
      maxSeats: 4,
      sessions: [
        {
          id: "shop-app-1",
          repoId: "shop-app",
          checkout: join(dir, "crew-co"),
          seats: [
            {
              id: "GUIDO-1",
              role: "GUIDO",
              accountId: "claude-main",
              model: "sonnet",
              area: ["apps/**"],
            },
            {
              id: "GUIDO-2",
              role: "GUIDO",
              accountId: "claude-main",
              model: "sonnet",
              area: ["web/**"],
            },
          ],
        },
      ],
    },
  });
  const seat = (seatId: string, runId: string, over: Partial<SeatSessionRow> = {}) =>
    store.setSeatSession({
      seatId,
      runId,
      cliSessionId: null,
      state: "running",
      reason: null,
      worktree: null,
      updatedAt: NOW - 30 * MIN,
      ...over,
    });
  const crewRun = (id: string, agentId: string) =>
    store.upsertRun(run({ id, agentId, repoId: "shop-app", startedAt: NOW - HOUR }));
  const items = (c: CcConfig, lock: TestLockState = NO_LOCK) =>
    attentionItems(c, store, NOW, lock).filter((i) => i.agentId?.startsWith("GUIDO"));

  it("lists a seat's open question until it is answered", () => {
    const c = withCrew();
    const id = store.addQuestion({
      agentId: "GUIDO-1",
      runId: "c1",
      text: "Lanes per customer?",
      at: NOW - MIN,
    });
    expect(items(c)).toEqual([
      expect.objectContaining({
        key: `ask:${id}`,
        kind: "question",
        agentId: "GUIDO-1",
        repoId: "shop-app",
        text: "GUIDO-1 asks: Lanes per customer?",
        at: NOW - MIN,
      }),
    ]);
    expect(items(c)[0]).not.toHaveProperty("path");
    expect(items(c)[0]).not.toHaveProperty("sessionId");
    store.answerQuestions("GUIDO-1", NOW);
    expect(items(c)).toEqual([]);
  });

  it("FLIGHT holds a question for 20 minutes", () => {
    const base = withCrew();
    const session = base.crew?.sessions[0];
    if (session === undefined) throw new Error("no session");
    const c: CcConfig = {
      ...base,
      crew: {
        ...base.crew,
        worktrees: join(dir, "crew-wt"),
        maxSeats: 4,
        sessions: [
          {
            ...session,
            seats: [
              ...session.seats,
              { id: "FLIGHT-1", role: "FLIGHT", accountId: "claude-main", model: "opus", area: [] },
            ],
          },
        ],
      },
    };
    const asked = (agentId: string, runId: string) =>
      store.addQuestion({ agentId, runId, text: "Lanes?", at: NOW - 5 * MIN });
    const keys = (at: number) =>
      attentionItems(c, store, at)
        .filter((i) => i.kind === "question" && i.owner === "operator")
        .map((i) => i.key);
    store.upsertRun(run({ id: "f1", agentId: "FLIGHT-1", repoId: "shop-app" }));
    store.upsertRun(
      run({ id: "c1", agentId: "GUIDO-1", repoId: "shop-app", ticket: "shop-app#5" }),
    );
    const flightRow = (over: Partial<SeatSessionRow>) =>
      store.setSeatSession({
        seatId: "FLIGHT-1",
        runId: "f1",
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: null,
        updatedAt: NOW,
        ...over,
      });
    flightRow({});
    store.replaceEscalations("shop-app", [escalation({ openedAt: NOW })]);
    store.raiseNote({
      key: "triage",
      kind: "flag",
      runId: null,
      seatId: null,
      repoId: null,
      text: "Update needs approval",
      at: NOW,
    });
    const newKeys = ["esc:shop-app#9", "note:triage"];
    for (const key of newKeys) {
      expect(attentionItems(c, store, NOW).find((i) => i.key === key)).toMatchObject({
        owner: "flight",
        flightTriage: "waiting",
      });
      // a decision and a flag are the operator's calls, but only through FLIGHT's brief: missed
      // unbriefed, they fail the Needs you entry check and the not-triaging alert counts them (#1543)
      const late = attentionItems(c, store, NOW + FLIGHT_TRIAGE_WAIT_MS);
      expect(late.find((i) => i.key === key)).toMatchObject({
        owner: "flight",
        flightTriage: "missed",
      });
      expect(late.find((i) => i.key === FLIGHT_NOT_TRIAGING_KEY)?.notTriaging?.keys).toContain(key);
    }
    flightRow({ state: "parked" });
    expect(attentionItems(c, store, NOW).find((i) => i.key === "note:triage")).toMatchObject({
      owner: "flight",
      flightTriage: "down",
    });
    flightRow({});
    const id = asked("GUIDO-1", "c1");
    const own = asked("FLIGHT-1", "f1");
    const flight = (at: number) =>
      attentionItems(c, store, at)
        .filter((i) => i.kind === "question" && i.owner === "flight")
        .map((i) => [i.key, i.flightTriage]);
    // a seat's question is FLIGHT's from the start; FLIGHT's own (from before #758) has no brief,
    // so the Needs you entry check keeps it with FLIGHT (#1543)
    expect(keys(NOW)).toEqual([]);
    expect(flight(NOW)).toEqual([
      [`ask:${id}`, "waiting"],
      [`ask:${own}`, "handling"],
    ]);
    // 20 minutes old: missed, and still FLIGHT's
    expect(keys(NOW + 15 * MIN)).toEqual([]);
    expect(flight(NOW + 15 * MIN)).toEqual([
      [`ask:${id}`, "missed"],
      [`ask:${own}`, "handling"],
    ]);
    // passed without a brief (before #758): still FLIGHT's to brief
    store.passQuestion(id, NOW);
    expect(keys(NOW)).toEqual([]);
    // FLIGHT's brief for the operator is the only way it becomes theirs
    store.addBrief({
      key: `ask:${id}`,
      context: "A seat needs a product call from you.",
      ask: "One lane per customer?",
      recommendation: "Yes.",
      options: TWO_OPTIONS,
      basis: "product direction",
      at: NOW,
      for: "operator",
    });
    expect(keys(NOW)).toEqual([`ask:${id}`]);
    // the page never shows the seat as the asker: FLIGHT asks it (#1510)
    expect(attentionItems(c, store, NOW).find((i) => i.key === `ask:${id}`)).toMatchObject({
      asker: "FLIGHT-1",
      agentId: "GUIDO-1",
    });
    // FLIGHT stopped: a new question stays FLIGHT's, marked down, and the stopped item counts it
    const held = asked("GUIDO-1", "c1");
    flightRow({ runId: null, state: "stopped" });
    expect(keys(NOW)).not.toContain(`ask:${held}`);
    // FLIGHT's own unbriefed question stays FLIGHT's and is not work waiting on it (#1543)
    expect(flight(NOW)).toEqual([
      [`ask:${own}`, "handling"],
      [`ask:${held}`, "down"],
    ]);
    expect(
      attentionItems(c, store, NOW).find((i) => i.key === FLIGHT_NOT_TRIAGING_KEY)?.notTriaging,
    ).toMatchObject({
      cause: "stopped",
      // the unbriefed decision and flag from above are counted too
      keys: [`ask:${held}`, "esc:shop-app#9", "note:triage"],
    });
  });

  it("passes the configured seat ids to the Needs you entry check", () => {
    const base = withCrew();
    const session = base.crew?.sessions[0];
    if (session === undefined) throw new Error("no session");
    const c: CcConfig = {
      ...base,
      crew: {
        ...base.crew,
        worktrees: join(dir, "crew-wt"),
        maxSeats: 4,
        sessions: [
          {
            ...session,
            seats: [
              ...session.seats,
              { id: "FLIGHT-1", role: "FLIGHT", accountId: "claude-main", model: "opus", area: [] },
            ],
          },
        ],
      },
    };
    store.upsertRun(run({ id: "f1", agentId: "FLIGHT-1", repoId: "shop-app" }));
    store.upsertRun(
      run({ id: "c1", agentId: "GUIDO-1", repoId: "shop-app", ticket: "shop-app#5" }),
    );
    store.setSeatSession({
      seatId: "FLIGHT-1",
      runId: "f1",
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: NOW,
    });
    const id = store.addQuestion({
      agentId: "GUIDO-1",
      runId: "c1",
      text: "Lanes?",
      at: NOW - 5 * MIN,
    });
    store.addBrief({
      key: `ask:${id}`,
      context: "A seat needs a product call from you before it can carry on.",
      ask: "Should GUIDO-1 carry on?",
      recommendation: "Yes.",
      options: TWO_OPTIONS,
      basis: "product direction",
      at: NOW,
      for: "operator",
    });
    const item = attentionItems(c, store, NOW).find((i) => i.key === `ask:${id}`);
    expect(item?.owner).toBe("flight");
    expect(item?.returned).toContain("the question has a seat id: say it in words");
  });

  it("FLIGHT triages questions from every session", () => {
    const base = withCrew();
    const session = base.crew?.sessions[0];
    if (session === undefined) throw new Error("no session");
    const c: CcConfig = {
      ...base,
      crew: {
        ...base.crew,
        worktrees: join(dir, "crew-wt"),
        maxSeats: 4,
        sessions: [
          {
            ...session,
            seats: [
              ...session.seats,
              { id: "FLIGHT-1", role: "FLIGHT", accountId: "claude-main", model: "opus", area: [] },
            ],
          },
          {
            ...session,
            id: "other",
            seats: [
              { id: "GUIDO-9", role: "GUIDO", accountId: "claude-main", model: "opus", area: [] },
            ],
          },
        ],
      },
    };
    store.upsertRun(run({ id: "f1", agentId: "FLIGHT-1", repoId: "shop-app" }));
    store.setSeatSession({
      seatId: "FLIGHT-1",
      runId: "f1",
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: NOW,
    });
    const asked = (agentId: string) =>
      store.addQuestion({ agentId, runId: "c1", text: "Lanes?", at: NOW - 5 * MIN });
    const mine = asked("GUIDO-1");
    const other = asked("GUIDO-9");
    const keys = attentionItems(c, store, NOW)
      .filter((i) => i.kind === "question" && i.owner === "operator")
      .map((i) => i.key);
    expect(keys).toEqual([]);
    expect(keys).not.toContain(`ask:${other}`);
    expect(keys).not.toContain(`ask:${mine}`);
  });

  it("shows a seat waiting for the test lock as waiting, never stalled", () => {
    const c = withCrew();
    crewRun("c1", "GUIDO-1");
    crewRun("c2", "GUIDO-2");
    seat("GUIDO-1", "c1");
    seat("GUIDO-2", "c2");
    store.setDigest("c2", digest({ lastEventAt: NOW - 20 * MIN }));
    const lock: TestLockState = {
      holder: { runId: "c1", seatId: "GUIDO-1", command: "pnpm -s test", since: NOW - 5 * MIN },
      waiting: [{ runId: "c2", seatId: "GUIDO-2", command: "pnpm -s test", since: NOW - 20 * MIN }],
    };
    store.setDigest("c1", digest({ lastEventAt: NOW - MIN }));
    const row = crew(c, store, NOW, lock).rows.find((r) => r.id === "GUIDO-2");
    expect(row).toMatchObject({
      hudState: "waiting",
      note: "waiting for the test lock",
      stateSince: NOW - 20 * MIN,
    });
    expect(items(c, lock)).toEqual([]);
    // without the lock's word it is an ordinary stall
    expect(crew(c, store, NOW).rows.find((r) => r.id === "GUIDO-2")?.hudState).toBe("stalled");
  });

  it("counts a lock holder's silence from when it took the lock, not from its wait", () => {
    const c = withCrew();
    crewRun("c1", "GUIDO-1");
    crewRun("c2", "GUIDO-2");
    seat("GUIDO-1", "c1");
    seat("GUIDO-2", "c2");
    store.setDigest("c1", digest({ lastEventAt: NOW - 20 * MIN }));
    store.setDigest("c2", digest({ lastEventAt: NOW - MIN }));
    const lock = (held: number): TestLockState => ({
      holder: {
        runId: "c1",
        seatId: "GUIDO-1",
        command: "pnpm -s test:related",
        since: NOW - held,
      },
      waiting: [],
    });
    const state = (l: TestLockState) =>
      crew(c, store, NOW, l).rows.find((r) => r.id === "GUIDO-1")?.hudState;
    // silent for 20 minutes, but it was granted the lock a moment ago
    expect(state(lock(MIN))).toBe("running");
    // it held the lock and went quiet: a healthy Claude check writes a heartbeat
    expect(state(lock(11 * MIN))).toBe("stalled");
    // another seat's hold does not cover this one
    const other: TestLockState = {
      holder: { runId: "c2", seatId: "GUIDO-2", command: "pnpm -s test", since: NOW - MIN },
      waiting: [],
    };
    expect(state(other)).toBe("stalled");
  });

  it("raises the lock item when the holder has stalled and someone waits", () => {
    const c = withCrew();
    crewRun("c1", "GUIDO-1");
    crewRun("c2", "GUIDO-2");
    seat("GUIDO-1", "c1");
    seat("GUIDO-2", "c2");
    store.setDigest("c1", digest({ lastEventAt: NOW - 11 * MIN }));
    store.setDigest("c2", digest({ lastEventAt: NOW - MIN }));
    const lock: TestLockState = {
      holder: { runId: "c1", seatId: "GUIDO-1", command: "pnpm -s test", since: NOW - 15 * MIN },
      waiting: [{ runId: "c2", seatId: "GUIDO-2", command: "pnpm -s test", since: NOW - 4 * MIN }],
    };
    const lockItems = items(c, lock).filter((i) => i.kind === "lock");
    expect(lockItems).toEqual([
      {
        key: `lock:c1:${NOW - 15 * MIN}`,
        kind: "lock",
        agentId: "GUIDO-1",
        repoId: "shop-app",
        text: "GUIDO-2 waiting for the test lock, held by a stalled run (GUIDO-1)",
        tool: null,
        at: NOW - 11 * MIN,
        url: null,
        escalationId: null,
        ticket: null,
        owner: "operator",
        acked: false,
      },
    ]);
    // the lock sorts first
    expect(attentionItems(c, store, NOW, lock)[0]?.kind).toBe("lock");
    // a holder still printing, or nobody waiting: no lock item
    store.setDigest("c1", digest({ lastEventAt: NOW - MIN }));
    expect(items(c, lock).filter((i) => i.kind === "lock")).toEqual([]);
    store.setDigest("c1", digest({ lastEventAt: NOW - 11 * MIN }));
    expect(items(c, { ...lock, waiting: [] }).filter((i) => i.kind === "lock")).toEqual([]);
  });

  describe("leftovers of finished work (#1811)", () => {
    const DAY = 24 * HOUR;
    const raise = (key: string, runId: string) =>
      store.raiseNote({
        key,
        kind: "flag",
        runId,
        seatId: "GUIDO-1",
        repoId: "shop-app",
        text: "a note",
        // inside the 14 days after which any item is settled (#2285)
        at: NOW - 10 * DAY,
      });
    const setup = (over: Partial<Run>) => {
      store.replaceBoard("shop-app", [boardItem({ issueNumber: 5, closed: true })]);
      store.upsertRun(
        run({
          id: "c1",
          agentId: "GUIDO-1",
          ticket: "shop-app#5",
          startedAt: NOW - 21 * DAY,
          ...over,
        }),
      );
      const id = store.addQuestion({
        agentId: "GUIDO-1",
        runId: "c1",
        text: "Lanes?",
        at: NOW - 10 * DAY,
      });
      raise("old-note", "c1");
      return id;
    };
    const keys = (c: CcConfig) => items(c).map((i) => i.key);
    const putPr = (number: number, state: PullRequestView["state"], mergedAt: number | null) =>
      store.upsertPullRequests(
        "shop-app",
        [
          {
            repoId: "shop-app",
            number,
            title: "pr",
            url: `https://github.com/o/shop-app/pull/${number}`,
            branch: `b${number}`,
            ticket: null,
            state,
            isDraft: false,
            review: null,
            ci: null,
            createdAt: NOW - DAY,
            updatedAt: NOW - DAY,
            mergedAt,
            headSha: null,
            mergeable: null,
          },
        ],
        NOW,
      );

    it("an ended run with a closed ticket leaves no question or note", () => {
      const id = setup({ endedAt: NOW - 20 * DAY, status: "ok" });
      expect(keys(withCrew())).not.toContain(`ask:${id}`);
      expect(keys(withCrew())).not.toContain("note:old-note");
    });

    it("a live run's question and note still show", () => {
      const id = setup({});
      // a ticket closed since they were raised settles them (#2285): this one is open
      store.replaceBoard("shop-app", [boardItem({ issueNumber: 5 })]);
      expect(keys(withCrew())).toEqual(expect.arrayContaining([`ask:${id}`, "note:old-note"]));
    });

    it("a run ended under 7 days ago on an open ticket keeps its question; past 7 days it goes", () => {
      store.replaceBoard("shop-app", [boardItem({ issueNumber: 5 })]);
      store.upsertRun(
        run({
          id: "c1",
          agentId: "GUIDO-1",
          ticket: "shop-app#5",
          endedAt: NOW - 2 * DAY,
          status: "ok",
        }),
      );
      const id = store.addQuestion({
        agentId: "GUIDO-1",
        runId: "c1",
        text: "Lanes?",
        at: NOW - 2 * DAY,
      });
      expect(keys(withCrew())).toContain(`ask:${id}`);
      store.upsertRun(
        run({
          id: "c1",
          agentId: "GUIDO-1",
          ticket: "shop-app#5",
          endedAt: NOW - 8 * DAY,
          status: "ok",
        }),
      );
      expect(keys(withCrew())).not.toContain(`ask:${id}`);
    });

    it("the unfiled minor findings flag outlives its merged run", () => {
      store.replaceBoard("shop-app", [boardItem({ issueNumber: 5 })]);
      store.upsertRun(
        run({
          id: "c1",
          agentId: "GUIDO-1",
          ticket: "shop-app#5",
          endedAt: NOW - MIN,
          status: "ok",
          loop: { ...NEW_LOOP, phase: "done", prNumber: 12 },
        }),
      );
      putPr(12, "merged", NOW - MIN);
      raise("c1:file-minor", "c1");
      expect(keys(withCrew())).toContain("note:c1:file-minor");
    });

    it("the cleanup pass sets the question aside, and releases a hold and a park, each with a hub event", async () => {
      const id = setup({
        endedAt: NOW - 20 * DAY,
        status: "ok",
        loop: {
          ...NEW_LOOP,
          phase: "parked",
          hold: {
            kind: "ended",
            reason: "run ended (stopped)",
            ended: true,
            worktree: null,
            wake: false,
          },
          mergeHold: { by: "FLIGHT", reason: "wait", at: NOW - 21 * DAY },
        },
      });
      store.upsertRun(
        run({
          id: "live",
          agentId: "GUIDO-2",
          ticket: "shop-app#6",
          loop: { ...NEW_LOOP, mergeHold: { by: "FLIGHT", reason: "wait", at: NOW } },
        }),
      );
      store.replaceBoard("shop-app", [
        boardItem({ issueNumber: 5, closed: true }),
        boardItem({ issueNumber: 6 }),
      ]);
      putPr(13, "open", null);
      const parkedEnded = {
        kind: "ended",
        reason: "run ended (stopped)",
        ended: true,
      };
      store.upsertRun(
        run({
          id: "held",
          agentId: "GUIDO-2",
          ticket: "shop-app#6",
          endedAt: NOW - DAY,
          status: "ok",
          loop: {
            ...NEW_LOOP,
            prNumber: 13,
            phase: "parked",
            hold: { ...parkedEnded, worktree: null, wake: false },
            mergeHold: { by: "FLIGHT", reason: "wait", at: NOW - DAY },
          },
        }),
      );
      const cleared = await clearLeftovers({ store, config: withCrew(), now: NOW });
      expect(cleared).toHaveLength(3);
      expect(store.run("held")?.loop?.mergeHold).not.toBeNull();
      expect(store.run("held")?.loop?.hold?.kind).toBeTruthy();
      expect(store.question(id)).toMatchObject({ answeredAt: null });
      expect(store.openQuestions().map((q) => q.id)).not.toContain(id);
      expect(store.asideQuestions().map((q) => q.id)).toContain(id);
      const ended = store.run("c1")?.loop;
      expect(ended?.mergeHold).toBeNull();
      expect(ended?.hold?.kind ?? null).toBeNull();
      expect(store.endedRunsWithHoldOrPark().map((r) => r.id)).toEqual(["held"]);
      expect(store.run("live")?.loop?.mergeHold).not.toBeNull();
      expect(store.hubEvents(0).map((e) => e.text)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("merge hold"),
          expect.stringContaining("parked"),
        ]),
      );
      expect(await clearLeftovers({ store, config: withCrew(), now: NOW })).toEqual([]);
    });
  });
});

describe("the engine's notes in Needs you", () => {
  const note = (key: string, kind: "blocked" | "review" | "flag" | "ratelimit", at = NOW - MIN) =>
    store.raiseNote({
      key,
      kind,
      runId: "r1",
      seatId: "guido-1",
      repoId: "shop-app",
      text: `text of ${key}`,
      at,
    });
  const noteItems = () =>
    attentionItems(config, store, NOW).filter((i) => i.key.startsWith("note:"));

  it("shows each kind with its note's text, and drops it when the note clears", () => {
    note("blocked:r1:0", "blocked", NOW - 4 * MIN);
    note("review:r1:abc", "review", NOW - 3 * MIN);
    note("flag:r1:diagnostic", "flag", NOW - 2 * MIN);
    note("ratelimit:r1", "ratelimit", NOW - MIN);
    expect(noteItems().map((i) => [i.key, i.kind, i.text, i.agentId, i.repoId])).toEqual([
      ["note:blocked:r1:0", "blocked", "text of blocked:r1:0", "guido-1", "shop-app"],
      ["note:review:r1:abc", "review", "text of review:r1:abc", "guido-1", "shop-app"],
      ["note:flag:r1:diagnostic", "flag", "text of flag:r1:diagnostic", "guido-1", "shop-app"],
      ["note:ratelimit:r1", "ratelimit", "text of ratelimit:r1", "guido-1", "shop-app"],
    ]);
    expect(ATTENTION_LABEL.ratelimit).toBe("Rate-limited");
    store.clearNote("review:r1:abc", NOW);
    store.clearNote("ratelimit:r1", NOW);
    expect(noteItems().map((i) => i.kind)).toEqual(["blocked", "flag"]);
    store.clearNotesFor("r1", NOW);
    expect(noteItems()).toEqual([]);
  });

  it("links a run's note to its ticket and PR", () => {
    store.upsertRun({
      id: "r1",
      agentId: "guido-1",
      repoId: "shop-app",
      seq: 1,
      startedAt: NOW - HOUR,
      endedAt: null,
      status: "running",
      sessionId: null,
      model: null,
      branch: "feature/7-x",
      ticket: "shop-app#7",
      costUsd: null,
      tokens: null,
      transcriptPath: "",
      prs: [],
      summary: null,
      loop: { ...NEW_LOOP, prNumber: 12 },
    });
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 12,
          title: "t",
          url: "https://github.com/o/shop-app/pull/12",
          branch: "feature/7-x",
          ticket: "shop-app#7",
          state: "open",
          isDraft: true,
          review: null,
          ci: "passing",
          createdAt: NOW - HOUR,
          updatedAt: NOW - MIN,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      NOW,
    );
    note("review:r1:abc", "review");
    expect(noteItems()[0]).toMatchObject({
      ticket: "shop-app#7",
      url: "https://github.com/o/shop-app/pull/12",
    });
  });

  const endedRun = (over: Partial<Run> = {}, loop: Partial<RunLoop> = {}) =>
    store.upsertRun({
      id: "r1",
      agentId: "guido-1",
      repoId: "shop-app",
      seq: 1,
      startedAt: NOW - HOUR,
      endedAt: NOW - MIN,
      status: "failed",
      sessionId: null,
      model: null,
      branch: "feature/7-x",
      ticket: "shop-app#7",
      costUsd: null,
      tokens: null,
      transcriptPath: "",
      prs: [],
      summary: null,
      loop: {
        ...NEW_LOOP,
        phase: "parked",
        prNumber: 12,
        hold: {
          kind: "ended",
          reason: "run ended (stopped)",
          ended: true,
          worktree: null,
          wake: false,
        },
        ...loop,
      },
      ...over,
    });
  const pr12 = (state: "open" | "merged" | "closed") =>
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 12,
          title: "t",
          url: "https://github.com/o/shop-app/pull/12",
          branch: "feature/7-x",
          ticket: "shop-app#7",
          state,
          isDraft: false,
          review: null,
          ci: "passing",
          createdAt: NOW - HOUR,
          updatedAt: NOW - MIN,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      NOW,
    );
  const keys = () => noteItems().map((i) => i.key);
  const KEY = "note:blocked:r1:0";

  it("leaves out an ended park whose PR was merged or closed", () => {
    store.replaceBoard("shop-app", [boardItem({ issueNumber: 7 })]);
    endedRun();
    note("blocked:r1:0", "blocked");
    pr12("open");
    expect(keys()).toEqual([KEY]);
    pr12("merged");
    expect(keys()).toEqual([]);
    pr12("closed");
    expect(keys()).toEqual([]);
  });

  it("leaves out an ended park whose ticket is closed, gone from the board, or in a repo no longer configured", () => {
    endedRun({}, { prNumber: null });
    note("blocked:r1:0", "blocked");
    store.replaceBoard("shop-app", [boardItem({ issueNumber: 7, closed: true })]);
    expect(keys()).toEqual([]);
    store.replaceBoard("shop-app", [boardItem({ issueNumber: 8 })]);
    expect(keys()).toEqual([]);
    store.replaceBoard("shop-app", [boardItem({ issueNumber: 7 })]);
    expect(keys()).toEqual([KEY]);
    endedRun({ repoId: "old-repo", ticket: "old-repo#225" }, { prNumber: null });
    expect(keys()).toEqual([]);
  });

  it("finds an ended park's PR by its branch when the loop has no PR number", () => {
    store.replaceBoard("shop-app", [boardItem({ issueNumber: 7 })]);
    endedRun({}, { prNumber: null });
    note("blocked:r1:0", "blocked");
    pr12("open");
    expect(keys()).toEqual([KEY]);
    pr12("merged");
    expect(keys()).toEqual([]);
  });

  it("does not decode an unrelated closed PR's historical check payload to show an active park", () => {
    store.replaceBoard("shop-app", [boardItem({ issueNumber: 7 })]);
    endedRun();
    note("blocked:r1:0", "blocked");
    pr12("open");
    const current = store.pullRequest("shop-app", 12);
    if (!current) throw new Error("Missing fixture PR");
    store.upsertPullRequests(
      "shop-app",
      [{ ...current, number: 99, branch: "historical/99", state: "closed" }],
      NOW,
    );
    const db = new DatabaseSync(join(dir, "mc.sqlite"));
    try {
      db.prepare("UPDATE pull_requests SET checks = ? WHERE repo_id = ? AND number = ?").run(
        "unreadable historical checks",
        "shop-app",
        99,
      );
    } finally {
      db.close();
    }
    expect(keys()).toEqual([KEY]);
    expect(noteItems()[0]).toMatchObject({
      ticket: "shop-app#7",
      url: "https://github.com/o/shop-app/pull/12",
    });
  });

  it("ignores older uses of a branch but takes the newest PR created for the ended run", () => {
    store.replaceBoard("shop-app", [boardItem({ issueNumber: 7 })]);
    endedRun({}, { prNumber: null });
    note("blocked:r1:0", "blocked");
    pr12("open");
    const current = store.pullRequest("shop-app", 12);
    if (!current) throw new Error("Missing fixture PR");
    store.upsertPullRequests(
      "shop-app",
      [{ ...current, number: 13, createdAt: NOW - 2 * HOUR, state: "closed" }],
      NOW,
    );
    expect(keys()).toEqual([KEY]);
    store.upsertPullRequests(
      "shop-app",
      [{ ...current, number: 14, createdAt: NOW - MIN, state: "closed" }],
      NOW,
    );
    expect(keys()).toEqual([]);
  });

  it("keeps an ended park while its repo's board is unread", () => {
    endedRun({}, { prNumber: null });
    note("blocked:r1:0", "blocked");
    expect(keys()).toEqual([KEY]);
  });

  it("keeps a park that is not ended, even with its PR merged", () => {
    endedRun(
      { endedAt: null, status: "running" },
      {
        hold: {
          kind: "refused",
          reason: "Push refused.",
          ended: false,
          worktree: null,
          wake: false,
        },
      },
    );
    note("blocked:r1:0", "blocked");
    pr12("merged");
    expect(keys()).toEqual([KEY]);
  });

  it("a dismissed note stays dismissed", () => {
    note("blocked:r1:0", "blocked");
    expect(keys()).toEqual([KEY]);
    expect(store.dismissNote("blocked:r1:0", NOW)).toBe(true);
    expect(keys()).toEqual([]);
    note("blocked:r1:0", "blocked");
    expect(keys()).toEqual([]);
  });

  it("a new park of the same run is listed again", () => {
    note("blocked:r1:0", "blocked");
    store.dismissNote("blocked:r1:0", NOW);
    store.clearNote("blocked:r1:0", NOW);
    store.raiseNote({
      key: "blocked:r1:0",
      kind: "blocked",
      runId: "r1",
      seatId: "guido-1",
      repoId: "shop-app",
      text: "shop-app#7 parked: Push refused.",
      at: NOW,
    });
    expect(noteItems().map((i) => [i.key, i.text])).toEqual([
      [KEY, "shop-app#7 parked: Push refused."],
    ]);
  });
});

describe("crew heartbeat", () => {
  it("fetches each whole-hub event query once for multiple rows and keeps their events separate", () => {
    config.loops.forEach((agent, i) => {
      const runId = `r${i}`;
      store.upsertRun(run({ id: runId, agentId: agent.id }));
      store.addRunCommit({
        runId,
        repoId: agent.repoId,
        branch: "work",
        sha: `sha${i}`,
        at: NOW - (i + 1) * MIN,
      });
      store.addLockHold({
        runId,
        seatId: agent.id,
        toolUseId: `tool${i}`,
        command: "test",
        since: NOW - (i + 2) * MIN,
      });
      store.addComms({
        from: agent.id,
        to: "CAPCOM",
        ticket: null,
        text: "Update",
        at: NOW - (i + 3) * MIN,
      });
    });
    const queries = ["runCommitsSince", "lockRuns", "commsEvidence"] as const;
    const spies = queries.map((query) => vi.spyOn(store, query));
    const rows = crew(config, store, NOW).rows;
    expect(rows).toHaveLength(config.loops.length);
    rows.forEach((row, i) => {
      expect(row.events).toEqual([
        { kind: "message", at: NOW - (i + 3) * MIN },
        { kind: "test", at: NOW - (i + 2) * MIN },
        { kind: "commit", at: NOW - (i + 1) * MIN },
      ]);
    });
    for (const spy of spies) {
      expect(spy).toHaveBeenCalledExactlyOnceWith(NOW - 2 * HOUR);
    }
  });

  it("includes ticketless messages from the seat only within the ticketed run's window", () => {
    store.upsertRun(run({ ticket: "shop-app#42", endedAt: NOW - 5 * MIN, status: "ok" }));
    const message = { from: "shop-app-ta", to: "CAPCOM", ticket: null, text: "Update" };
    for (const at of [NOW - HOUR - 1, NOW - HOUR, NOW - 5 * MIN, NOW - 4 * MIN, NOW + MIN]) {
      store.addComms({ ...message, at });
    }
    store.addComms({ ...message, ticket: "shop-app#42", at: NOW - 10 * MIN });
    store.addComms({ ...message, ticket: "shop-app#99", at: NOW - 9 * MIN });
    store.addComms({ ...message, from: "studio-builder", at: NOW - 8 * MIN });
    expect(rowOf("shop-app-ta")?.events).toEqual([
      { kind: "message", at: NOW - HOUR },
      { kind: "message", at: NOW - 10 * MIN },
      { kind: "message", at: NOW - 5 * MIN },
    ]);
  });

  it("uses real run events, clips the window and does not mix runs", () => {
    store.upsertRun(run({}));
    store.upsertRun(run({ id: "other", agentId: "studio-builder" }));
    store.addRunCommit({
      runId: "r1",
      repoId: "shop-app",
      branch: "work",
      sha: "abc",
      at: NOW - MIN,
    });
    store.setRunPush({ runId: "r1", sha: "abc", at: NOW - 2 * MIN });
    store.addLoopEvent("test", "r1", "CI passed on abc", NOW - 3 * MIN);
    store.addLoopEvent("pr", "r1", "PR #9 opened", NOW - 4 * MIN);
    store.addLoopEvent("park", "r1", "Parked: needs input", NOW - 5 * MIN);
    store.addLoopEvent("old", "r1", "PR #8 opened", NOW - 121 * MIN);
    store.addLoopEvent("future", "r1", "PR #10 opened", NOW + MIN);
    store.addLoopEvent("other", "other", "PR #11 opened", NOW - MIN);
    const row = rowOf("shop-app-ta");
    expect(row?.events).toEqual([
      { kind: "park", at: NOW - 5 * MIN },
      { kind: "pr-opened", at: NOW - 4 * MIN },
      { kind: "test", at: NOW - 3 * MIN },
      { kind: "push", at: NOW - 2 * MIN },
      { kind: "commit", at: NOW - MIN },
    ]);
    expect(row?.stateSince).toBe(NOW - HOUR);
  });
});

it("heartbeat includes completed reviews and sent messages, without counting requests as reviews", () => {
  store.upsertRun(run({}));
  const request = {
    authorRunId: "r1",
    repoId: "shop-app",
    seatId: "retro",
    prNumber: 9,
    sha: "abc",
    epoch: 0,
    attempt: 1,
    round: 1,
    at: NOW - 10 * MIN,
  };
  const id = store.requestReview(request);
  if (id === null) throw new Error("no review");
  store.setReviewState(id, ["queued"], "reported", { at: NOW - 4 * MIN });
  store.requestReview({ ...request, attempt: 2 });
  store.addComms({
    from: "shop-app-ta",
    to: "CAPCOM",
    ticket: null,
    text: "Tests passed",
    at: NOW - 3 * MIN,
  });
  store.addComms({
    from: "CAPCOM",
    to: "shop-app-ta",
    ticket: null,
    text: "Please check",
    at: NOW - 2 * MIN,
  });
  expect(rowOf("shop-app-ta")?.events).toEqual([
    { kind: "review", at: NOW - 4 * MIN },
    { kind: "message", at: NOW - 3 * MIN },
  ]);
});

describe("messages are not Needs you", () => {
  let c: CcConfig;
  beforeEach(() => {
    const seat = (id: string, role: string) => ({
      id,
      role,
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    c = {
      ...config,
      loops: [],
      crew: {
        worktrees: join(dir, "crew-wt"),
        maxSeats: 4,
        sessions: [
          {
            id: "shop-app-1",
            repoId: "shop-app",
            checkout: join(dir, "crew-co"),
            seats: [seat("flight-1", "FLIGHT"), seat("guido-1", "GUIDO")],
          },
        ],
      },
    };
  });
  // a ticket on every line: a question the operator sees must name what it is about (#1543)
  const say = (at: number, from: string, to: string, text: string) =>
    store.addComms({ at, from, to, ticket: "shop-app#5", text });
  const up = (seatId: string) => {
    store.upsertRun(run({ id: `r-${seatId}`, agentId: seatId }));
    store.setSeatSession({
      seatId,
      runId: `r-${seatId}`,
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: NOW - HOUR,
    });
  };
  const chatter = (cfg: CcConfig = c, at = NOW) =>
    attentionItems(cfg, store, at, NO_LOCK, []).filter(
      (i) => i.kind === "tag" || i.kind === "message",
    );

  it("raises no item for a seat's narration on its direct line", () => {
    up("flight-1");
    say(NOW - 10 * MIN, COMMS_CAPCOM, "guido-1", "How is it going?");
    say(NOW - 9 * MIN, "guido-1", COMMS_CAPCOM, "Tests are running.");
    say(NOW - 8 * MIN, "guido-1", COMMS_CAPCOM, "Parser done, moving on to the CLI.");
    expect(chatter()).toEqual([]);
  });

  it("never counts FLIGHT's own summaries, on its direct line or tagged", () => {
    up("flight-1");
    say(NOW - 10 * MIN, COMMS_CAPCOM, "flight-1", "Anything for me?");
    say(NOW - 9 * MIN, "flight-1", COMMS_CAPCOM, "Nothing needs you. Shall I keep watching?");
    say(NOW - 8 * MIN, "flight-1", COMMS_CAPCOM, "@CAPCOM nothing needs you.");
    say(NOW - 7 * MIN, "flight-1", "crew", "@CAPCOM FYI: GUIDO-1 merged #42.");
    expect(chatter()).toEqual([]);
  });

  it("keeps a question FLIGHT tags @CAPCOM with out of Needs you: a question needs a brief (#1543)", () => {
    up("flight-1");
    say(NOW - 9 * MIN, "flight-1", COMMS_CAPCOM, "@CAPCOM nothing else needs you.");
    say(NOW - 8 * MIN, "flight-1", COMMS_CAPCOM, "@CAPCOM merge #551 now, or wait for #498?");
    expect(chatter()).toEqual([
      expect.objectContaining({
        kind: "tag",
        agentId: "flight-1",
        owner: "flight",
        flightTriage: "handling",
        text: "@CAPCOM merge #551 now, or wait for #498?",
        returned: [expect.stringMatching(/^no brief for the operator/)],
      }),
    ]);
    // FLIGHT's digest lists it so FLIGHT can brief it; briefed complete, it reaches Needs you
    const key = chatter()[0]?.key ?? "";
    expect(flightTriageItems(c, store, NOW, null, []).map((i) => i.key)).toContain(key);
    store.addBrief({
      key,
      for: "operator",
      ask: "Merge the dependencies view now, or wait for the older change?",
      context: "Both touch the parser.",
      recommendation: "Wait for #498.",
      options: TWO_OPTIONS,
      basis: "the two PRs",
      at: NOW - 7 * MIN,
    });
    expect(chatter()).toEqual([expect.objectContaining({ key, owner: "operator" })]);
    expect(flightTriageItems(c, store, NOW, null, []).map((i) => i.key)).not.toContain(key);
    // a second question keeps the item and its brief row, but the old ask no longer stands: back
    // to FLIGHT to brief the newest question, never a stale ask shown to the operator
    say(NOW - 2 * MIN, "flight-1", COMMS_CAPCOM, "@CAPCOM and drop #498 after?");
    expect(chatter()).toEqual([
      expect.objectContaining({
        key,
        owner: "flight",
        // owed a rebrief: on FLIGHT's clock, so a missed one is counted under the alert
        flightTriage: "waiting",
        triageDueAt: NOW - 2 * MIN + FLIGHT_TRIAGE_WAIT_MS,
        returned: [FLIGHT_ASKED_AGAIN],
        brief: expect.objectContaining({
          ask: "Merge the dependencies view now, or wait for the older change?",
        }),
      }),
    ]);
    expect(flightTriageItems(c, store, NOW, null, []).map((i) => i.key)).toContain(key);
    // an ack from before FLIGHT wrote again does not clear it
    store.ack([key], NOW - 3 * MIN);
    expect(chatter().find((i) => i.key === key)?.flightTriage).toBe("waiting");
    // a hub start after the line gives FLIGHT a fresh window
    markHubStarted(NOW);
    try {
      expect(chatter().find((i) => i.key === key)?.triageDueAt).toBe(NOW + FLIGHT_TRIAGE_WAIT_MS);
    } finally {
      markHubStarted(null);
    }
    const late = attentionItems(c, store, NOW + FLIGHT_TRIAGE_WAIT_MS);
    expect(late.find((i) => i.key === key)).toMatchObject({
      owner: "flight",
      flightTriage: "missed",
    });
    // the reason for the clock: a missed rebrief is counted under the alert
    expect(late.find((i) => i.key === FLIGHT_NOT_TRIAGING_KEY)?.notTriaging?.keys).toContain(key);
    // FLIGHT not triaging: counted as down
    store.raiseNote({
      key: FLIGHT_DOWN_NOTE_KEY,
      kind: "blocked",
      runId: null,
      seatId: "flight-1",
      repoId: "shop-app",
      text: "FLIGHT is down: it is parked.",
      at: NOW - 10 * MIN,
    });
    expect(chatter().find((i) => i.key === key)?.flightTriage).toBe("down");
    expect(
      attentionItems(c, store, NOW).find((i) => i.key === FLIGHT_NOT_TRIAGING_KEY)?.notTriaging
        ?.keys,
    ).toContain(key);
    store.clearNote(FLIGHT_DOWN_NOTE_KEY, NOW);
    const alertAt = (at: number) =>
      attentionItems(c, store, at).find((i) => i.key === FLIGHT_NOT_TRIAGING_KEY);
    expect(alertAt(NOW + FLIGHT_TRIAGE_WAIT_MS)?.notTriaging?.keys).toContain(key);
    // FLIGHT dismissing it (an ack past the newest line) withdraws it
    store.ack([key], NOW);
    expect(chatter().find((i) => i.key === key)?.flightTriage).toBe("handling");
    expect(flightTriageItems(c, store, NOW, null, []).map((i) => i.key)).not.toContain(key);
    expect(alertAt(NOW + FLIGHT_TRIAGE_WAIT_MS)).toBeUndefined();
    // briefed again after the dismiss: the operator's again (whether a same-ask rebrief reads as
    // unread is #1546, with decision defaults in mind)
    store.addBrief({
      key,
      for: "operator",
      ask: "Merge the dependencies view now, or wait for the older change?",
      context: "Both touch the parser.",
      recommendation: "Yes.",
      options: TWO_OPTIONS,
      basis: "the two PRs",
      at: NOW + MIN,
    });
    expect(chatter(c, NOW + 2 * MIN)).toEqual([
      expect.objectContaining({ key, owner: "operator" }),
    ]);
  });

  it("projects a labelled FLIGHT question to CAPCOM once after its escalation delay", () => {
    up("flight-1");
    const at = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const earlier = store.addComms({
      at: at - COMMS_FLIGHT_ESCALATION_MS - MIN,
      from: "flight-1",
      to: COMMS_CAPCOM,
      ticket: "shop-app#4",
      text: "@CAPCOM should the earlier work wait?",
    });
    if (earlier === null) throw new Error("earlier message was not stored");
    const message = store.addComms({
      at: at - COMMS_FLIGHT_ESCALATION_MS,
      from: "flight-1",
      to: COMMS_CAPCOM,
      ticket: "shop-app#5",
      text: "@CAPCOM approve the dependencies design?",
      label: "question",
    });
    if (message === null) throw new Error("message was not stored");

    expect(
      attentionItems(c, store, at - 1, NO_LOCK, []).filter((item) => item.text === message.text),
    ).toEqual([expect.objectContaining({ key: `comms-open:${message.id}`, kind: "question" })]);
    store.markCommsInboxRead("flight-1", [message.id]);
    const items = attentionItems(c, store, at, NO_LOCK, []);
    expect(items.filter((item) => item.text === message.text)).toEqual([
      expect.objectContaining({ key: `comms-open:${message.id}`, kind: "question" }),
    ]);
    expect(items).toContainEqual(expect.objectContaining({ key: `tag:flight-1:${earlier.id}` }));
  });

  it("keeps an existing tagged brief as the single canonical projection", () => {
    up("flight-1");
    const at = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const message = store.addComms({
      at: at - COMMS_FLIGHT_ESCALATION_MS,
      from: "flight-1",
      to: COMMS_CAPCOM,
      ticket: "shop-app#5",
      text: "@CAPCOM approve the dependencies design?",
      label: "question",
    });
    if (message === null) throw new Error("message was not stored");
    const legacyKey = `tag:flight-1:${message.id}`;
    store.addBrief({
      key: legacyKey,
      for: "operator",
      by: "flight",
      at: message.at,
      ask: "Approve the dependencies design?",
      context: "The design is ready for a decision.",
      recommendation: "Approve it.",
      basis: "The retained legacy brief.",
      options: TWO_OPTIONS,
    });

    expect(
      attentionItems(c, store, at, NO_LOCK, []).filter((item) => item.text === message.text),
    ).toEqual([expect.objectContaining({ key: legacyKey })]);
  });

  it("closes a legacy tagged duplicate only when it has a real choice", () => {
    up("flight-1");
    const at = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const message = store.addComms({
      at: at - MIN,
      from: "flight-1",
      to: COMMS_CAPCOM,
      ticket: "shop-app#5",
      text: "@CAPCOM approve the dependencies design?",
      label: "question",
    });
    if (message === null) throw new Error("message was not stored");
    const key = `tag:flight-1:${message.id}`;
    store.addBrief({
      key,
      for: "operator",
      by: "flight",
      at: message.at,
      ask: "Approve?",
      context: "Ready.",
      recommendation: "Approve.",
      basis: "Legacy.",
      options: TWO_OPTIONS,
    });
    store.claimChoice({
      key,
      briefAt: message.at,
      optionId: "yes",
      label: "Yes",
      answer: "Go ahead.",
      question: "Approve?",
      ticket: "shop-app#5",
      target: "FLIGHT-1",
      targetKind: "flight",
      messageId: null,
      chosenAt: at,
      chosenBy: "operator",
    });
    store.ack([key], at);
    expect(
      attentionItems(c, store, at, NO_LOCK, []).find((item) => item.key === key),
    ).toBeUndefined();
  });

  it("keeps an ack-only legacy tagged duplicate answerable", () => {
    up("flight-1");
    const at = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const message = store.addComms({
      at: at - MIN,
      from: "flight-1",
      to: COMMS_CAPCOM,
      ticket: "shop-app#5",
      text: "@CAPCOM approve the dependencies design?",
      label: "question",
    });
    if (message === null) throw new Error("message was not stored");
    const key = `tag:flight-1:${message.id}`;
    store.addBrief({
      key,
      for: "operator",
      by: "flight",
      at: message.at,
      ask: "Approve?",
      context: "Ready.",
      recommendation: "Approve.",
      basis: "Legacy.",
      options: TWO_OPTIONS,
    });
    store.ack([key], at);
    expect(
      attentionItems(c, store, at, NO_LOCK, []).find((item) => item.key === key),
    ).toMatchObject({ acked: false });
  });

  it("leaves a seat's @CAPCOM tag and direct-line question with FLIGHT, triaged or not", () => {
    up("flight-1");
    say(NOW - 10 * MIN, COMMS_CAPCOM, "guido-1", "How is it going?");
    say(NOW - 9 * MIN, "guido-1", COMMS_CAPCOM, "Please confirm the target branch.");
    say(NOW - 8 * MIN, "guido-1", "crew", "@CAPCOM the API key is missing");
    const items = chatter();
    expect(items.map((i) => [i.kind, i.owner, i.flightTriage])).toEqual([
      ["tag", "flight", "waiting"],
      ["message", "flight", "waiting"],
    ]);
    expect(items.find((i) => i.kind === "message")?.text).toBe("Please confirm the target branch.");
    // past the triage window: FLIGHT has missed it, but it is still not the operator's
    const late = NOW + FLIGHT_TRIAGE_WAIT_MS;
    expect(chatter(c, late).map((i) => [i.owner, i.flightTriage])).toEqual([
      ["flight", "missed"],
      ["flight", "missed"],
    ]);
    // FLIGHT down past its restart grace: nobody triages, it says so, and still nothing reaches
    // Needs you
    store.upsertRun(run({ id: "r-flight-1", agentId: "flight-1", endedAt: NOW, status: "ok" }));
    expect(chatter(c, NOW + FLIGHT_OFF_GRACE_MS).map((i) => [i.owner, i.flightTriage])).toEqual([
      ["flight", "down"],
      ["flight", "down"],
    ]);
  });

  it("raises a seat's @CAPCOM line to FLIGHT under the seat only, never as FLIGHT's own", () => {
    up("flight-1");
    say(NOW - 8 * MIN, "guido-1", "flight-1", "@CAPCOM should I drop the table?");
    expect(chatter().map((i) => [i.kind, i.agentId, i.owner])).toEqual([
      ["tag", "guido-1", "flight"],
    ]);
  });

  it.each([
    ["tag", "guido-1", "crew", "@CAPCOM the API key is missing", "@CAPCOM and the secret too"],
    [
      "message",
      "guido-1",
      COMMS_CAPCOM,
      "Which branch should I use?",
      "Also, which base for the PR?",
    ],
  ] as const)(
    "keeps FLIGHT's brief on a seat's %s for the operator while it writes again",
    (kind, from, to, first, next) => {
      up("flight-1");
      say(NOW - 10 * MIN, COMMS_CAPCOM, "guido-1", "How is it going?");
      say(NOW - 8 * MIN, from, to, first);
      const key = chatter()[0]?.key ?? "";
      expect(chatter()).toEqual([expect.objectContaining({ kind, owner: "flight" })]);
      store.addBrief({
        key,
        context: "A seat needs a decision from you.",
        ask: "Decide for the seat?",
        recommendation: "Yes.",
        options: TWO_OPTIONS,
        basis: "product direction",
        at: NOW - 7 * MIN,
        for: "operator",
      });
      // promoted by the brief, and still the same item after the seat writes again
      expect(chatter()).toEqual([expect.objectContaining({ key, kind, owner: "operator" })]);
      say(NOW - 5 * MIN, from, to, next);
      expect(chatter()).toEqual([
        expect.objectContaining({
          key,
          kind,
          owner: "operator",
          text: next,
          brief: expect.objectContaining({ ask: "Decide for the seat?" }),
        }),
      ]);
    },
  );

  it("hands a seat's tag to the operator once FLIGHT briefs it for them", () => {
    up("flight-1");
    say(NOW - 8 * MIN, "guido-1", "crew", "@CAPCOM the API key is missing");
    const key = chatter()[0]?.key ?? "";
    store.addBrief({
      key,
      context: "A seat needs a production key from you.",
      ask: "Add the key to the vault?",
      recommendation: "Add it.",
      options: TWO_OPTIONS,
      basis: "spending",
      at: NOW - MIN,
      for: "operator",
    });
    expect(chatter()).toEqual([expect.objectContaining({ key, owner: "operator" })]);
  });

  it("leaves another agent's chatter to its Comms thread when no FLIGHT seat is configured", () => {
    const noFlight: CcConfig = {
      ...c,
      crew: c.crew && {
        ...c.crew,
        sessions: c.crew.sessions.map((s) => ({
          ...s,
          seats: s.seats.filter((x) => x.id !== "flight-1"),
        })),
      },
    };
    say(NOW - 10 * MIN, COMMS_CAPCOM, "guido-1", "How is it going?");
    say(NOW - 9 * MIN, "guido-1", COMMS_CAPCOM, "Which branch should I use?");
    say(NOW - 8 * MIN, "guido-1", "crew", "@CAPCOM the API key is missing");
    expect(chatter(noFlight)).toEqual([]);
  });

  it("raises a seat question once, not again for the Comms line ask_flight mirrors it to", () => {
    up("flight-1");
    up("guido-1");
    say(NOW - 10 * MIN, COMMS_CAPCOM, "guido-1", "Carry on with #42.");
    // ask_flight records the question and writes the same text to FLIGHT at the same instant
    const text = "@CAPCOM which lane should #42 go in? Please confirm.";
    const id = store.addQuestion({ agentId: "guido-1", runId: "r-guido-1", text, at: NOW - MIN });
    say(NOW - MIN, "guido-1", "flight-1", text);
    const mine = () =>
      attentionItems(c, store, NOW, NO_LOCK, []).filter((i) => i.agentId === "guido-1");
    expect(mine().map((i) => [i.kind, i.key])).toEqual([["question", `ask:${id}`]]);
    // answered, its mirrored line is still no item
    store.answerQuestions("guido-1", NOW);
    expect(mine()).toEqual([]);
  });
});

describe('the one "FLIGHT is not triaging" item (#758)', () => {
  let c: CcConfig;
  beforeEach(() => {
    const seat = (id: string, role: string) => ({
      id,
      role,
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    c = {
      ...config,
      loops: [],
      crew: {
        worktrees: join(dir, "crew-wt"),
        maxSeats: 4,
        sessions: [
          {
            id: "shop-app-1",
            repoId: "shop-app",
            checkout: join(dir, "crew-co"),
            seats: [seat("flight-1", "FLIGHT"), seat("guido-1", "GUIDO")],
          },
        ],
      },
    };
    store.upsertRun(run({ id: "r-guido", agentId: "guido-1" }));
  });
  /** FLIGHT's seat row: live by default, its run started an hour ago. */
  const flight = (over: Partial<SeatSessionRow> = {}, runOver: Partial<Run> = {}) => {
    store.upsertRun(run({ id: "r-flight", agentId: "flight-1", ...runOver }));
    store.setSeatSession({
      seatId: "flight-1",
      runId: "r-flight",
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: NOW - HOUR,
      ...over,
    });
  };
  const ask = (at = NOW - 5 * MIN) =>
    store.addQuestion({ agentId: "guido-1", runId: "r-guido", text: "Lanes?", at });
  const watchNote = (key: string, text: string, at = NOW - 10 * MIN) =>
    store.raiseNote({
      key,
      kind: "blocked",
      runId: null,
      seatId: "flight-1",
      repoId: "shop-app",
      text,
      at,
    });
  const say = (at: number, from: string, to: string, text: string) =>
    store.addComms({ at, from, to, ticket: null, text });
  const all = (at = NOW, cfg = c) => attentionItems(cfg, store, at, NO_LOCK, []);
  const aggregate = (at = NOW, cfg = c) =>
    all(at, cfg).find((i) => i.key === FLIGHT_NOT_TRIAGING_KEY);
  /** No seat's question is ever the operator's without FLIGHT's brief. */
  const noRawAsk = (at = NOW) =>
    expect(
      all(at).filter(
        (i) =>
          i.kind === "question" && i.owner === "operator" && i.agentId === "guido-1" && !i.brief,
      ),
    ).toEqual([]);

  const stuck = () =>
    store.raiseNote({
      key: "blocked:r-guido:0",
      kind: "blocked",
      runId: "r-guido",
      seatId: "guido-1",
      repoId: "shop-app",
      text: "blocked",
      at: NOW - MIN,
    });
  const stuckItem = () => all().find((i) => i.key === "note:blocked:r-guido:0");
  const trip = (at = NOW - 30_000) =>
    store.setSetting(FLIGHT_RUNAWAY_SETTING, JSON.stringify({ at, reason: "a loop" }));

  it("does not triage while the runaway breaker is tripped: a stuck run is counted by the alert at once", () => {
    flight();
    stuck();
    expect(stuckItem()).toMatchObject({ owner: "flight", flightTriage: "waiting" });
    trip();
    // unbriefed, it fails the Needs you entry check: the not-triaging alert counts it (#1543)
    expect(stuckItem()).toMatchObject({ owner: "flight", flightTriage: "down" });
    expect(aggregate()?.notTriaging?.keys).toContain("note:blocked:r-guido:0");
    store.deleteSetting(FLIGHT_RUNAWAY_SETTING);
    expect(stuckItem()).toMatchObject({ owner: "flight", flightTriage: "waiting" });
  });

  it("adds the not-triaging item for a tripped breaker only when items wait, with operator text", () => {
    flight();
    trip();
    expect(aggregate()).toBeUndefined();
    ask();
    expect(aggregate()?.text).toBe(
      `FLIGHT is not triaging: 1 waiting since ${aggregate()?.text.match(/since (\d\d:\d\d)/)?.[1]}. ${runawayTriageDetail(FLIGHT_RUNAWAY_AUTO_LIFT_MS)}`,
    );
    expect(aggregate()?.text).toContain("lifts it by itself 2 hours after the trip");
  });

  it("starts the triage window after a lift, so items raised during the trip are not missed at once", () => {
    flight();
    stuck();
    store.raiseNote({
      key: "blocked:r-old:0",
      kind: "blocked",
      runId: "r-guido",
      seatId: "guido-1",
      repoId: "shop-app",
      text: "old",
      at: NOW - 40 * MIN,
    });
    const old = () => all().find((i) => i.key === "note:blocked:r-old:0");
    expect(old()).toMatchObject({ flightTriage: "missed" });
    store.setSetting(FLIGHT_RUNAWAY_LIFTED_SETTING, String(NOW - MIN));
    expect(old()).toMatchObject({ owner: "flight", flightTriage: "waiting" });
  });

  it("is absent while FLIGHT is live and within its window; the question is FLIGHT's", () => {
    flight();
    const id = ask();
    expect(aggregate()).toBeUndefined();
    expect(all().find((i) => i.key === `ask:${id}`)).toMatchObject({
      owner: "flight",
      flightTriage: "waiting",
    });
    noRawAsk();
  });

  it("sends an unanswered labelled Comms item to FLIGHT at 15 minutes, then counts it once", () => {
    flight();
    const current = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const openedAt = current - COMMS_FLIGHT_ESCALATION_MS;
    const message = store.addComms({
      at: openedAt,
      from: "guido-1",
      to: "flight-1",
      ticket: "shop-app#706",
      text: "Which behaviour?",
      label: "question",
    });
    if (message === null) throw new Error("message was not stored");
    const key = `comms-open:${message.id}`;
    expect(all(current - 1).find((item) => item.key === key)).toBeUndefined();
    expect(all(current).find((item) => item.key === key)).toMatchObject({
      owner: "flight",
      flightTriage: "waiting",
      triageDueAt: current + COMMS_CAPCOM_ESCALATION_MS,
    });
    const late = current + COMMS_CAPCOM_ESCALATION_MS;
    expect(all(late).find((item) => item.key === key)).toMatchObject({
      owner: "flight",
      flightTriage: "missed",
    });
    expect(aggregate(late)?.notTriaging?.keys).toEqual([key]);
    store.addCommsReaction(message.id, "flight-1", "on_it", undefined, late);
    expect(all(late).find((item) => item.key === key)).toBeUndefined();
  });

  it("names FLIGHT as the asker of a seat's Comms blocker briefed for the operator (#1510)", () => {
    flight();
    const current = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const message = store.addComms({
      at: current - COMMS_FLIGHT_ESCALATION_MS,
      from: "guido-1",
      to: "flight-1",
      ticket: "shop-app#706",
      text: "May I merge main into the branch?",
      label: "blocker",
    });
    if (message === null) throw new Error("message was not stored");
    const key = `comms-open:${message.id}`;
    store.addBrief({
      key,
      context: "A seat needs a product call from you.",
      ask: "One lane per customer?",
      recommendation: "Yes.",
      options: TWO_OPTIONS,
      basis: "product direction",
      at: current,
      for: "operator",
    });
    expect(all(current).find((item) => item.key === key)).toMatchObject({
      owner: "operator",
      asker: "flight-1",
      agentId: "guido-1",
    });
  });

  it("does not raise a Comms item that predates the rollout cutoff", () => {
    flight();
    const message = store.addComms({
      at: COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT - 1,
      from: "guido-1",
      to: "flight-1",
      ticket: "shop-app#909",
      text: "An old question",
      label: "question",
    });
    if (message === null) throw new Error("message was not stored");
    expect(
      all(COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR).find(
        (item) => item.key === `comms-open:${message.id}`,
      ),
    ).toBeUndefined();
  });

  it("keeps a post-rollout Comms item in FLIGHT triage after two hours", () => {
    flight();
    const current = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const message = store.addComms({
      at: current - COMMS_FLIGHT_ESCALATION_MS,
      from: "guido-1",
      to: "flight-1",
      ticket: "shop-app#909",
      text: "A current question",
      label: "question",
    });
    if (message === null) throw new Error("message was not stored");
    const key = `comms-open:${message.id}`;
    expect(all(current).find((item) => item.key === key)).toMatchObject({
      flightTriage: "waiting",
    });
    const later = message.at + 2 * HOUR + 1;
    expect(all(later).find((item) => item.key === key)).toMatchObject({ flightTriage: "missed" });
    expect(aggregate(later)?.notTriaging?.keys).toContain(key);
  });

  it.each(["merged", "closed"] as const)(
    "clears a Comms item and the Needs-you count when its linked PR is %s",
    (state) => {
      flight();
      const current = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
      const message = store.addComms({
        at: current - COMMS_FLIGHT_ESCALATION_MS,
        from: "flight-1",
        to: "guido-1",
        ticket: "shop-app#909",
        ref: "PR 1063",
        text: "Review the parked PR.",
        label: "blocker",
      });
      if (message === null) throw new Error("message was not stored");
      const key = `comms-open:${message.id}`;
      expect(all(current).some((item) => item.key === key)).toBe(true);

      store.replacePullRequests(
        "shop-app",
        [
          {
            repoId: "shop-app",
            number: 1063,
            title: "Merged",
            url: "u",
            branch: "feature/1063",
            ticket: "shop-app#909",
            state,
            isDraft: false,
            review: null,
            ci: "passing",
            createdAt: current,
            updatedAt: current,
            mergedAt: current,
            headSha: null,
            mergeable: null,
          },
        ],
        current,
      );
      const afterMerge = all(current);
      expect(afterMerge.some((item) => item.key === key)).toBe(false);
      expect(needsYouItems(afterMerge)).toHaveLength(0);
    },
  );

  it("clears a production-shaped PR-ref Comms item when its PR merges", () => {
    flight();
    const current = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const message = store.addComms({
      at: current - COMMS_FLIGHT_ESCALATION_MS - COMMS_CAPCOM_ESCALATION_MS,
      from: "flight-1",
      to: "guido-1",
      ticket: "PR 1063",
      ref: "PR 1063",
      text: "Review the parked PR.",
      label: "blocker",
    });
    if (message === null) throw new Error("message was not stored");
    const key = `comms-open:${message.id}`;
    store.replacePullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 1063,
          title: "Open",
          url: "u",
          branch: "feature/1063",
          ticket: "shop-app#909",
          state: "open",
          isDraft: false,
          review: null,
          ci: "passing",
          createdAt: current,
          updatedAt: current,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      current,
    );
    store.replacePullRequests(
      "site-builder",
      [
        {
          repoId: "site-builder",
          number: 1063,
          title: "Open elsewhere",
          url: "u",
          branch: "feature/1063",
          ticket: "site-builder#909",
          state: "open",
          isDraft: false,
          review: null,
          ci: "passing",
          createdAt: current,
          updatedAt: current,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      current,
    );
    expect(all(current).some((item) => item.key === key)).toBe(true);
    // FLIGHT's own question is FLIGHT's to brief; the late alert is FLIGHT's watch (#1537)
    expect(needsYouItems(all(current))).toHaveLength(0);

    store.replacePullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 1063,
          title: "Merged",
          url: "u",
          branch: "feature/1063",
          ticket: "shop-app#909",
          state: "merged",
          isDraft: false,
          review: null,
          ci: "passing",
          createdAt: current,
          updatedAt: current,
          mergedAt: current,
          headSha: null,
          mergeable: null,
        },
      ],
      current,
    );
    const afterMerge = all(current);
    expect(afterMerge.some((item) => item.key === key)).toBe(false);
    expect(needsYouItems(afterMerge)).toHaveLength(0);
  });

  it("keeps a Comms item open when an earlier PR closed and a later one is open", () => {
    flight();
    const current = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const message = store.addComms({
      at: current - COMMS_FLIGHT_ESCALATION_MS,
      from: "guido-1",
      to: "flight-1",
      ticket: "shop-app#909",
      text: "The current PR still needs review.",
      label: "blocker",
    });
    if (message === null) throw new Error("message was not stored");
    store.replacePullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 1001,
          title: "Abandoned",
          url: "u",
          branch: "feature/old",
          ticket: "shop-app#909",
          state: "closed",
          isDraft: false,
          review: null,
          ci: null,
          createdAt: current,
          updatedAt: current,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
        {
          repoId: "shop-app",
          number: 1002,
          title: "Current",
          url: "u",
          branch: "feature/current",
          ticket: "shop-app#909",
          state: "open",
          isDraft: false,
          review: null,
          ci: "passing",
          createdAt: current,
          updatedAt: current,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      current,
    );
    expect(all(current).some((item) => item.key === `comms-open:${message.id}`)).toBe(true);
  });

  it("clears a Comms item and Needs-you count when its ticket reaches Done", () => {
    flight();
    const current = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const message = store.addComms({
      at: current - COMMS_FLIGHT_ESCALATION_MS,
      from: "flight-1",
      to: "guido-1",
      ticket: "shop-app#909",
      text: "The ticket is waiting.",
      label: "blocker",
    });
    if (message === null) throw new Error("message was not stored");
    const key = `comms-open:${message.id}`;
    store.replaceBoard("shop-app", [
      boardItem({ issueNumber: 909, state: "done", status: "Done", updatedAt: current }),
    ]);
    const afterDone = all(current);
    expect(afterDone.some((item) => item.key === key)).toBe(false);
    expect(needsYouItems(afterDone)).toHaveLength(0);
  });

  it("clears a production-shaped issue-ref Comms item when its ticket reaches Done", () => {
    flight();
    const current = COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + HOUR;
    const message = store.addComms({
      at: current - COMMS_FLIGHT_ESCALATION_MS - COMMS_CAPCOM_ESCALATION_MS,
      from: "flight-1",
      to: "guido-1",
      ticket: "#909",
      ref: "#909",
      text: "The ticket is waiting.",
      label: "blocker",
    });
    if (message === null) throw new Error("message was not stored");
    const key = `comms-open:${message.id}`;
    store.replaceBoard("shop-app", [
      boardItem({ issueNumber: 909, state: "done", status: "Done", updatedAt: current }),
    ]);
    const afterDone = all(current);
    expect(afterDone.some((item) => item.key === key)).toBe(false);
    expect(needsYouItems(afterDone)).toHaveLength(0);
  });

  it("appears when FLIGHT misses the window, counts the items, and clears once FLIGHT triages them", () => {
    flight();
    const id = ask(NOW - 30 * MIN);
    const id2 = ask(NOW - 25 * MIN);
    const item = aggregate();
    expect(item).toMatchObject({
      owner: "flight",
      kind: "blocked",
      agentId: "flight-1",
      text: "FLIGHT is not triaging: 2 waiting since 12:30. FLIGHT has not triaged them within its window.",
      at: NOW - 30 * MIN,
      notTriaging: { cause: "late", keys: [`ask:${id}`, `ask:${id2}`], since: NOW - 30 * MIN },
    });
    // a late wake is FLIGHT's own watch (#1537): the operator's Needs you holds none of it
    expect(needsYouItems(all())).toEqual([]);
    noRawAsk();
    // FLIGHT keeps one and answers the other: the item clears
    store.addBrief({
      key: `ask:${id}`,
      context: "The crew asked a question and waits for your answer.",
      recommendation: "r",
      options: [],
      basis: "b",
      at: NOW,
      for: "flight",
    });
    expect(aggregate()?.notTriaging?.keys).toEqual([`ask:${id2}`]);
    store.answerQuestions("guido-1", NOW, true);
    expect(aggregate()).toBeUndefined();
  });

  it("says FLIGHT is stopped (never down) after the operator's Stop, even with nothing waiting", () => {
    flight({ runId: null, state: "stopped", updatedAt: NOW - 2 * HOUR });
    expect(aggregate()).toMatchObject({
      text: "FLIGHT is stopped: nothing waiting yet.",
      at: NOW - 2 * HOUR,
      notTriaging: { cause: "stopped", keys: [], since: null },
    });
    const id = ask();
    say(NOW - 4 * MIN, COMMS_CAPCOM, "guido-1", "How is it going?");
    say(NOW - 3 * MIN, "guido-1", "crew", "@CAPCOM the API key is missing");
    const item = aggregate();
    expect(item?.text).toBe(
      "FLIGHT is stopped: 2 waiting since 12:55. Start it to have them triaged.",
    );
    expect(item?.notTriaging?.keys).toEqual([`ask:${id}`, expect.stringMatching(/^tag:guido-1:/)]);
    for (const key of item?.notTriaging?.keys ?? [])
      expect(all().find((i) => i.key === key)).toMatchObject({
        owner: "flight",
        flightTriage: "down",
      });
    // it counts FLIGHT's own queue, so it is FLIGHT's, never the operator's (#2285)
    expect(item?.owner).toBe("flight");
    expect(needsYouItems(all())).toEqual([]);
    noRawAsk();
    // FLIGHT back: a fresh window, so the item clears rather than turning "late"
    flight({}, { startedAt: NOW });
    expect(aggregate()).toBeUndefined();
    expect(all().find((i) => i.key === `ask:${id}`)).toMatchObject({
      owner: "flight",
      flightTriage: "waiting",
      triageDueAt: NOW + FLIGHT_TRIAGE_WAIT_MS,
    });
  });
  it("shows a FLIGHT that is not running (its watch off, or a crash) once the restart grace has passed", () => {
    flight({ runId: null, state: "idle", updatedAt: NOW - MIN }, { endedAt: NOW - MIN });
    const id = ask();
    // within the grace the watch restarts it: no item, and the scheduler knows when it would show
    expect(aggregate()).toBeUndefined();
    expect(flightNotTriagingDueAt(c, store, NOW)).toBe(NOW - MIN + FLIGHT_OFF_GRACE_MS);
    noRawAsk();
    const later = NOW - MIN + FLIGHT_OFF_GRACE_MS;
    expect(flightNotTriagingDueAt(c, store, later)).toBeNull();
    expect(aggregate(later)).toMatchObject({
      text: "FLIGHT is not triaging: 1 waiting since 12:55. FLIGHT is not running.",
      notTriaging: { cause: "off", keys: [`ask:${id}`] },
    });
    noRawAsk(later);
  });

  it("folds the watch's notes into its text, never listing them as items", () => {
    flight();
    watchNote(
      FLIGHT_DOWN_NOTE_KEY,
      "FLIGHT is down: no output for 31 min in a turn. Nothing is triaging the crew until it is back.",
    );
    const id = ask();
    expect(all().map((i) => i.key)).not.toContain(`note:${FLIGHT_DOWN_NOTE_KEY}`);
    expect(aggregate()).toMatchObject({
      text: "FLIGHT is not triaging: 1 waiting since 12:55. FLIGHT is down: no output for 31 min in a turn. Nothing is triaging the crew until it is back.",
      notTriaging: { cause: "down", keys: [`ask:${id}`] },
    });
    // live but reported down: the question is marked down, not waiting
    expect(all().find((i) => i.key === `ask:${id}`)).toMatchObject({
      owner: "flight",
      flightTriage: "down",
    });
    noRawAsk();
    // a failed start says more than a stall
    flight({ runId: null, state: "idle" }, { endedAt: NOW - HOUR });
    watchNote(FLIGHT_NOTE_KEY, "FLIGHT could not be kept running: it stopped 3 times in an hour.");
    expect(all().map((i) => i.key)).not.toContain(`note:${FLIGHT_NOTE_KEY}`);
    expect(aggregate()?.notTriaging?.cause).toBe("start-failed");
    expect(aggregate()?.text).toContain("FLIGHT could not be kept running");
    store.clearNote(FLIGHT_NOTE_KEY, NOW);
    store.clearNote(FLIGHT_DOWN_NOTE_KEY, NOW);
    flight();
    expect(aggregate()).toBeUndefined();
  });

  it("dates an item from before today", () => {
    flight({ runId: null, state: "stopped" });
    ask(NOW - DAY);
    expect(aggregate()?.text).toBe(
      "FLIGHT is stopped: 1 waiting since 16 Oct 13:00. Start it to have them triaged.",
    );
  });

  it("uses the operator locale for a prior-day not-triaging alert", () => {
    c = { ...c, operator: { ...c.operator, locale: "en-US" } };
    flight({ runId: null, state: "stopped" });
    ask(NOW - DAY);

    expect(aggregate()?.text).toBe(
      "FLIGHT is stopped: 1 waiting since Oct 16 13:00. Start it to have them triaged.",
    );
  });

  it("counts only the hub's alerts among items like the 7 November ones, with FLIGHT live (#1543)", () => {
    flight();
    // a watched loop's 115-day-old issue, never briefed
    store.replaceEscalations("shop-app", [escalation({ openedAt: NOW - 115 * DAY })]);
    // an item FLIGHT kept: "None for the operator."
    store.raiseNote({
      key: "blocked:parked",
      kind: "blocked",
      runId: null,
      seatId: "guido-1",
      repoId: "shop-app",
      text: "shop-app#1503 parked: RETRO-1's review failed 2 times",
      at: NOW - 10 * HOUR,
    });
    store.addBrief({
      key: "note:blocked:parked",
      for: "flight",
      context: "Rework sent to the seat.",
      recommendation: "None for the operator.",
      options: [],
      basis: "review",
      at: NOW - 9 * HOUR,
    });
    // an old operator brief with machine text and one option (brief_item now refuses this)
    store.raiseNote({
      key: "flag-x",
      kind: "flag",
      runId: null,
      seatId: null,
      repoId: "shop-app",
      text: "check before merging",
      at: NOW - HOUR,
    });
    store.addBrief({
      key: "note:flag-x",
      for: "operator",
      ask: "[operator-decision] prFlow 1407:stage:clearance:1793825335003",
      context: "The crew asked a question and waits for your answer.",
      recommendation: "Merge.",
      options: [{ label: "Merge", answer: "Merge it." }],
      basis: "b",
      at: NOW - HOUR,
    });
    // the hub's own alert, in hub words
    store.raiseNote({
      key: HUB_UPDATE_HELD_KEY,
      kind: "blocked",
      runId: null,
      seatId: null,
      repoId: null,
      text: "Update waits for you.",
      at: NOW - 4 * HOUR,
    });
    // core's alert list names the server's key
    expect(needsYouAlert({ key: `note:${HUB_UPDATE_HELD_KEY}`, kind: "blocked" })).toBe(true);
    const shown = needsYouItems(all()).map((i) => i.key);
    expect(shown).toContain(`note:${HUB_UPDATE_HELD_KEY}`);
    for (const key of ["esc:shop-app#9", "note:blocked:parked", "note:flag-x"])
      expect(shown).not.toContain(key);
    expect(all().find((i) => i.key === "note:flag-x")).toMatchObject({
      owner: "flight",
      returned: expect.arrayContaining([
        expect.stringMatching(/\[tag\] prefix/),
        expect.stringMatching(/raw signal id/),
        expect.stringMatching(/^1 options/),
      ]),
    });
    expect(all().find((i) => i.key === "note:blocked:parked")).toMatchObject({
      owner: "flight",
      flightTriage: "handling",
    });
  });

  it("gives the hub's machine and CLI stops to FLIGHT, pinned to their modules' keys (#1543, #2285)", () => {
    flight();
    expect(HUB_STOP_KEYS).toEqual([
      `note:${MACHINE_CAPACITY_KEY}`,
      `note:${FILE_SERVICE_RUNAWAY_KEY}`,
      `note:${CLI_NOTE_KEY}`,
      `note:${CLI_AUTO_NOTE_PREFIX}`,
      `note:${INSTRUCTION_FOCUS_NOTE_PREFIX}`,
    ]);
    expect(QUEUE_REORDER_ITEM_PREFIX).toBe(`note:${QUEUE_REORDER_PREFIX}`);
    expect(CLI_UPGRADE_NOTE_KEY.startsWith(`${CLI_NOTE_KEY}:`)).toBe(true);
    for (const [key, kind] of [
      [MACHINE_CAPACITY_KEY, "flag"],
      [FILE_SERVICE_RUNAWAY_KEY, "flag"],
      [CLI_NOTE_KEY, "blocked"],
      [CLI_UPGRADE_NOTE_KEY, "blocked"],
      ["cli-auto:claude:2.0.1", "blocked"],
    ] as const)
      store.raiseNote({
        key,
        kind,
        runId: null,
        seatId: null,
        repoId: null,
        text: key,
        at: NOW - HOUR,
      });
    // news about something the hub is putting right: nothing for the operator to answer
    expect(needsYouItems(all())).toEqual([]);
    expect(
      all()
        .filter((i) => i.key.startsWith("note:"))
        .map((i) => i.owner),
    ).toEqual(["flight", "flight", "flight", "flight", "flight"]);
  });

  it("holds FLIGHT to a protected item the operator already read; a read ordinary one is dealt with (#1543)", () => {
    flight();
    const raise = (key: string, kind: "flag" | "question") =>
      store.raiseNote({
        key,
        kind,
        runId: null,
        seatId: null,
        repoId: "shop-app",
        text: key,
        at: NOW - MIN,
      });
    raise("prot", "flag");
    raise("plain", "question");
    // an old operator brief that the entry check refuses (one option): returned to FLIGHT
    for (const key of ["note:prot", "note:plain"])
      store.addBrief({
        key,
        for: "operator",
        ask: "Go?",
        context: "The crew asked a question and waits for your answer.",
        recommendation: "Go.",
        options: [{ label: "Go", answer: "Go." }],
        basis: "b",
        at: NOW - MIN,
      });
    store.ack(["note:prot", "note:plain"], NOW);
    expect(all().find((i) => i.key === "note:prot")).toMatchObject({
      owner: "flight",
      flightTriage: "waiting",
      acked: true,
    });
    expect(all().find((i) => i.key === "note:plain")).toMatchObject({
      owner: "flight",
      flightTriage: "handling",
    });
    const triage = flightTriageItems(c, store, NOW, null, []).map((i) => i.key);
    expect(triage).toContain("note:prot");
    expect(triage).not.toContain("note:plain");
  });

  it("lists an item with an old brief (no `for`) for FLIGHT to rewrite (#1543)", () => {
    flight();
    store.raiseNote({
      key: "legacy",
      kind: "flag",
      runId: null,
      seatId: null,
      repoId: "shop-app",
      text: "legacy",
      at: NOW - MIN,
    });
    store.addBrief({
      key: "note:legacy",
      context: "The crew asked a question and waits for your answer.",
      recommendation: "Go.",
      options: [{ label: "Go", answer: "Go." }],
      basis: "b",
      at: NOW - MIN,
    });
    expect(all().find((i) => i.key === "note:legacy")).toMatchObject({
      owner: "flight",
      returned: expect.arrayContaining([expect.stringMatching(/^no question/)]),
    });
    expect(flightTriageItems(c, store, NOW, null, []).map((i) => i.key)).toContain("note:legacy");
  });

  it("counts a protected item FLIGHT kept while FLIGHT is down, never hides it (#1543)", () => {
    flight();
    store.raiseNote({
      key: "kept",
      kind: "flag",
      runId: null,
      seatId: null,
      repoId: "shop-app",
      text: "kept",
      at: NOW - MIN,
    });
    store.addBrief({
      key: "note:kept",
      for: "flight",
      context: "The crew asked a question and waits for your answer.",
      recommendation: "Wait for CI.",
      options: [],
      basis: "b",
      at: NOW - MIN,
    });
    expect(all().find((i) => i.key === "note:kept")?.flightTriage).toBe("handling");
    watchNote(FLIGHT_DOWN_NOTE_KEY, "FLIGHT is down: it is parked.");
    expect(all().find((i) => i.key === "note:kept")).toMatchObject({
      owner: "flight",
      flightTriage: "down",
    });
    expect(aggregate()?.notTriaging?.keys).toContain("note:kept");
  });

  it("starts FLIGHT's window at the hub's start and at a hold's release, not at once (#1543)", () => {
    flight();
    store.raiseNote({
      key: "old",
      kind: "flag",
      runId: null,
      seatId: null,
      repoId: "shop-app",
      text: "old",
      // older than the hub, inside the 14 days after which any item is settled (#2285)
      at: NOW - 13 * DAY,
    });
    markHubStarted(NOW - MIN);
    try {
      expect(all().find((i) => i.key === "note:old")).toMatchObject({
        flightTriage: "waiting",
        triageDueAt: NOW - MIN + FLIGHT_TRIAGE_WAIT_MS,
      });
      expect(aggregate()).toBeUndefined();
    } finally {
      markHubStarted(null);
    }
  });

  it("is never FLIGHT's to triage", () => {
    flight({ runId: null, state: "stopped" });
    ask();
    expect(aggregate()).toBeDefined();
    expect(operatorItems(c, store, NOW, null).map((i) => i.key)).not.toContain(
      FLIGHT_NOT_TRIAGING_KEY,
    );
  });

  it("folds an unbriefed operator's call too: a missed decision is counted, never shown raw (#1543)", () => {
    flight();
    store.replaceEscalations("shop-app", [escalation({ openedAt: NOW - HOUR })]);
    const id = ask(NOW - 30 * MIN);
    const items = all();
    expect(items.find((i) => i.key === "esc:shop-app#9")).toMatchObject({
      owner: "flight",
      flightTriage: "missed",
      returned: [expect.stringMatching(/^no brief for the operator/)],
    });
    expect(aggregate()?.notTriaging?.keys).toEqual(["esc:shop-app#9", `ask:${id}`]);
    // reported down while live: nobody triages, and the alert counts the decision
    store.replaceEscalations("shop-app", [escalation({ openedAt: NOW - MIN })]);
    expect(all().find((i) => i.key === "esc:shop-app#9")?.owner).toBe("flight");
    watchNote(FLIGHT_DOWN_NOTE_KEY, "FLIGHT is down: it is parked.");
    expect(all().find((i) => i.key === "esc:shop-app#9")).toMatchObject({
      owner: "flight",
      flightTriage: "down",
    });
    expect(aggregate()?.notTriaging?.keys).toContain("esc:shop-app#9");
  });

  it("still classes a stored account hold as an alert, like a budget park", () => {
    flight();
    for (const kind of ["account", "budget", "review"] as const) {
      store.upsertRun(
        run({
          id: `r-${kind}`,
          agentId: "guido-1",
          loop: {
            ...NEW_LOOP,
            phase: "parked",
            hold: { kind, reason: "x", ended: false, worktree: null, wake: false },
          } as RunLoop,
        }),
      );
      store.raiseNote({
        key: `blocked:r-${kind}:0`,
        kind: "blocked",
        runId: `r-${kind}`,
        seatId: null,
        repoId: "shop-app",
        text: kind,
        at: NOW,
      });
    }
    const alert = (kind: string) =>
      hubAlert({ key: `note:blocked:r-${kind}:0`, kind: "blocked" }, store);
    expect(alert("account")).toBe(true);
    expect(alert("budget")).toBe(true);
    expect(alert("review")).toBe(false);
  });

  it("leaves a budget park and held Update raw as alerts; folds a missed error or stuck run (#1543)", () => {
    flight();
    store.upsertRun(
      run({
        id: "r-budget",
        agentId: "guido-1",
        loop: {
          ...NEW_LOOP,
          phase: "parked",
          hold: { kind: "budget", reason: "spent", ended: false, worktree: null, wake: false },
        } as RunLoop,
      }),
    );
    const raise = (key: string, kind: "blocked" | "question", runId: string | null = null) =>
      store.raiseNote({
        key,
        kind,
        runId,
        seatId: null,
        repoId: "shop-app",
        text: key,
        at: NOW - 30 * MIN,
      });
    raise("blocked:r-budget:0", "blocked", "r-budget");
    raise("hub-update-held", "question");
    raise("plain", "question");
    const items = all();
    for (const key of ["note:blocked:r-budget:0", "note:hub-update-held"])
      expect(items.find((i) => i.key === key)).toMatchObject({
        owner: "operator",
        flightTriage: "missed",
      });
    expect(isOperatorCall({ key: "note:blocked:r-budget:0", kind: "blocked" }, store)).toBe(true);
    expect(isOperatorCall({ key: "note:hub-update-held", kind: "question" }, store)).toBe(true);
    expect(isOperatorCall({ key: "note:plain", kind: "question" }, store)).toBe(false);
    // a controller check is FLIGHT's to do, so it is not the operator's call
    store.upsertRun(
      run({
        id: "r-cc",
        agentId: "guido-1",
        loop: {
          ...(store.run("r-budget")?.loop as RunLoop),
          hold: {
            kind: "controller-check",
            reason: "check",
            ended: false,
            worktree: null,
            wake: false,
          },
        },
      }),
    );
    raise("blocked:r-cc:0", "blocked", "r-cc");
    expect(isOperatorCall({ key: "note:blocked:r-cc:0", kind: "blocked" }, store)).toBe(false);
    // a PR waiting for the operator's acceptance
    store.upsertRun(
      run({
        id: "r-uat",
        agentId: "guido-1",
        loop: {
          ...(store.run("r-budget")?.loop as RunLoop),
          hold: {
            kind: "uat",
            reason: "waiting for your acceptance",
            ended: false,
            worktree: null,
            wake: false,
          },
        },
      }),
    );
    raise("blocked:r-uat:0", "blocked", "r-uat");
    expect(isOperatorCall({ key: "note:blocked:r-uat:0", kind: "blocked" }, store)).toBe(true);
    // the controller-check and acceptance parks need FLIGHT's brief too: counted, not raw
    expect(aggregate()?.notTriaging?.keys).toEqual([
      "note:plain",
      "note:blocked:r-cc:0",
      "note:blocked:r-uat:0",
    ]);
    // reported down while live: a stuck run is counted by the alert too
    raise("blocked:other", "blocked");
    watchNote(FLIGHT_DOWN_NOTE_KEY, "FLIGHT is down: it is parked.");
    expect(all().find((i) => i.key === "note:blocked:other")?.owner).toBe("flight");
    expect(aggregate()?.notTriaging?.keys).toEqual([
      "note:plain",
      "note:blocked:other",
      "note:blocked:r-cc:0",
      "note:blocked:r-uat:0",
    ]);
  });

  it("reads as unread again when a new item joins after the operator acked it", () => {
    flight({ runId: null, state: "stopped" });
    ask(NOW - 10 * MIN);
    store.ack([FLIGHT_NOT_TRIAGING_KEY], NOW - 5 * MIN);
    expect(aggregate()?.acked).toBe(true);
    ask(NOW - MIN);
    expect(aggregate()?.acked).toBe(false);
  });

  it("does not reset windows in a crash loop: only a real outage gives a fresh window", () => {
    // three FLIGHT runs, each ending a minute before the next starts: one stretch of being up
    const runAt = (id: string, start: number, end: number | null) =>
      store.upsertRun(
        run({
          id,
          agentId: "flight-1",
          startedAt: start,
          endedAt: end,
          status: end ? "failed" : "running",
        }),
      );
    runAt("f-a", NOW - 60 * MIN, NOW - 41 * MIN);
    runAt("f-b", NOW - 40 * MIN, NOW - 21 * MIN);
    flight({}, { startedAt: NOW - 20 * MIN });
    const id = ask(NOW - 50 * MIN);
    expect(all().find((i) => i.key === `ask:${id}`)).toMatchObject({
      owner: "flight",
      flightTriage: "missed",
      triageDueAt: NOW - 30 * MIN,
    });
    expect(aggregate()?.notTriaging).toMatchObject({ cause: "late", keys: [`ask:${id}`] });
    // a real outage (more than the grace between runs) does give a fresh window
    flight({}, { startedAt: NOW - 10 * MIN });
    expect(all().find((i) => i.key === `ask:${id}`)).toMatchObject({
      flightTriage: "waiting",
      triageDueAt: NOW + 10 * MIN,
    });
  });

  it("carries a late item through a rotation's restart grace instead of dropping it", () => {
    flight({}, { startedAt: NOW - HOUR });
    const id = ask(NOW - 30 * MIN);
    expect(aggregate()?.notTriaging?.cause).toBe("late");
    // the run ends for a fresh session; the watch starts the next within the grace
    store.upsertRun(run({ id: "r-flight", agentId: "flight-1", endedAt: NOW, status: "ok" }));
    flight({ runId: null, updatedAt: NOW }, { id: "r-gone", endedAt: NOW });
    expect(aggregate()?.notTriaging).toMatchObject({ cause: "late", keys: [`ask:${id}`] });
    expect(all().find((i) => i.key === `ask:${id}`)?.flightTriage).toBe("missed");
    // the next run, a minute later: still the same late item, not a fresh window
    flight({}, { id: "r-flight-2", startedAt: NOW + MIN });
    expect(aggregate(NOW + 2 * MIN)?.notTriaging).toMatchObject({ cause: "late" });
  });

  it("counts a FLIGHT seat that never ran as down since the hub started, never at 0", () => {
    markHubStarted(NOW - MIN);
    try {
      expect(aggregate()).toBeUndefined();
      expect(flightNotTriagingDueAt(c, store, NOW)).toBe(NOW - MIN + FLIGHT_OFF_GRACE_MS);
      const later = NOW - MIN + FLIGHT_OFF_GRACE_MS;
      expect(aggregate(later)).toMatchObject({
        at: NOW - MIN,
        notTriaging: { cause: "off", keys: [] },
      });
    } finally {
      markHubStarted(null);
    }
    // a tool or test that never marks the start: within the grace from now, so never shown
    expect(aggregate(NOW + DAY)).toBeUndefined();
  });

  it("does not exist without a FLIGHT seat, where a seat's question stays the operator's", () => {
    const noFlight: CcConfig = {
      ...c,
      crew: c.crew && {
        ...c.crew,
        sessions: c.crew.sessions.map((s) => ({
          ...s,
          seats: s.seats.filter((x) => x.id !== "flight-1"),
        })),
      },
    };
    const id = ask(NOW - HOUR);
    expect(aggregate(NOW, noFlight)).toBeUndefined();
    expect(all(NOW, noFlight).find((i) => i.key === `ask:${id}`)).toMatchObject({
      owner: "operator",
    });
  });

  describe("a held hub Update (#1834)", () => {
    const superuser = (): CcConfig => ({
      ...c,
      repos: c.repos.map((r) => (r.id === "shop-app" ? { ...r, flightPowers: "superuser" } : r)),
    });
    const held = (key: string, at = NOW - 5 * MIN) =>
      store.raiseNote({
        key,
        kind: "blocked",
        runId: null,
        seatId: null,
        repoId: null,
        text: "A new version is waiting.",
        at,
      });
    const heldItem = (cfg: CcConfig, at = NOW, key = HUB_UPDATE_HELD_KEY) =>
      attentionItems(cfg, store, at, NO_LOCK, []).find((i) => i.key === `note:${key}`);

    it("is FLIGHT's, inside its window, while FLIGHT is live on a superuser repo", () => {
      flight();
      held(HUB_UPDATE_HELD_KEY);
      const cfg = superuser();
      const item = heldItem(cfg);
      expect(item).toMatchObject({ owner: "flight", flightTriage: "handling" });
      expect(
        needsYouItems(attentionItems(cfg, store, NOW, NO_LOCK, [])).map((i) => i.key),
      ).not.toContain(`note:${HUB_UPDATE_HELD_KEY}`);
      // the predicates agree with the owner: FLIGHT may keep it
      expect(
        isOperatorCall({ key: `note:${HUB_UPDATE_HELD_KEY}`, kind: "blocked" }, store, cfg),
      ).toBe(false);
      expect(item && protectedDecisionItem(store, item, cfg, NOW)).toBe(false);
    });

    it("stays FLIGHT's, off Needs you, after FLIGHT's window has passed", () => {
      flight();
      held(HUB_UPDATE_HELD_KEY);
      const cfg = superuser();
      const at = NOW - 5 * MIN + FLIGHT_TRIAGE_WAIT_MS + HOUR;
      const late = heldItem(cfg, at);
      expect(late).toMatchObject({ owner: "flight", flightTriage: "handling" });
      expect(late?.triageDueAt).toBeUndefined();
      expect(
        needsYouItems(attentionItems(cfg, store, at, NO_LOCK, [])).map((i) => i.key),
      ).not.toContain(`note:${HUB_UPDATE_HELD_KEY}`);
    });

    it("stays FLIGHT's however long ago the Update was first held", () => {
      flight();
      held(HUB_UPDATE_HELD_KEY, NOW - MIN);
      store.setSetting(HUB_UPDATE_HELD_SINCE, String(NOW - 25 * MIN));
      expect(heldItem(superuser())).toMatchObject({ owner: "flight", flightTriage: "handling" });
    });

    it("is the operator's at once when FLIGHT is stopped", () => {
      flight({ state: "stopped" });
      held(HUB_UPDATE_HELD_KEY);
      expect(heldItem(superuser())).toMatchObject({ owner: "operator" });
    });

    it("is the operator's on a standard repo, and with no FLIGHT seat", () => {
      flight();
      held(HUB_UPDATE_HELD_KEY, NOW - 30 * MIN);
      // as before this change: nobody can run it for FLIGHT, so it is the operator's once missed
      const item = heldItem(c);
      expect(item).toMatchObject({ owner: "operator", flightTriage: "missed" });
      expect(
        isOperatorCall({ key: `note:${HUB_UPDATE_HELD_KEY}`, kind: "blocked" }, store, c),
      ).toBe(true);
      const noFlight: CcConfig = {
        ...superuser(),
        crew: c.crew && {
          ...c.crew,
          sessions: c.crew.sessions.map((s) => ({
            ...s,
            seats: s.seats.filter((x) => x.id !== "flight-1"),
          })),
        },
      };
      expect(heldItem(noFlight)).toMatchObject({ owner: "operator" });
      expect(item && protectedDecisionItem(store, item, c, NOW)).toBe(true);
    });

    it("keeps a person-only Update the operator's from the start, whoever FLIGHT is", () => {
      flight();
      held(HUB_UPDATE_PERSON_KEY);
      const cfg = superuser();
      const item = heldItem(cfg, NOW, HUB_UPDATE_PERSON_KEY);
      expect(item).toMatchObject({ owner: "operator" });
      expect(item?.flightTriage).toBeUndefined();
      expect(needsYouAlert({ key: `note:${HUB_UPDATE_PERSON_KEY}`, kind: "blocked" })).toBe(true);
      expect(
        isOperatorCall({ key: `note:${HUB_UPDATE_PERSON_KEY}`, kind: "blocked" }, store, cfg),
      ).toBe(true);
      expect(item && protectedDecisionItem(store, item, cfg, NOW)).toBe(true);
      expect(
        needsYouItems(attentionItems(cfg, store, NOW, NO_LOCK, [])).map((i) => i.key),
      ).toContain(`note:${HUB_UPDATE_PERSON_KEY}`);
    });
  });
});

import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKGROUND_STALL_MS,
  type BoardItem,
  COMMS_CAPCOM,
  COMMS_CONTROLLER,
  CREW_PAUSE_SETTING,
  carriedFrom,
  FLIGHT_BATCH_MS,
  FLIGHT_CONFLICTS_MAX,
  FLIGHT_CONTEXT_GROWTH_TOKENS,
  FLIGHT_CONTEXT_ROTATE_TOKENS,
  FLIGHT_DEBOUNCE_MS,
  FLIGHT_DOWN_NOTE_KEY,
  FLIGHT_DOWN_STALL_MS,
  FLIGHT_FIRST_CONTEXT_SETTING,
  FLIGHT_GHOST_MS,
  FLIGHT_GUARD_AGAIN_COOLDOWN_MS,
  FLIGHT_GUARD_COOLDOWN_MS,
  FLIGHT_GUARD_SETTING,
  FLIGHT_HANDOVER_ASK,
  FLIGHT_HANDOVER_TOPIC,
  FLIGHT_HEADLINE,
  FLIGHT_HOUR_MS,
  FLIGHT_IDLE_MS,
  FLIGHT_IDLE_SEAT_AGAIN_MAX_MS,
  FLIGHT_IDLE_SEAT_AGAIN_MS,
  FLIGHT_IDLE_SEAT_WAKE_MS,
  FLIGHT_LOOPS_SETTING,
  FLIGHT_MAIN_SETTING,
  FLIGHT_MAX_WAKES,
  FLIGHT_MERGE_STALL_MS,
  FLIGHT_MESSAGE_UNDELIVERED_MS,
  FLIGHT_MIN_WAKE_GAP_MS,
  FLIGHT_MODE_SETTING,
  FLIGHT_NOTE_KEY,
  FLIGHT_NOTE_SECTIONS,
  FLIGHT_READY_STALL_MS,
  FLIGHT_RETROSPECTIVE_SETTING,
  FLIGHT_REVIEW_STALL_MS,
  FLIGHT_REWORK_UNSENT_MS,
  FLIGHT_ROTATIONS_MAX,
  FLIGHT_RUN_TOOLS_SETTING,
  FLIGHT_RUNAWAY_AUTO_LIFT_MS,
  FLIGHT_RUNAWAY_SETTING,
  FLIGHT_SIGNAL_KEEP_MS,
  FLIGHT_SIGNALS_SETTING,
  FLIGHT_STALL_RESTART_MS,
  FLIGHT_STALL_RESTARTS_MAX,
  FLIGHT_TICK_MS,
  FLIGHT_WAKE_HEAD,
  FLIGHT_WAKE_SETTING,
  type FlightLedgerEntry,
  type FlightSeatState,
  type FlightState,
  type FlightWake,
  FOR_THE_CONTROLLER,
  flightDownText,
  flightStallLoopText,
  flightStartFailedText,
  GITHUB_RATE_SETTING,
  handoverKey,
  IDLE_SEAT_AGAIN_ASK,
  idleLong,
  NEW_LOOP,
  PACE_SETTING,
  type PullRequestView,
  questionAgainAsk,
  RULING_PARK,
  type Run,
  type RunDigest,
  type SeatSessionRow,
  STUCK_PARK,
  wakeLine,
  wakeSummary,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/api.ts";
import { closeSettledQuestions } from "../src/attention/question-watch.ts";
import { ChangeBus } from "../src/bus.ts";
import { flightQuestion } from "../src/comms/index.ts";
import type { CcConfig, CrewSeatConfig } from "../src/config.ts";
import { tickLogOf } from "../src/engine/ticks.ts";
import { collaborator } from "../src/flight/collaborators.ts";
import * as retrospective from "../src/flight/retrospective.ts";
import {
  flightLoopHeartbeat,
  idleSeatWake,
  markFlightSignalsShown,
  observeFlightChecks,
  observeFlightMain,
  recordSeatCall,
  recordSeatCallForFlight,
} from "../src/flight/signals.ts";
import {
  deliveredFacts,
  flightOwnSeatIds,
  flightSeat,
  flightSeatView,
  flightState,
  flightView,
  flightWake,
  flightWakeHistory,
  lastRecordedWake,
  markItemsShown,
  markPrsShown,
  onlySettled,
  ownReply,
  pending,
  trackIdleSeat,
  urgentChange,
  wakeFacts,
} from "../src/flight/state.ts";
import {
  ANNOUNCED_MAX,
  createFlightWatch,
  type FlightWatch,
  type FlightWatchDeps,
  flightToolsDigest,
} from "../src/flight/watch.ts";
import { attentionItems } from "../src/hud/hud.ts";
import { CMUX_CLEAR_MARK, foldTranscript } from "../src/run/streamjson.ts";
import { recordNoReport } from "../src/runtime/no-report.ts";
import type { SeatFacts, SendResult, SupervisorEvent } from "../src/runtime/supervisor.ts";
import { weeklyProjection } from "../src/spend/projection.ts";
import { Store } from "../src/store.ts";
import {
  createHeldUpdateNote,
  FLIGHT_UPDATE_WAKE_MS,
  HUB_UPDATE_HELD_KEY,
  recordHeldStart,
} from "../src/update.ts";

const T0 = Date.parse("2026-10-22T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const seat = (id: string, role: string, extra: Partial<CrewSeatConfig> = {}): CrewSeatConfig => ({
  id,
  role,
  accountId: "claude-main",
  model: "opus",
  area: [],
  ...extra,
});
const config: CcConfig = {
  operator: { id: "op", timezone: "Europe/London" },
  accounts: [{ id: "claude-main", vendor: "claude", alertAt: 80, stopAt: 95 }],
  repos: [{ id: "mc", github: "o/mc", project: 1, statusMap: {}, autonomy: "draft" }],
  loops: [],
  poll: { usageMinutes: 30, githubSeconds: 60 },
  crew: {
    worktrees: "/tmp/none",
    maxSeats: 8,
    sessions: [
      {
        id: "s1",
        repoId: "mc",
        checkout: "/tmp/none/clone",
        seats: [
          seat("flight-1", "FLIGHT"),
          seat("guido-1", "GUIDO", { area: ["apps/**"] }),
          seat("inco-1", "INCO", { area: ["apps/web/**"] }),
          seat("retro-1", "RETRO", { mode: "scratch" }),
        ],
      },
    ],
  },
};

/** FLIGHT runs in mc's session; eBull's build seat sits in a session of its own (#2418). */
const multi: CcConfig = {
  ...config,
  repos: [
    ...config.repos,
    { id: "eb", github: "o/eb", project: 2, statusMap: {}, autonomy: "draft" },
  ],
  crew: {
    ...(config.crew as NonNullable<CcConfig["crew"]>),
    sessions: [
      ...(config.crew?.sessions ?? []),
      {
        id: "s-eb",
        repoId: "eb",
        checkout: "/tmp/none/eb",
        seats: [seat("guido-eb", "GUIDO", { area: ["app/**"] })],
      },
    ],
  },
};

let dir: string;
let store: Store;
let bus: ChangeBus;
let nowMs: number;
let watch: FlightWatch;
let emitted: string[];
let startCalls: { seatId: string; first: string | undefined }[];
let sendCalls: {
  runId: string;
  key: string;
  text: string;
  cost?: { wake: number; pieces: readonly { section: string; bytes: number }[] };
}[];
let endCalls: string[];
let statusCalls: number;
let startFails: string | null;
let sendFails = false;
let busySeats: { seatId: string; state: "running" }[] = [];
let facts: SeatFacts | null;
/** What the supervisor's `sessionAlive` answers for FLIGHT. */
let alive: boolean | null;
let resumeCalls: string[];
/** What a take-back does, when a test says. */
let onResume: ((runId: string) => void | Promise<void>) | null;
let enabled: boolean;
let started = 0;
let listener: ((e: SupervisorEvent) => void) | null = null;

const run = (id: string, agentId: string, over: Partial<Run> = {}): Run => ({
  id,
  agentId,
  repoId: "mc",
  seq: 1,
  startedAt: T0,
  endedAt: null,
  status: "running",
  sessionId: "cli",
  model: "opus",
  branch: null,
  ticket: null,
  costUsd: null,
  tokens: null,
  transcriptPath: "/x",
  prs: [],
  summary: null,
  ...over,
});
const row = (seatId: string, runId: string | null, state: SeatSessionRow["state"] = "idle") => ({
  seatId,
  runId,
  cliSessionId: "cli",
  state,
  reason: null,
  worktree: null,
  updatedAt: T0,
});
const live = (seatId: string, runId: string) => {
  store.upsertRun(run(runId, seatId));
  store.setSeatSession(row(seatId, runId));
};
/** FLIGHT is running between turns, and the two developer seats each hold a run. */
const liveCrew = () => {
  live("flight-1", "r-flight");
  live("guido-1", "r-guido");
  live("inco-1", "r-inco");
  facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
};
/** Only FLIGHT is running between turns: no developer seat holds a run, so the crew is idle. */
const flightOnly = () => {
  live("flight-1", "r-flight");
  facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
};
/** The developer seats' runs end: only FLIGHT may be live, so the pace is the idle one. */
const idleCrew = () => {
  for (const [seatId, runId] of [
    ["guido-1", "r-guido"],
    ["inco-1", "r-inco"],
  ] as const) {
    store.upsertRun(run(runId, seatId, { endedAt: nowMs, status: "ok" }));
    store.setSeatSession(row(seatId, null));
  }
};
const ask = (agentId = "guido-1", runId = "r-guido", at = nowMs) =>
  store.addQuestion({ agentId, runId, text: "Which lane?", at });
const notesOpen = () => store.notes().filter((n) => n.key === FLIGHT_NOTE_KEY);
const noFlight = () => {
  const runId = store.seatSession("flight-1")?.runId ?? "r-flight";
  store.upsertRun(run(runId, "flight-1", { endedAt: nowMs, status: "ok" }));
  store.setSeatSession(row("flight-1", null));
};

const makeWatch = (
  over: Pick<
    FlightWatchDeps,
    | "refreshAuthors"
    | "log"
    | "blocked"
    | "announcedMax"
    | "startupNotice"
    | "clearStartupNotice"
    | "areas"
  > & { config?: CcConfig } = {},
) => {
  watch = createFlightWatch({
    ...over,
    config: over.config ?? config,
    store,
    bus,
    enabled: true,
    now: () => nowMs,
    supervisor: {
      status: () => {
        statusCalls++;
        return { enabled, note: null };
      },
      on: (fn) => {
        listener = fn;
        return () => {};
      },
      busy: () => busySeats,
      seatFacts: () => facts,
      startWatch: async (seatId, opts) => {
        startCalls.push({ seatId, first: opts?.first });
        if (startFails !== null) throw new Error(startFails);
        const runId = `r-flight-${++started}`;
        store.upsertRun(run(runId, seatId));
        store.setSeatSession(row(seatId, runId));
        facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
        if (alive === false) alive = true;
        return { runId };
      },
      send: async (runId, key, text, cost): Promise<SendResult> => {
        sendCalls.push({ runId, key, text, cost });
        if (sendFails) return "busy";
        const ok = store.claimLine(key, {
          runId,
          seatId: "flight-1",
          origin: "engine",
          text,
          at: nowMs,
        });
        return ok ? "sent" : "dup";
      },
      endRunByEngine: async (runId) => {
        endCalls.push(runId);
        store.upsertRun(run(runId, "flight-1", { endedAt: nowMs, status: "ok" }));
        store.setSeatSession(row("flight-1", null));
      },
      sessionAlive: () => alive,
      resumeRun: async (runId) => {
        resumeCalls.push(runId);
        await onResume?.(runId);
      },
    },
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), "mc-flight-watch-"));
  store = new Store(join(dir, "mc.sqlite"));
  // T0 is after 03:00 on Oct 22: these watcher tests start after today's report was delivered.
  // The daily-retrospective tests below advance to later days to exercise preparation itself.
  store.setSetting(
    `${FLIGHT_RETROSPECTIVE_SETTING}:mc`,
    JSON.stringify({ day: "2026-10-22", told: true }),
  );
  bus = new ChangeBus();
  emitted = [];
  bus.subscribe((t) => emitted.push(t));
  nowMs = T0;
  startCalls = [];
  sendCalls = [];
  endCalls = [];
  statusCalls = 0;
  startFails = null;
  sendFails = false;
  busySeats = [];
  facts = null;
  alive = null;
  resumeCalls = [];
  onResume = null;
  enabled = true;
  started = 0;
  listener = null;
  vi.setSystemTime(T0);
  makeWatch();
});
afterEach(() => {
  watch.stop();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe("FLIGHT seat projection", () => {
  it("keeps the full view's seat across watch and session lifecycle states", () => {
    const flight = (cfg: CcConfig) => {
      const entry = cfg.crew?.sessions[0]?.seats.find((candidate) => candidate.id === "flight-1");
      if (entry === undefined) throw new Error("missing FLIGHT seat");
      return entry;
    };
    const expected = (state: SeatSessionRow["state"] | null, live: boolean) => ({
      id: "flight-1",
      call: "FLIGHT-1",
      model: "opus",
      state,
      live,
      turns: state === null ? null : { n: 1, max: FLIGHT_MAX_WAKES + 1 },
      context:
        state === null
          ? null
          : { tokens: null, rotateAt: FLIGHT_CONTEXT_ROTATE_TOKENS, text: null },
    });
    const check = (want: ReturnType<typeof expected>) => {
      expect(flightSeatView(config, store, () => alive)).toEqual(want);
      expect(flightView(config, store, nowMs, () => alive).seat).toEqual(want);
    };

    check(expected(null, false));
    live("flight-1", "r-flight");
    alive = true;
    check(expected("idle", true));
    store.setSeatSession(row("flight-1", "r-flight", "stopped"));
    check(expected("stopped", false));
    store.setSeatSession(row("flight-1", "r-flight", "parked"));
    check(expected("parked", false));
    store.upsertRun(run("r-flight", "flight-1", { endedAt: nowMs, status: "ok" }));
    store.setSeatSession(row("flight-1", "r-flight", "idle"));
    check(expected("idle", false));
    store.upsertRun(run("r-flight", "flight-1"));
    alive = null;
    check(expected("idle", true));

    const noWatch = structuredClone(config);
    flight(noWatch).retiring = true;
    expect(flightSeatView(noWatch, store, () => alive)).toBeNull();
    expect(flightView(noWatch, store, nowMs, () => alive).seat).toBeNull();

    const unavailable = structuredClone(config);
    Object.assign(flight(unavailable), {
      modelVendor: "codex" as const,
      model: "unknown",
    });
    expect(flightSeatView(unavailable, store, () => alive)).toBeNull();
    expect(flightView(unavailable, store, nowMs, () => alive).seat).toBeNull();

    const replacement = structuredClone(config);
    flight(replacement).retiring = true;
    const seats = replacement.crew?.sessions[0]?.seats;
    if (seats === undefined) throw new Error("missing crew session");
    seats.push(seat("flight-2", "FLIGHT"));
    const replacementSeat = {
      id: "flight-2",
      call: "FLIGHT-2",
      model: "opus",
      state: null,
      live: false,
      turns: null,
      context: null,
    };
    expect(flightSeatView(replacement, store, () => alive)).toEqual(replacementSeat);
    expect(flightView(replacement, store, nowMs, () => alive).seat).toEqual(replacementSeat);
  });

  it("does not read decision, wake-cost, wait-chain, or prompt history", () => {
    live("flight-1", "r-flight");
    vi.spyOn(store, "flightDecisions").mockImplementation(() => {
      throw new Error("decision history read");
    });
    vi.spyOn(store, "agentPromptWakes").mockImplementation(() => {
      throw new Error("prompt history read");
    });
    vi.spyOn(store, "runsOverlapping").mockImplementation(() => {
      throw new Error("wake cost read");
    });
    vi.spyOn(store, "commsTo").mockImplementation(() => {
      throw new Error("wait-chain read");
    });

    expect(flightSeatView(config, store, () => true)).toMatchObject({
      id: "flight-1",
      live: true,
    });
  });
});

const stored = (number: number, over: Partial<PullRequestView> = {}): PullRequestView => ({
  repoId: "mc",
  number,
  title: `PR ${number}`,
  url: "u",
  branch: `feature/${number}-x`,
  ticket: `mc#${number}`,
  state: "open",
  isDraft: true,
  review: null,
  ci: null,
  createdAt: T0,
  updatedAt: T0,
  mergedAt: null,
  headSha: `sha${number}`,
  mergeable: null,
  author: null,
  assignees: [],
  ...over,
});
const listed = () => flightState({ config, store, busy: [], now: nowMs }).prs;

describe("FLIGHT's PR list", () => {
  it("names a watchdog restart in a fresh FLIGHT's first wake, above its digest", async () => {
    const clear = vi.fn();
    makeWatch({
      startupNotice: () => "The hub restarted itself after its watchdog found: spawn EBADF.",
      clearStartupNotice: clear,
    });
    await watch.check();
    const first = startCalls[0]?.first ?? "";
    expect(first).toContain("watchdog found: spawn EBADF");
    expect(() => JSON.parse(first.split("\n").at(-1) ?? "")).not.toThrow();
    expect(clear).toHaveBeenCalledOnce();
  });

  it("names a watchdog restart in the first wake sent to a FLIGHT that outlived the restart", async () => {
    liveCrew();
    let pending: string | null = "The hub restarted itself after its watchdog found: spawn EBADF.";
    makeWatch({
      startupNotice: () => pending,
      clearStartupNotice: () => {
        pending = null;
      },
    });
    sendFails = true;
    ask();
    await watch.check();
    expect(pending).not.toBeNull(); // a wake that did not reach FLIGHT keeps the notice
    sendFails = false;
    await watch.check();
    const sent = sendCalls.at(-1)?.text ?? "";
    expect(startCalls).toEqual([]);
    expect(sent).toContain("watchdog found: spawn EBADF");
    expect(() => JSON.parse(sent.split("\n").at(-1) ?? "")).not.toThrow();
    expect(pending).toBeNull();
  });

  it("sends a surviving FLIGHT its watchdog restart notice without another pending fact", async () => {
    flightOnly();
    let pending: string | null = "The hub restarted itself after its watchdog found: spawn EBADF.";
    makeWatch({
      startupNotice: () => pending,
      clearStartupNotice: () => {
        pending = null;
      },
    });
    sendFails = true;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    expect(pending).not.toBeNull();

    sendFails = false;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls.at(-1)?.text).toContain("watchdog found: spawn EBADF");
    expect(pending).toBeNull();
  });

  it("keeps a PR listed, marked stale with its last good read, when a poll could not read it", () => {
    store.upsertPullRequests("mc", [stored(7)], T0);
    expect(listed()).toEqual([
      {
        ref: "mc#7",
        pr: 7,
        untrustedAuthor: true,
        awaitingFlight: null,
        seat: "",
        runId: "",
        ready: false,
        state: "open",
        headSha: "sha7",
        readAt: "13:00",
        stale: false,
        review: null,
        failingChecks: [],
        reviewRounds: 0,
      },
    ]);
    store.markPullRequestsStale("mc");
    expect(listed()).toMatchObject([{ pr: 7, state: "open", readAt: "13:00", stale: true }]);
    store.upsertPullRequests("mc", [stored(7)], T0 + MIN);
    expect(listed()[0]?.stale).toBe(false);
  });

  it("FLIGHT's first digest lists a merged PR once, and no second wake follows", async () => {
    store.upsertPullRequests("mc", [stored(7, { state: "merged", mergedAt: T0 }), stored(8)], T0);
    await watch.check();
    expect(startCalls).toHaveLength(1);
    const first = JSON.parse(startCalls[0]?.first?.split("\n").at(-1) ?? "") as FlightWake;
    expect(first.prs.entries.map((p) => [p.pr, p.state])).toEqual([
      [7, "merged"],
      [8, "open"],
    ]);
    expect(listed().map((p) => p.pr)).toEqual([8]);
    facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
    await watch.check();
    expect(sendCalls).toEqual([]);
  });

  it("lists a merged PR once, then drops it", () => {
    store.upsertPullRequests("mc", [stored(7), stored(8)], T0);
    store.upsertPullRequests("mc", [stored(7, { state: "merged", mergedAt: T0 })], T0 + MIN);
    expect(listed().map((p) => [p.pr, p.state])).toEqual([
      [7, "merged"],
      [8, "open"],
    ]);
    // reading is not delivering: it stays listed until FLIGHT has received it
    expect(listed().map((p) => p.pr)).toEqual([7, 8]);
    markPrsShown(store, flightState({ config, store, busy: [], now: nowMs }));
    expect(listed().map((p) => p.pr)).toEqual([8]);
  });

  it("a wake that failed to send still lists the merged PR at the next one", async () => {
    liveCrew();
    ask();
    store.upsertPullRequests("mc", [stored(7, { state: "merged", mergedAt: T0 })], T0);
    sendFails = true;
    await watch.check();
    sendFails = false;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    const last = JSON.parse(sendCalls[1]?.text.split("\n").at(-1) ?? "") as FlightWake;
    expect(last.prs.entries.map((p) => [p.pr, p.state])).toEqual([[7, "merged"]]);
    await watch.check();
    expect(sendCalls).toHaveLength(2);
  });

  it("sends a due wake with the wake's number and its digest and lessons pieces", async () => {
    liveCrew();
    ask();
    store.upsertPullRequests("mc", [stored(7, { state: "merged", mergedAt: T0 })], T0);
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    const call = sendCalls[0];
    expect(call?.cost?.wake).toBe(1);
    expect(call?.cost?.pieces.map((p) => p.section)).toEqual(["lessons", "digest"]);
    const digest = JSON.stringify(JSON.parse(call?.text.split("\n").at(-1) ?? ""));
    expect(call?.cost?.pieces.reduce((n, p) => n + p.bytes, 0)).toBe(Buffer.byteLength(digest));
  });

  it("does not wake again when a merged PR leaves the list after its wake", async () => {
    liveCrew();
    ask();
    store.upsertPullRequests("mc", [stored(7, { state: "merged", mergedAt: T0 }), stored(8)], T0);
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });

  it("still lists the PR of a parked run, with its seat", () => {
    live("guido-1", "r-guido");
    store.upsertRun(run("r-guido", "guido-1", { ticket: "mc#7" }));
    store.setRunLoop("r-guido", {
      ...NEW_LOOP,
      phase: "parked",
      hold: { kind: "silent", reason: "x", ended: false, worktree: null, wake: false },
      prNumber: 7,
    });
    store.upsertPullRequests("mc", [stored(7)], T0);
    expect(listed()).toMatchObject([{ pr: 7, seat: "guido-1", state: "open" }]);
  });
});

describe("FLIGHT's conflicting files", () => {
  const state = (conflicts?: { file: string; prs: number[] }[]) =>
    flightState({ config, store, busy: [], now: nowMs, ...(conflicts ? { conflicts } : {}) });

  it("lists the conflicting files the caller checked, with their PRs", () => {
    expect(state([{ file: "b.ts", prs: [7, 8] }]).conflicts).toEqual([
      { file: "b.ts", prs: [7, 8] },
    ]);
  });

  it("has an empty list when none is known", () => {
    expect(state().conflicts).toEqual([]);
    expect(state().conflictsMore).toBeUndefined();
  });

  it("lists FLIGHT_CONFLICTS_MAX files and counts the rest", () => {
    const all = Array.from({ length: FLIGHT_CONFLICTS_MAX + 3 }, (_, n) => ({
      file: `f${String(n).padStart(2, "0")}.ts`,
      prs: [7, 8],
    }));
    const s = state(all);
    expect(s.conflicts).toHaveLength(FLIGHT_CONFLICTS_MAX);
    expect(s.conflictsMore).toBe(3);
  });
});

describe("FLIGHT's evidence", () => {
  const check = (name: string, state: "passing" | "failing" | "pending") => ({
    name,
    kind: "check" as const,
    state,
    conclusion: state,
    attempt: 1,
    url: null,
  });
  const review = (
    sha: string,
    spec: "pass" | "fail",
    findings: number,
    at = T0,
    runId = "r-retro",
    round = 1,
  ) => {
    const id = store.requestReview({
      authorRunId: "r-guido",
      repoId: "mc",
      seatId: "guido-1",
      prNumber: 7,
      sha,
      epoch: 0,
      attempt: 1,
      round,
      at,
    });
    if (id === null) throw new Error("review not queued");
    store.setReviewState(id, ["queued"], "running", { runId, at });
    store.recordFindings(id, runId, {
      verdict: { spec, quality: "pass" },
      summary: "s",
      findings: Array.from({ length: findings }, () => ({
        severity: "Critical" as const,
        file: "a.ts",
        line: 1,
        summary: "x",
        scenario: "y",
        fix: "z",
      })),
      at,
    });
  };
  const parkedOf = () =>
    flightState({ config, store, busy: [], now: nowMs }).seats.find((s) => s.id === "guido-1")
      ?.parked;
  const park = (kind: string) => {
    live("guido-1", "r-guido");
    store.setRunLoop("r-guido", {
      ...NEW_LOOP,
      phase: "parked",
      hold: { kind, reason: "x", ended: false, worktree: null, wake: false },
    });
  };

  it("carries RETRO's verdict, blocking findings, head and failing checks on a PR", () => {
    store.upsertPullRequests(
      "mc",
      [stored(7, { checks: [check("lint", "failing"), check("test", "passing")] })],
      T0,
    );
    review("sha7", "fail", 2);
    expect(listed()[0]).toMatchObject({
      headSha: "sha7",
      failingChecks: ["lint"],
      review: { spec: "fail", quality: "pass", blocking: 2, sha: "sha7" },
    });
  });

  describe("a crew PR nobody owns", () => {
    const state = () => flightState({ config, store, busy: [], now: nowMs });
    const unheld = () => state().prs.find((p) => p.pr === 7)?.unheld;
    const fact = () => (JSON.parse(wakeFacts(state())) as Record<string, unknown[]>).unheld;
    /** A crew run that carried PR 7 and ended at T0 without finishing it, as a hand-over leaves it. */
    const endedHolder = (over: Partial<Run> = {}) =>
      store.upsertRun(
        run("r-guido", "guido-1", {
          ticket: "mc#7",
          branch: "feature/7-x",
          endedAt: T0,
          status: "ok",
          loop: {
            ...NEW_LOOP,
            phase: "parked",
            prNumber: 7,
            hold: {
              kind: "ended",
              reason: "run ended (stopped)",
              ended: true,
              worktree: null,
              wake: false,
            },
          },
          ...over,
        }),
      );
    const pr = (over: Partial<PullRequestView> = {}) =>
      store.upsertPullRequests("mc", [stored(7, over)], nowMs);

    it("is marked with its CI verdict once nobody has owned it for five minutes and CI has settled", () => {
      endedHolder();
      nowMs = T0 + 10 * MIN;
      pr({ ci: "pending" });
      expect(unheld()).toBeUndefined();
      expect(pending(state())).toBe(false);
      pr({ ci: "passing" });
      expect(unheld()).toBe("passing");
      expect(fact()).toEqual(["7:sha7:passing:unreviewed"]);
      expect(pending(state())).toBe(true);
      pr({ ci: "failing" });
      expect(fact()).toEqual(["7:sha7:failing:unreviewed"]);
      pr({ ci: "passing" });
      review("sha7", "fail", 3);
      expect(fact()).toEqual(["7:sha7:passing:3"]);
    });

    it("is not marked in the five minutes after its run ended, which covers a hand-over", () => {
      endedHolder();
      nowMs = T0 + 4 * MIN;
      pr({ ci: "passing" });
      expect(unheld()).toBeUndefined();
      nowMs = T0 + 5 * MIN;
      expect(unheld()).toBe("passing");
    });

    it("is not marked once a new run is on its branch, before that run has pushed", () => {
      endedHolder();
      nowMs = T0 + 10 * MIN;
      pr({ ci: "passing" });
      expect(unheld()).toBe("passing");
      store.upsertRun(
        run("r-next", "inco-1", {
          ticket: "mc#7",
          branch: "feature/7-x",
          startedAt: nowMs,
          loop: NEW_LOOP,
        }),
      );
      expect(unheld()).toBeUndefined();
    });

    it("is not marked when no crew run carried it in the last day, or when its last read failed", () => {
      nowMs = T0 + 10 * MIN;
      pr({ ci: "passing" });
      expect(unheld()).toBeUndefined(); // opened outside the crew
      endedHolder({ endedAt: T0 - 25 * HOUR });
      expect(unheld()).toBeUndefined(); // left alone for over a day
      endedHolder();
      expect(unheld()).toBe("passing");
      // draft or ready makes no difference: a ready PR the hub will not review must not hide
      pr({ ci: "passing", isDraft: false });
      expect(unheld()).toBe("passing");
      store.markPullRequestsStale("mc");
      expect(unheld()).toBeUndefined();
    });

    it("is not marked while a seat's run holds it, though FLIGHT's ended session touched it later", () => {
      nowMs = T0 + 30 * MIN;
      store.upsertRun(
        run("r-guido", "guido-1", {
          ticket: "mc#7",
          branch: "feature/7-x",
          loop: { ...NEW_LOOP, phase: "review", prNumber: 7 },
        }),
      );
      store.upsertRun(
        run("r-flight-old", "flight-1", {
          loopKind: "watch",
          startedAt: T0 + MIN,
          endedAt: T0 + 10 * MIN,
          status: "ok",
          prs: [{ repo: "o/mc", number: 7 }],
        }),
      );
      pr({ ci: "passing" });
      expect(unheld()).toBeUndefined();
    });

    it("is urgent on each new result and settles when a seat takes the PR", () => {
      endedHolder();
      nowMs = T0 + 10 * MIN;
      pr({ ci: "pending" });
      const waiting = wakeFacts(state());
      pr({ ci: "passing" });
      const green = wakeFacts(state());
      expect(urgentChange(waiting, green)).toBe(true);
      expect(wakeFacts(state())).toBe(green);
      review("sha7", "fail", 3);
      const reviewed = wakeFacts(state());
      expect(urgentChange(green, reviewed)).toBe(true);
      store.upsertRun(
        run("r-next", "inco-1", {
          ticket: "mc#7",
          branch: "feature/7-x",
          startedAt: nowMs,
          loop: NEW_LOOP,
        }),
      );
      expect(onlySettled(reviewed, wakeFacts(state()))).toBe(true);
    });
  });

  it("carries the latest reported review, not an earlier or unreported one", () => {
    store.upsertPullRequests("mc", [stored(7, {})], T0);
    review("sha6", "fail", 2, T0, "r-retro", 1);
    review("sha7", "pass", 0, T0 + 1, "r-retro-2", 2);
    const failed = store.requestReview({
      authorRunId: "r-guido",
      repoId: "mc",
      seatId: "guido-1",
      prNumber: 7,
      sha: "sha8",
      epoch: 0,
      attempt: 1,
      round: 3,
      at: T0 + 2,
    });
    if (failed === null) throw new Error("review not queued");
    store.setReviewState(failed, ["queued"], "failed", { at: T0 + 2, failure: "crashed" });
    expect(listed()[0]?.review).toEqual({
      spec: "pass",
      quality: "pass",
      blocking: 0,
      sha: "sha7",
    });
  });

  it("carries a ruling park's last report, cut to 1,500 characters", () => {
    park("ruling");
    store.addEvidence("r-guido", "old", T0);
    store.addEvidence("r-guido", "r".repeat(2000), T0 + 1);
    expect(parkedOf()?.report).toHaveLength(1500);
    expect(parkedOf()?.report?.startsWith("rrr")).toBe(true);
  });

  it("carries a review-ruling park's report too", () => {
    park("review-ruling");
    store.addEvidence("r-guido", "short", T0);
    expect(parkedOf()?.report).toBe("short");
  });

  it("carries no report on other parks", () => {
    park("silent");
    store.addEvidence("r-guido", "note", T0);
    expect(parkedOf()?.report).toBeUndefined();
  });
});

describe("FLIGHT's flow queues", () => {
  it("names an open PR whose run ended as unowned and waiting for a run", () => {
    store.upsertRun(run("r-ended", "guido-1", { ticket: "mc#7", endedAt: T0, status: "failed" }));
    store.upsertPullRequests("mc", [stored(7)], T0);

    const state = flightState({ config, store, busy: [], now: T0 + MIN });
    expect(state.prFlow?.rows).toMatchObject([
      {
        pr: 7,
        owner: "nobody",
        stage: "building",
        waitsOn: [`no run since 12:00`],
        lastAction: "run ended",
        lastActor: "guido-1",
      },
    ]);
  });

  it("names a set-aside PR behind the seat's current PR", () => {
    store.upsertRun(run("r-held", "guido-1", { ticket: "mc#7" }));
    store.setRunLoop("r-held", {
      ...NEW_LOOP,
      phase: "review",
      prNumber: 7,
      hold: { kind: null, reason: null, ended: false, worktree: "/w", wake: false },
    });
    store.upsertRun(run("r-current", "guido-1", { ticket: "mc#8", startedAt: T0 + 1 }));
    store.setRunLoop("r-current", { ...NEW_LOOP, phase: "ci", prNumber: 8 });
    store.upsertPullRequests("mc", [stored(7), stored(8)], T0);

    expect(flightState({ config, store, busy: [], now: T0 + MIN }).prFlow?.rows).toContainEqual(
      expect.objectContaining({ pr: 7, owner: "guido-1 is on PR 8 (2nd in its queue)" }),
    );
  });

  it("calculates merged throughput and open-to-merge percentiles for both windows", () => {
    store.upsertPullRequests(
      "mc",
      [
        stored(7, { state: "merged", createdAt: T0 - 4 * MIN, mergedAt: T0 - MIN }),
        stored(8, { state: "merged", createdAt: T0 - 10 * MIN, mergedAt: T0 - 5 * MIN }),
      ],
      T0,
    );

    expect(flightState({ config, store, busy: [], now: T0 }).prFlow?.metrics).toMatchObject([
      { windowMs: 24 * 60 * MIN, merged: 2, openToMerge: { p50Ms: 3 * MIN, p90Ms: 5 * MIN } },
      { windowMs: 7 * 24 * 60 * MIN, merged: 2, openToMerge: { p50Ms: 3 * MIN, p90Ms: 5 * MIN } },
    ]);
  });

  it("keeps a review carried across a main merge current", () => {
    live("guido-1", "r-guido");
    store.setRunLoop("r-guido", {
      ...NEW_LOOP,
      phase: "ci",
      prNumber: 7,
      carry: { from: "old-sha", to: "new-sha" },
    });
    store.upsertPullRequests("mc", [stored(7, { headSha: "old-sha", ci: "passing" })], T0);
    const oldReview = store.requestReview({
      authorRunId: "r-guido",
      repoId: "mc",
      seatId: "retro-1",
      prNumber: 7,
      sha: "old-sha",
      epoch: 0,
      attempt: 1,
      round: 1,
      at: T0,
    });
    if (oldReview === null) throw new Error("review not queued");
    store.setReviewState(oldReview, ["queued"], "running", { runId: "r-retro", at: T0 });
    store.recordFindings(oldReview, "r-retro", {
      verdict: { spec: "pass", quality: "pass" },
      summary: "clean",
      findings: [],
      at: T0,
    });
    store.upsertPullRequests("mc", [stored(7, { headSha: "new-sha", ci: "passing" })], T0 + MIN);

    expect(carriedFrom({ from: "old-sha", to: "new-sha" }, null, "new-sha")).toBe("old-sha");
    expect(flightState({ config, store, busy: [], now: T0 + MIN }).mergeQueue).toEqual([]);
  });

  it("waits for review when the reported review is from an older PR head", () => {
    store.upsertPullRequests("mc", [stored(7, { headSha: "old-sha", ci: "passing" })], T0);
    const oldReview = store.requestReview({
      authorRunId: "r-author",
      repoId: "mc",
      seatId: "retro-1",
      prNumber: 7,
      sha: "old-sha",
      epoch: 0,
      attempt: 1,
      round: 1,
      at: T0,
    });
    if (oldReview === null) throw new Error("review not queued");
    store.setReviewState(oldReview, ["queued"], "running", { runId: "r-retro", at: T0 });
    store.recordFindings(oldReview, "r-retro", {
      verdict: { spec: "pass", quality: "pass" },
      summary: "clean",
      findings: [],
      at: T0,
    });
    store.upsertPullRequests("mc", [stored(7, { headSha: "new-sha", ci: "passing" })], T0 + MIN);
    store.requestReview({
      authorRunId: "r-author",
      repoId: "mc",
      seatId: "retro-1",
      prNumber: 7,
      sha: "new-sha",
      epoch: 1,
      attempt: 1,
      round: 1,
      at: T0 + MIN,
    });

    expect(flightState({ config, store, busy: [], now: T0 + MIN }).mergeQueue).toEqual([
      { pr: 7, waitsOn: ["review"] },
    ]);
  });

  it("keeps another repository's reviews out of this session's queue", () => {
    store.requestReview({
      authorRunId: "r-other-author",
      repoId: "other",
      seatId: "retro-other",
      prNumber: 1,
      sha: "other-sha",
      epoch: 0,
      attempt: 1,
      round: 1,
      at: T0,
    });

    const result = flightState({ config, store, busy: [], now: T0 });

    expect(result.reviewQueue).toEqual({
      queued: 0,
      waitMin: 0,
      running: 0,
      seats: [{ seat: "retro-1", queued: 0, running: 0, waitMin: 0, idle: true }],
    });
  });

  it("a reviewer at its quota stop is not idle", () => {
    store.requestReview({
      authorRunId: "r-author-q",
      repoId: "mc",
      seatId: "retro-1",
      prNumber: 9,
      sha: "sha-q",
      epoch: 0,
      attempt: 1,
      round: 1,
      at: T0,
    });
    const later = T0 + 20 * MIN;
    const seatState = () =>
      flightState({ config, store, busy: [], now: later }).reviewQueue?.seats[0];
    expect(seatState()).toMatchObject({ queued: 1, waitMin: 20, idle: true });
    // over the account's stop, the seat cannot start the review: not idle, no fault
    store.addUsage({
      accountId: "claude-main",
      window: "5h",
      at: later,
      pct: 96,
      resetAt: later + 60 * MIN,
      source: "test",
    });
    expect(seatState()).toMatchObject({ queued: 1, idle: false });
  });

  it("names a machine hold that leaves queued reviews without a reviewer", () => {
    const crew = config.crew;
    if (crew === undefined) throw new Error("test fixture has no crew");
    const flowConfig: CcConfig = {
      ...config,
      crew: {
        ...crew,
        sessions: crew.sessions.map((session) => ({
          ...session,
          seats: [...session.seats, seat("retro-2", "RETRO", { mode: "scratch" })],
        })),
      },
    };
    for (let n = 1; n <= 5; n++) {
      store.requestReview({
        authorRunId: `r-author-${n}`,
        repoId: "mc",
        seatId: n % 2 === 0 ? "retro-2" : "retro-1",
        prNumber: n,
        sha: `sha-${n}`,
        epoch: 0,
        attempt: 1,
        round: 1,
        at: T0,
      });
    }
    store.replaceBoard("mc", [
      {
        repoId: "mc",
        issueNumber: 6,
        title: "Ready ticket",
        status: "Ready",
        state: "planned",
        labels: [],
        priority: null,
        updatedAt: T0,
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
        createdAt: T0,
        itemId: "I6",
        projectId: "P1",
      },
    ]);
    store.addMachineSample({
      at: T0,
      cpuPct: null,
      memUsedBytes: 1,
      diskFreeBytes: 10 * 1024 ** 3,
      diskTotalBytes: 100 * 1024 ** 3,
      swapUsedBytes: 0,
      memTotalBytes: 100 * 1024 ** 3,
      memoryPressureFreePct: 90,
      load1: 0,
      cores: 8,
      agents: null,
    });

    const result = flightState({ config: flowConfig, store, busy: [], now: T0 });

    expect(result.reviewQueue).toEqual({
      queued: 5,
      waitMin: 0,
      running: 0,
      seats: [
        { seat: "retro-1", queued: 3, running: 0, waitMin: 0, idle: true },
        { seat: "retro-2", queued: 2, running: 0, waitMin: 0, idle: true },
      ],
    });
    expect(result.flowHolds).toContainEqual({
      kind: "machine",
      reason: "disk free is 10.0 GB (below 15 GB)",
      blocks: "5 queued reviews for 2 idle review seats; 1 eligible ticket for 2 idle build seats",
      feedbackLoop: "the hold blocks reviews; held reviews cannot merge",
      blocking: true,
    });
  });

  it("does not claim a build-only pause blocks a review", () => {
    store.requestReview({
      authorRunId: "r-author",
      repoId: "mc",
      seatId: "retro-1",
      prNumber: 1,
      sha: "sha",
      epoch: 0,
      attempt: 1,
      round: 1,
      at: T0,
    });
    store.setSetting(
      CREW_PAUSE_SETTING,
      JSON.stringify({ seats: ["guido-1"], reason: "builders off", at: T0, by: "operator" }),
    );

    const hold = flightState({ config, store, busy: [], now: T0 }).flowHolds?.find(
      (candidate) => candidate.kind === "crew-pause",
    );

    expect(hold).toMatchObject({
      reason: "builders off",
      blocks: "1 build seat, 0 review seats and 0 queued reviews",
      blocking: false,
    });
  });

  it("lists merge waits, including pending CI and conflicts, and quota and stopped-seat holds", () => {
    live("guido-1", "r-guido");
    store.setRunLoop("r-guido", {
      ...NEW_LOOP,
      phase: "review",
      prNumber: 7,
      awaitingFlight: "sha",
    });
    store.upsertPullRequests(
      "mc",
      [
        stored(7, {
          checks: [
            {
              name: "test",
              kind: "check",
              state: "failing",
              conclusion: "failing",
              attempt: 1,
              url: null,
            },
            {
              name: "build",
              kind: "check",
              state: "pending",
              conclusion: "pending",
              attempt: 1,
              url: null,
            },
          ],
          mergeable: "CONFLICTING",
        }),
      ],
      T0,
    );
    store.addUsage({
      accountId: "claude-main",
      window: "5h",
      at: T0,
      pct: 95,
      resetAt: T0 + MIN,
      source: "test",
    });
    store.setSeatSession(row("inco-1", null, "stopped"));

    const result = flightState({ config, store, busy: [], now: T0 });

    expect(result.mergeQueue).toEqual([
      {
        pr: 7,
        waitsOn: ["CI: test", "CI pending: build", "merge conflict", "review", "FLIGHT merge"],
      },
    ]);
    expect(result.flowHolds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "quota", reason: "GUIDO-1's 5h quota is 95% (stop 95%)" }),
        expect.objectContaining({ kind: "seat-stopped", reason: "INCO-1 is stopped" }),
      ]),
    );
  });
});

const raiseBlocked = (key = "blocked:r1:0", over: Record<string, unknown> = {}) =>
  store.raiseNote({
    key,
    kind: "blocked",
    runId: null,
    seatId: "guido-1",
    repoId: "mc",
    text: "mc#7 parked",
    at: T0,
    ...over,
  });

describe("FLIGHT's items to brief", () => {
  const items = () => flightState({ config, store, busy: [], now: T0 + 5 * MIN }).items;

  it("lists the items with no brief, a failed cleanup included, but not a briefed one", () => {
    live("flight-1", "r-flight");
    raiseBlocked();
    raiseBlocked("cleanup-branch:x");
    // a failed cleanup is FLIGHT's to clear: there is no controller to take it
    expect(items().map((i) => i.key)).toContain("note:cleanup-branch:x");
    expect(items().find((i) => i.key === "note:blocked:r1:0")).toEqual({
      key: "note:blocked:r1:0",
      kind: "blocked",
      ticket: null,
      text: "mc#7 parked",
      ageMin: 5,
      triageRemainingMs: 15 * MIN,
    });
    // an incomplete brief fails the Needs you entry check: still FLIGHT's to rewrite (#1543)
    store.addBrief({
      key: "note:blocked:r1:0",
      context: "The crew asked a question and waits for your answer.",
      recommendation: "r",
      options: [],
      basis: "b",
      at: T0,
    });
    expect(items().map((i) => i.key)).toContain("note:blocked:r1:0");
    // a complete one settles it
    store.addBrief({
      key: "note:blocked:r1:0",
      ask: "Un-park the seat?",
      ticket: "mc#7",
      context: "The crew asked a question and waits for your answer.",
      recommendation: "Un-park it.",
      options: [
        { label: "Un-park", answer: "Go." },
        { label: "Leave", answer: "Wait." },
      ],
      basis: "b",
      at: T0 + 1,
    });
    expect(items().map((i) => i.key)).toEqual(["note:cleanup-branch:x"]);
  });

  it("leaves out FLIGHT's own replies and tags, and keeps another seat's reply", () => {
    live("flight-1", "r-flight");
    const say = (at: number, from: string, to: string, text: string) =>
      store.addComms({ at, from, to, ticket: null, text });
    say(T0, COMMS_CAPCOM, "flight-1", "status?");
    say(T0 + MIN, "flight-1", COMMS_CAPCOM, "No change @CAPCOM");
    say(T0, COMMS_CAPCOM, "guido-1", "how is it going?");
    say(T0 + MIN, "guido-1", COMMS_CAPCOM, "Please confirm the target branch.");
    const listed = items();
    expect(listed.map((i) => i.kind)).toEqual(["message"]);
    expect(listed.some((i) => i.key.includes("flight-1"))).toBe(false);
  });

  it("wakes FLIGHT once for its own question after a brief, not once per follow-up line", async () => {
    liveCrew();
    const say = (at: number, text: string) =>
      store.addComms({ at, from: "flight-1", to: COMMS_CAPCOM, ticket: null, text })?.id ?? "";
    const first = say(T0, "briefed it, @CAPCOM OK?");
    const key = `tag:flight-1:${first}`;
    nowMs = T0 + MIN;
    await watch.check();
    store.addBrief({
      key,
      ask: "Ship it?",
      ticket: "mc#7",
      context: "FLIGHT asked whether the plan can ship and waits for your answer.",
      recommendation: "Ship.",
      options: [
        { label: "Ship", answer: "Go." },
        { label: "Hold", answer: "Wait." },
      ],
      basis: "b",
      at: T0 + 2 * MIN,
    });
    nowMs = T0 + 3 * MIN;
    await watch.check();
    sendCalls.length = 0;
    // two more lines after the brief: the item is relisted, and FLIGHT is woken for it once
    say(T0 + 4 * MIN, "@CAPCOM one more thing, OK?");
    nowMs = T0 + 35 * MIN;
    await watch.check();
    say(T0 + 36 * MIN, "@CAPCOM and another, OK?");
    nowMs = T0 + 37 * MIN;
    await watch.check();
    expect(sendCalls.filter((c) => c.text.includes(key))).toHaveLength(1);
  });

  it("lists nothing without a FLIGHT seat", () => {
    raiseBlocked();
    const cfg = structuredClone(config);
    for (const s of cfg.crew?.sessions[0]?.seats ?? []) if (s.id === "flight-1") s.retiring = true;
    expect(flightState({ config: cfg, store, busy: [], now: T0 }).items).toEqual([]);
  });
});

describe("FLIGHT's brief in the digest", () => {
  const setNotes = (at: number) =>
    store.setFlightBriefSection({
      sessionId: "s1",
      section: "lessons",
      text: "Ship the brief.",
      updatedAt: at,
      updatedBy: "flight-1",
    });

  it("starts FLIGHT with the note sections", async () => {
    setNotes(T0);
    await watch.check();
    const state = JSON.parse(startCalls[0]?.first?.split("\n")[2] ?? "") as FlightWake;
    expect(state.brief?.map((b) => b.section)).toEqual(FLIGHT_NOTE_SECTIONS);
    expect(state.brief?.[3]?.text).toBe("Ship the brief.");
  });

  it("carries a ledger index and headline, and a ledger edit does not wake FLIGHT", async () => {
    for (const [section, text] of [
      ["in_progress", "Wiring the page."],
      [FLIGHT_HEADLINE, "H"],
    ] as const) {
      store.setFlightBriefSection({
        sessionId: "s1",
        section,
        text,
        updatedAt: T0,
        updatedBy: "flight-1",
      });
    }
    const entry: FlightLedgerEntry = {
      kind: "work",
      key: "w-ledger",
      title: "Wire the page",
      status: "active",
      next: "plan it",
      owner: null,
      waitsOn: null,
      due: null,
      refs: [],
      priority: null,
      createdAt: T0,
      updatedAt: T0,
      outcome: null,
      basis: "ticket",
    };
    store.putFlightLedgerEntry("s1", entry, 0);
    store.putFlightLedgerEntry("s1", { ...entry, key: "old", status: "done" }, 0);
    await watch.check();
    const line = startCalls[0]?.first ?? "";
    const state = JSON.parse(line.split("\n")[2] ?? "") as FlightWake;
    // the open entry is counted; mc ledger reads it
    expect(state.ledgerOpen).toBe(1);
    expect(line).not.toContain("w-ledger");
    expect(state.headline).toBe("H");
    expect(state.brief?.map((b) => b.section)).toEqual(FLIGHT_NOTE_SECTIONS);
    expect(line).not.toContain("Wiring the page.");
    facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    store.putFlightLedgerEntry("s1", { ...entry, next: "Review it", updatedAt: nowMs }, 0);
    bus.emit("flight");
    await watch.check();
    expect(sendCalls).toHaveLength(0);
    // A real question can wake FLIGHT at the same time; the ledger edit was not throttled.
    live("guido-1", "r-guido");
    ask();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });

  it("a brief edit alone does not wake FLIGHT", async () => {
    liveCrew();
    await watch.check();
    const sent = sendCalls.length;
    setNotes(T0);
    nowMs = T0 + MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(sent);
  });

  const sentWake = (): FlightWake =>
    JSON.parse(sendCalls.at(-1)?.text.split("\n").at(-1) ?? "") as FlightWake;

  describe("the wake status /api/flight serves", () => {
    const status = () => flightView(config, store, nowMs, () => true).wake;

    it("knows nothing before FLIGHT's first wake", () => {
      expect(status()).toEqual({ lastWakeAt: null, wokeOn: null, nextWakeAt: null });
    });

    it("records a start's time and what woke it", async () => {
      live("guido-1", "r-guido");
      ask();
      await watch.check();
      expect(startCalls).toHaveLength(1);
      expect(status()?.lastWakeAt).toBe(nowMs);
      expect(status()?.wokeOn).toContain("q (1)");
      // a question that waits schedules no re-wake: only a changed fact wakes FLIGHT
      expect(status()?.nextWakeAt).toBeNull();
    });

    it("keeps the last wake but drops a stale schedule across a restart", async () => {
      liveCrew();
      store.setFlightPlans(
        "s1",
        {
          upsert: [
            {
              id: "recheck",
              dueAt: nowMs + 10 * MIN,
              kind: "PR recheck",
              target: "mc#1",
              label: "Re-check",
              status: "pending",
            },
          ],
        },
        nowMs,
      );
      ask();
      await watch.check();
      expect(status()?.nextWakeAt).toBe(nowMs + 10 * MIN);
      const woke = status();
      facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      makeWatch();
      watch.start();
      await watch.check();
      expect(status()).toEqual({ ...woke, nextWakeAt: null });
    });

    it("records a wake sent to a live FLIGHT, and keeps it across a new watch", async () => {
      liveCrew();
      ask();
      await watch.check();
      expect(sendCalls).toHaveLength(1);
      const woke = status();
      expect(woke?.lastWakeAt).toBe(nowMs);
      expect(woke?.wokeOn).toContain("q (1)");
      nowMs += 5 * MIN;
      makeWatch();
      expect(status()).toEqual({ ...woke, nextWakeAt: woke?.nextWakeAt ?? null });
    });

    it("wakes for the question going stale, and not again an hour later", async () => {
      liveCrew();
      ask();
      await watch.check();
      // unanswered at 10 minutes, it wakes FLIGHT a second time at once (#2285), its stale
      // signal with it
      nowMs += 11 * MIN;
      await watch.check();
      expect(sendCalls).toHaveLength(2);
      expect(status()?.wokeOn).toEqual(["qAgain (1)", "signals (1)"]);
      nowMs += HOUR + MIN;
      await watch.check();
      expect(sendCalls).toHaveLength(2);
    });

    it("leaves a failed send unrecorded", async () => {
      liveCrew();
      ask();
      sendFails = true;
      await watch.check();
      expect(status()?.lastWakeAt).toBeNull();
    });

    it("schedules no backstop re-wake, pending work or not", async () => {
      liveCrew();
      ask();
      await watch.check();
      const woke = nowMs;
      nowMs += MIN;
      await watch.check();
      expect(status()?.nextWakeAt).toBeNull();
      store.answerQuestion(store.openQuestions()[0]?.id ?? 0, nowMs);
      idleCrew();
      await watch.check();
      expect(status()).toMatchObject({ lastWakeAt: woke, nextWakeAt: null });
    });

    it("schedules a planned entry that is not yet due, and nothing once FLIGHT is down", async () => {
      liveCrew();
      store.setFlightPlans(
        "s1",
        {
          upsert: [
            {
              id: "recheck",
              dueAt: nowMs + 10 * MIN,
              kind: "PR recheck",
              target: "mc#1",
              label: "Re-check",
              status: "pending",
            },
          ],
        },
        nowMs,
      );
      ask();
      await watch.check();
      expect(status()?.nextWakeAt).toBe(nowMs + 10 * MIN);
      expect(flightView(config, store, nowMs, () => false).wake?.nextWakeAt).toBeNull();
    });
  });

  it("omits the brief after start and resends it after FLIGHT edits it", async () => {
    setNotes(T0);
    await watch.check();
    facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
    live("guido-1", "r-guido");
    ask();
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    await watch.check();
    expect(sentWake().brief).toBeUndefined();
    expect(sentWake().briefVersion).toBe(1);
    store.setFlightBriefSection({
      sessionId: "s1",
      section: "lessons",
      text: "A new lesson.",
      updatedAt: nowMs,
      updatedBy: "flight-1",
    });
    nowMs += HOUR;
    ask(); // a new question changes a fact; an hour alone wakes no one
    await watch.check();
    expect(sentWake().brief?.find((b) => b.section === "lessons")?.text).toBe("A new lesson.");
    expect(sentWake().briefVersion).toBe(2);
    nowMs += HOUR;
    ask(); // a new question changes a fact; an hour alone wakes no one
    await watch.check();
    expect(sentWake().brief).toBeUndefined();
    expect(sentWake().briefVersion).toBe(2);
  });

  it("compares against the last delivered wake, never a failed send or a silent pass", async () => {
    liveCrew();
    setNotes(T0);
    store.upsertPullRequests("mc", [stored(7)], T0);
    ask();
    await watch.check();
    expect(sentWake().brief).toBeDefined();
    store.markPullRequestsStale("mc");
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs += HOUR;
    ask(); // a new question changes a fact; an hour alone wakes no one
    sendFails = true;
    await watch.check();
    const failed = sentWake();
    expect(failed.prs.entries).toMatchObject([{ pr: 7, stale: true }]);
    sendFails = false;
    await watch.check();
    expect(sentWake()).toEqual(failed);
    nowMs += HOUR;
    ask(); // a new question changes a fact; an hour alone wakes no one
    await watch.check();
    expect(sentWake().prs).toEqual({ entries: [], unchanged: 1, removed: [] });
    expect(sentWake().seats).toEqual({ entries: [], unchanged: 3, removed: [] });
    expect(sentWake().brief).toBeUndefined();
    expect(sentWake().facts.q).toHaveLength(3);
    expect(sentWake().questions).toHaveLength(3);
  });

  it("wakes FLIGHT with the PR, its failed review and the reason for a silent hold, until a newer run starts", async () => {
    liveCrew();
    store.upsertPullRequests("mc", [stored(7, { isDraft: false, updatedAt: nowMs })], nowMs);
    store.upsertRun(
      run("r-silent", "guido-1", {
        ticket: "mc#7",
        endedAt: nowMs,
        status: "failed",
        loop: {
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
      }),
    );
    const id = store.requestReview({
      authorRunId: "r-silent",
      repoId: "mc",
      seatId: "guido-1",
      prNumber: 7,
      sha: "sha7",
      epoch: 0,
      attempt: 1,
      round: 1,
      at: nowMs,
    });
    if (id === null) throw new Error("review not queued");
    store.setReviewState(id, ["queued"], "running", { runId: "r-retro", at: nowMs });
    store.recordFindings(id, "r-retro", {
      verdict: { spec: "pass", quality: "fail" },
      summary: "s",
      findings: [
        { severity: "Critical", file: "a.ts", line: 1, summary: "x", scenario: "y", fix: "z" },
      ],
      at: nowMs,
    });
    await watch.check();
    const aside = sentWake().aside;
    expect(JSON.stringify(aside)).toContain("mc#7");
    expect(JSON.stringify(aside)).toContain("stopped after 3 carry-on resumes without reporting");
    expect(JSON.stringify(aside)).toContain("1 blocking finding");
    expect(JSON.stringify(aside)).toContain('"number":7');
    // a newer run on the ticket owns the PR again: the hold no longer lists
    store.upsertRun(run("r-new", "guido-1", { ticket: "mc#7", startedAt: nowMs + 1 }));
    expect(flightState({ config, store, busy: [], now: nowMs + 2 }).aside).toEqual([]);
  });

  it("emits attention at the triage deadline between watch ticks", async () => {
    liveCrew();
    nowMs = T0 + MIN;
    raiseBlocked();
    await watch.check();
    emitted.length = 0;
    nowMs = T0 + 20 * MIN;
    await vi.advanceTimersByTimeAsync(19 * MIN);
    expect(emitted).toContain("attention");
    watch.stop();
    emitted.length = 0;
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(emitted).toEqual([]);
  });

  describe("announced missed items", () => {
    const missedAt = T0;
    const raiseAll = (count: number, from = 0) => {
      for (let i = from; i < from + count; i++)
        raiseBlocked(`blocked:r${i}:0`, { at: missedAt, text: `mc#${i} parked` });
    };

    it("forgets an item once it is no longer missed, and announces it again if it returns", async () => {
      liveCrew();
      nowMs = T0 + MIN;
      raiseBlocked("blocked:r1:0", { at: missedAt });
      nowMs = T0 + 40 * MIN;
      await watch.check();
      expect(emitted).toContain("attention");
      emitted.length = 0;
      await watch.check();
      expect(emitted).not.toContain("attention"); // already announced
      store.clearNote("blocked:r1:0", nowMs);
      await watch.check();
      raiseBlocked("blocked:r1:0", { at: missedAt });
      emitted.length = 0;
      await watch.check();
      expect(emitted).toContain("attention"); // the set let go of it, so it is announced again
    });

    it("remembers at most the announced cap: the oldest is announced again", async () => {
      watch.stop();
      makeWatch({ announcedMax: 5 });
      liveCrew();
      nowMs = T0 + MIN;
      raiseAll(8);
      nowMs = T0 + 40 * MIN;
      await watch.check();
      expect(emitted).toContain("attention");
      emitted.length = 0;
      await watch.check();
      expect(emitted).toContain("attention"); // the 3 dropped identities are announced again
    });

    it("has a real cap of 1000", () => {
      expect(ANNOUNCED_MAX).toBe(1000);
    });
  });

  it("compares the next wake with the full state read mid-turn, including flips back", async () => {
    liveCrew();
    setNotes(T0);
    ask();
    await watch.check();
    expect(sentWake().seats.entries.find((s) => s.id === "guido-1")?.state).toBe("idle");
    store.setSeatSession(row("guido-1", "r-guido", "running"));
    const read = flightState({ config, store, busy: [], now: nowMs });
    read.headline = "Working";
    for (const note of read.brief) note.text = "Mid-turn note";
    read.tickets = [
      {
        ref: "mc#999",
        title: "Seen mid-turn",
        column: "Ready",
        ready: true,
        priority: null,
        labels: [],
        blockedBy: [],
        laneLabel: null,
        assignees: [],
      },
    ];
    watch.seen("r-flight", read);
    store.setSeatSession(row("guido-1", "r-guido", "idle"));
    nowMs += HOUR;
    ask(); // a new question changes a fact; an hour alone wakes no one
    await watch.check();
    const next = sentWake();
    expect(next.seats.entries).toMatchObject([{ id: "guido-1", state: "idle" }]);
    expect(next.seats.unchanged).toBe(2);
    expect(next.headline).toBe("");
    expect(next.brief?.map((b) => b.section)).toEqual(FLIGHT_NOTE_SECTIONS);
    expect(next.briefVersion).toBe(3);
    expect(next.tickets.removed).toEqual(["mc#999"]);
    nowMs += HOUR;
    ask(); // a new question changes a fact; an hour alone wakes no one
    await watch.check();
    expect(sentWake().seats.entries).toEqual([]);
    expect(sentWake().brief).toBeUndefined();
  });

  it("ignores a late tool read from a previous run", async () => {
    liveCrew();
    ask();
    await watch.check();
    const stale = flightState({ config, store, busy: [], now: nowMs });
    for (const seat of stale.seats) seat.state = "running";
    watch.seen("old-flight", stale);
    nowMs += HOUR;
    ask(); // a new question changes a fact; an hour alone wakes no one
    await watch.check();
    expect(sentWake().seats.entries).toEqual([]);
  });

  it.each(["restart", "run", "rotation"])(
    "sends the full brief and lists after a %s",
    async (change) => {
      liveCrew();
      setNotes(T0);
      ask();
      await watch.check();
      nowMs += HOUR;
      if (change === "restart") {
        watch.stop();
        makeWatch();
      } else if (change === "run") {
        live("flight-1", "new-flight");
      } else {
        watch.rotate();
        await watch.check();
        const first = JSON.parse(startCalls.at(-1)?.first?.split("\n").at(-1) ?? "") as FlightWake;
        expect(first.brief).toBeDefined();
        expect(first.seats.unchanged).toBe(0);
        facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
        nowMs += HOUR;
        ask(); // a new question changes a fact; an hour alone wakes no one
        await watch.check();
        expect(sendCalls.at(-1)?.runId).toBe(store.seatSession("flight-1")?.runId);
        expect(sentWake().seats).toEqual({ entries: [], unchanged: 3, removed: [] });
        expect(sentWake().brief).toBeUndefined();
        expect(sentWake().briefVersion).toBe(1);
        return;
      }
      await watch.check();
      expect(sentWake().brief).toBeDefined();
      expect(sentWake().seats.unchanged).toBe(0);
      expect(sentWake().briefVersion).toBe(1);
    },
  );
});

describe("the FLIGHT watcher", () => {
  it("starts FLIGHT with the digest", async () => {
    await watch.check();
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.seatId).toBe("flight-1");
    const first = startCalls[0]?.first ?? "";
    expect(first.startsWith(`${FLIGHT_WAKE_HEAD} `)).toBe(true);
    const digest = JSON.parse(first.split("\n").at(-1) ?? "") as FlightWake;
    expect(digest.repo).toBe("mc");
    expect(digest.seats.entries.map((s) => ({ id: s.id, state: s.state, free: s.free }))).toEqual([
      { id: "guido-1", state: null, free: true },
      { id: "inco-1", state: null, free: true },
      { id: "retro-1", state: null, free: true },
    ]);
    expect(digest.seats.unchanged).toBe(0);
    expect(digest.seats.removed).toEqual([]);
    expect(digest.brief?.map((b) => b.section)).toEqual(FLIGHT_NOTE_SECTIONS);
    expect(digest.brief?.every((b) => b.text === "")).toBe(true);
    expect(digest.headline).toBe("");
    expect(digest.briefVersion).toBe(1);
    expect(digest.prFlow).toEqual({ unowned: 0, entries: [], unchanged: 0, removed: [] });
    for (const list of ["recent", "prs", "tickets", "mergeQueue"] as const) {
      expect(digest[list]).toEqual({ entries: [], unchanged: 0, removed: [] });
    }
    expect(digest.facts.q).toEqual([]);
  });

  it("does not start FLIGHT again when nothing it may act on changed since its last wake (#2557)", async () => {
    liveCrew();
    noFlight();
    await watch.check();
    expect(startCalls).toHaveLength(1);
    // its run ended with the board as it was: each pass would start a fresh, paid session
    for (let i = 0; i < 3; i++) {
      noFlight();
      nowMs += 5 * MIN;
      await watch.check();
    }
    expect(startCalls).toHaveLength(1);
    // a question is new to it: FLIGHT starts again
    ask();
    noFlight();
    nowMs += 5 * MIN;
    await watch.check();
    expect(startCalls).toHaveLength(2);
    // the same board a minute later does not start it a third time
    noFlight();
    nowMs += MIN;
    await watch.check();
    expect(startCalls).toHaveLength(2);
  });

  it("starts FLIGHT again for an operator message even when no fact changed (#2557)", async () => {
    liveCrew();
    noFlight();
    await watch.check();
    expect(startCalls).toHaveLength(1);
    store.addComms({
      at: nowMs,
      from: COMMS_CAPCOM,
      to: "flight-1",
      ticket: null,
      text: "status?",
    });
    noFlight();
    nowMs += 5 * MIN;
    await watch.check();
    expect(startCalls).toHaveLength(2);
  });

  it("starts FLIGHT again for a pending hub-start notice even when no fact changed (#2557)", async () => {
    liveCrew();
    let pending: string | null = null;
    makeWatch({
      startupNotice: () => pending,
      clearStartupNotice: () => {
        pending = null;
      },
    });
    noFlight();
    await watch.check();
    expect(startCalls).toHaveLength(1);
    noFlight();
    nowMs += 5 * MIN;
    await watch.check();
    expect(startCalls).toHaveLength(1);
    pending = "The hub restarted itself after its watchdog found: spawn EBADF.";
    noFlight();
    nowMs += 5 * MIN;
    await watch.check();
    expect(startCalls).toHaveLength(2);
    expect(startCalls[1]?.first).toContain("watchdog found: spawn EBADF");
    expect(pending).toBeNull();
  });

  it("a retiring watch seat is not FLIGHT; a retiring build seat is not free", () => {
    const cfg = structuredClone(config);
    const seats = cfg.crew?.sessions[0]?.seats ?? [];
    const byId = (id: string) => {
      const x = seats.find((y) => y.id === id);
      if (!x) throw new Error(id);
      return x;
    };
    byId("flight-1").retiring = true;
    expect(flightSeat(cfg)).toBeNull();
    delete byId("flight-1").retiring;
    byId("inco-1").retiring = true;
    const state = flightState({ config: cfg, store, busy: [], now: T0 });
    expect(state.seats.map((s) => s.id)).toEqual(["guido-1", "retro-1"]);
    // a second watch seat takes over while the first retires
    seats.push(seat("flight-2", "FLIGHT"));
    byId("flight-1").retiring = true;
    expect(flightSeat(cfg)?.seat.id).toBe("flight-2");
  });

  it("lists only the tickets of the hub's lane", () => {
    const cfg = structuredClone(config);
    if (cfg.crew === undefined) throw new Error("no crew");
    cfg.crew.lane = "work";
    const card = (n: number, labels: string[]): BoardItem => ({
      repoId: "mc",
      issueNumber: n,
      title: `Ticket ${n}`,
      status: "Ready",
      state: "planned",
      labels,
      priority: null,
      updatedAt: T0,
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
      createdAt: T0 - n,
      itemId: `I${n}`,
      projectId: "P1",
    });
    store.replaceBoard("mc", [card(1, ["lane:home"]), card(2, ["lane:work"])]);
    const refs = (c: CcConfig) =>
      flightState({ config: c, store, busy: [], now: T0 }).tickets.map((t) => t.ref);
    expect(refs(cfg)).toEqual(["mc#2"]);
    delete cfg.crew.lane;
    expect(refs(cfg).sort()).toEqual(["mc#1", "mc#2"]);
  });

  it("does not start FLIGHT while its seat has a pending change", async () => {
    let blocked = true;
    const w = createFlightWatch({
      config,
      store,
      bus,
      enabled: true,
      blocked: (id) => blocked && id === "flight-1",
      now: () => nowMs,
      supervisor: {
        status: () => ({ enabled: true, note: null }),
        on: () => () => {},
        busy: () => [],
        seatFacts: () => facts,
        startWatch: async (seatId, opts) => {
          startCalls.push({ seatId, first: opts?.first });
          return { runId: "x" };
        },
        send: async () => "sent",
        endRunByEngine: async () => {},
        resumeRun: async () => {},
      },
    });
    await w.check();
    expect(startCalls).toEqual([]);
    blocked = false;
    await w.check();
    expect(startCalls).toHaveLength(1);
    w.stop();
  });

  it("the operator's Stop holds", async () => {
    store.setSeatSession(row("flight-1", null, "stopped"));
    await watch.check();
    expect(startCalls).toEqual([]);
  });

  it("starts FLIGHT 3 times an hour, then raises a note once; a live FLIGHT clears it", async () => {
    startFails = "boom";
    for (let i = 0; i < 3; i++) await watch.check();
    expect(startCalls).toHaveLength(3);
    expect(notesOpen()).toEqual([]);
    await watch.check();
    await watch.check();
    expect(startCalls).toHaveLength(3);
    expect(notesOpen()).toMatchObject([
      {
        kind: "blocked",
        seatId: "flight-1",
        repoId: "mc",
        text: flightStartFailedText(
          "it would not start; the server log has the error",
          FLIGHT_GUARD_COOLDOWN_MS,
        ),
      },
    ]);
    // the hub does not wait for the operator: one more start once the cooldown has passed, under
    // the same note
    nowMs += FLIGHT_GUARD_COOLDOWN_MS - MIN;
    await watch.check();
    expect(startCalls).toHaveLength(3);
    nowMs += MIN;
    await watch.check();
    await watch.check();
    expect(startCalls).toHaveLength(4);
    expect(notesOpen()).toHaveLength(1);
    live("flight-1", "r-hand");
    facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    await watch.check();
    expect(notesOpen()).toEqual([]);
    // the clear emptied the start count: three more starts before the next note
    noFlight();
    for (let i = 0; i < 3; i++) await watch.check();
    expect(startCalls).toHaveLength(7);
    expect(notesOpen()).toEqual([]);
  });

  it("a start that threw is retried by the hub after the cap, and FLIGHT runs again with no operator call (#2215)", async () => {
    startFails = "boom";
    for (let i = 0; i < 4; i++) await watch.check();
    expect(startCalls).toHaveLength(3);
    expect(notesOpen()).toHaveLength(1);
    startFails = null; // the cause passes
    nowMs += FLIGHT_GUARD_COOLDOWN_MS;
    await watch.check();
    expect(startCalls).toHaveLength(4);
    live("flight-1", "r-hand");
    facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    await watch.check();
    expect(notesOpen()).toEqual([]);
    // the cleared note takes its retry with it
    expect(JSON.parse(store.getSetting(FLIGHT_GUARD_SETTING) ?? "{}")).toMatchObject({
      retryAt: null,
    });
  });

  it("a pending crew change holds the hub's retry, which runs once the change settles", async () => {
    let held = false;
    watch.stop();
    makeWatch({ blocked: () => held });
    startFails = "boom";
    for (let i = 0; i < 4; i++) await watch.check();
    expect(startCalls).toHaveLength(3);
    startFails = null;
    held = true;
    nowMs += FLIGHT_GUARD_COOLDOWN_MS;
    await watch.check();
    expect(startCalls).toHaveLength(3);
    expect(notesOpen()).toHaveLength(1);
    held = false;
    await watch.check();
    expect(startCalls).toHaveLength(4);
  });

  it("the operator's Stop holds against the retry", async () => {
    startFails = "boom";
    for (let i = 0; i < 4; i++) await watch.check();
    store.setSeatSession(row("flight-1", null, "stopped"));
    nowMs += 2 * FLIGHT_GUARD_COOLDOWN_MS;
    await watch.check();
    expect(startCalls).toHaveLength(3);
  });

  it("a FLIGHT that starts and dies 3 times is started again by the hub after 6 hours, and the note clears once it is live (#2215)", async () => {
    // every start works, and FLIGHT is gone again by the next check
    for (let i = 0; i < 4; i++) {
      ask(); // new work each time: an unchanged board would not start FLIGHT (#2557)
      await watch.check();
      noFlight();
    }
    expect(startCalls).toHaveLength(3);
    expect(notesOpen()).toMatchObject([
      {
        text: flightStartFailedText(
          "it stopped 3 times in an hour",
          FLIGHT_GUARD_AGAIN_COOLDOWN_MS,
        ),
      },
    ]);
    expect(notesOpen()[0]?.text).toContain("6 hours");
    nowMs += FLIGHT_GUARD_AGAIN_COOLDOWN_MS - MIN;
    await watch.check();
    expect(startCalls).toHaveLength(3);
    nowMs += MIN;
    await watch.check();
    expect(startCalls).toHaveLength(4);
    live("flight-1", "r-hand");
    facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    await watch.check();
    expect(notesOpen()).toEqual([]);
  });

  it("a hub retry whose session dies again waits another 6 hours (#2215)", async () => {
    for (let i = 0; i < 4; i++) {
      ask(); // new work each time: an unchanged board would not start FLIGHT (#2557)
      await watch.check();
      noFlight();
    }
    expect(startCalls).toHaveLength(3);
    nowMs += FLIGHT_GUARD_AGAIN_COOLDOWN_MS;
    await watch.check();
    expect(startCalls).toHaveLength(4);
    noFlight();
    nowMs += FLIGHT_GUARD_COOLDOWN_MS;
    await watch.check();
    expect(startCalls).toHaveLength(4);
    nowMs += FLIGHT_GUARD_AGAIN_COOLDOWN_MS - FLIGHT_GUARD_COOLDOWN_MS;
    await watch.check();
    expect(startCalls).toHaveLength(5);
    expect(notesOpen()).toHaveLength(1);
  });

  it("a thrown-start retry that makes a session which dies waits 6 hours next (#2215)", async () => {
    startFails = "boom";
    for (let i = 0; i < 4; i++) await watch.check();
    startFails = null;
    nowMs += FLIGHT_GUARD_COOLDOWN_MS;
    await watch.check();
    expect(startCalls).toHaveLength(4);
    noFlight();
    nowMs += FLIGHT_GUARD_COOLDOWN_MS;
    await watch.check();
    expect(startCalls).toHaveLength(4);
  });

  describe("a FLIGHT run with no live session (#798)", () => {
    const ghostRun = () => {
      live("flight-1", "r-ghost");
      alive = false;
      facts = null;
    };

    it("takes it back once, then ends it (engine, reason recorded) and starts FLIGHT", async () => {
      ghostRun();
      await watch.check();
      expect(resumeCalls).toEqual(["r-ghost"]);
      expect(endCalls).toEqual([]);
      expect(startCalls).toEqual([]);
      nowMs += FLIGHT_GHOST_MS - 1;
      await watch.check();
      expect(resumeCalls).toEqual(["r-ghost"]);
      expect(endCalls).toEqual([]);
      nowMs += 1;
      await watch.check();
      expect(endCalls).toEqual(["r-ghost"]);
      expect(startCalls).toHaveLength(1);
      expect(store.seatSession("flight-1")?.runId).toBe("r-flight-1");
      expect(store.agentEvents(0).map((e) => [e.agentId, e.from, e.to, e.text])).toEqual([
        [
          "flight-1",
          "idle",
          "idle",
          "Idle → Idle: its CLI session was gone (run #1 ended to start FLIGHT afresh)",
        ],
      ]);
      expect(notesOpen()).toEqual([]);
    });

    it("leaves a run its take-back brought back alone", async () => {
      ghostRun();
      onResume = () => {
        alive = true;
        facts = { inTurn: false, resumedAt: nowMs, rateLimitedUntil: null };
      };
      await watch.check();
      nowMs += FLIGHT_GHOST_MS;
      await watch.check();
      expect(resumeCalls).toEqual(["r-ghost"]);
      expect(endCalls).toEqual([]);
      expect(startCalls).toEqual([]);
      expect(store.seatSession("flight-1")?.runId).toBe("r-ghost");
    });

    it("waits while the hub cannot tell (a restart's take-back), and while the seat is held", async () => {
      live("flight-1", "r-ghost");
      alive = null;
      nowMs += 10 * FLIGHT_GHOST_MS;
      await watch.check();
      expect([resumeCalls, endCalls, startCalls]).toEqual([[], [], []]);
      watch.stop();
      let held = true;
      watch = createFlightWatch({
        config,
        store,
        bus,
        enabled: true,
        blocked: () => held,
        now: () => nowMs,
        supervisor: {
          status: () => ({ enabled: true, note: null }),
          on: () => () => {},
          busy: () => [],
          seatFacts: () => null,
          sessionAlive: () => false,
          startWatch: async () => ({ runId: "x" }),
          send: async () => "sent",
          endRunByEngine: async (runId) => void endCalls.push(runId),
          resumeRun: async (runId) => void resumeCalls.push(runId),
        },
      });
      for (let i = 0; i < 2; i++) {
        await watch.check();
        nowMs += FLIGHT_GHOST_MS;
      }
      expect([resumeCalls, endCalls]).toEqual([[], []]);
      held = false;
      await watch.check();
      expect(resumeCalls).toEqual(["r-ghost"]);
    });

    it("says the process is gone when FLIGHT will not start again, once", async () => {
      ghostRun();
      await watch.check();
      nowMs += FLIGHT_GHOST_MS;
      startFails = "could not start the CLI";
      for (let i = 0; i < 4; i++) await watch.check();
      expect(endCalls).toEqual(["r-ghost"]);
      expect(startCalls).toHaveLength(3);
      expect(notesOpen()).toMatchObject([
        {
          kind: "blocked",
          seatId: "flight-1",
          text: flightStartFailedText(
            "its process is gone and it would not restart; the server log has the error",
            FLIGHT_GUARD_COOLDOWN_MS,
          ),
        },
      ]);
      // said in that note: a later failure is just the failure
      live("flight-1", "r-hand");
      alive = true;
      facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      await watch.check();
      expect(notesOpen()).toEqual([]);
      noFlight();
      alive = null;
      for (let i = 0; i < 4; i++) await watch.check();
      expect(notesOpen()).toMatchObject([
        {
          text: flightStartFailedText(
            "it would not start; the server log has the error",
            FLIGHT_GUARD_COOLDOWN_MS,
          ),
        },
      ]);
    });

    it("leaves a parked FLIGHT, or one at its account's stop line, to that first", async () => {
      live("flight-1", "r-ghost");
      store.setSeatSession(row("flight-1", "r-ghost", "parked"));
      alive = false;
      await watch.check();
      nowMs += 10 * FLIGHT_GHOST_MS;
      await watch.check();
      expect([resumeCalls, endCalls, startCalls]).toEqual([[], [], []]);
      store.setSeatSession(row("flight-1", "r-ghost"));
      store.addUsage({
        accountId: "claude-main",
        window: "5h",
        at: nowMs - 1000,
        pct: 95,
        resetAt: nowMs + 60 * MIN,
        source: "test",
      });
      await watch.check();
      expect([resumeCalls, endCalls, startCalls]).toEqual([[], [], []]);
    });

    it("forgets a run it was waiting on when the watch stops", async () => {
      ghostRun();
      await watch.check();
      expect(resumeCalls).toEqual(["r-ghost"]);
      watch.stop();
      makeWatch();
      nowMs += FLIGHT_GHOST_MS;
      await watch.check();
      // a new wait, with a new take-back: nothing ended on the old one's clock
      expect(resumeCalls).toEqual(["r-ghost", "r-ghost"]);
      expect(endCalls).toEqual([]);
    });
  });

  it("does not start FLIGHT at the account's stop", async () => {
    for (const window of ["5h", "7d"] as const) {
      store.addUsage({
        accountId: "claude-main",
        window,
        at: T0 - 1000,
        pct: 95,
        resetAt: T0 + 60 * MIN,
        source: "test",
      });
    }
    await watch.check();
    expect(startCalls).toEqual([]);
  });

  it.each([
    ["5h", COMMS_CAPCOM, 0],
    ["7d", COMMS_CONTROLLER, 8 * 60 * MIN],
  ] as const)(
    "starts for an unread %s operator message at the account stop, including an outage-old message",
    async (window, from, age) => {
      store.addUsage({
        accountId: "claude-main",
        window,
        at: T0 - 1000,
        pct: 95,
        resetAt: T0 + 60 * MIN,
        source: "test",
      });
      const message = store.addComms({
        at: T0 - age,
        from,
        senderKind: from === COMMS_CAPCOM ? "operator" : "controller",
        to: "flight-1",
        ticket: null,
        text: "Have you seen my messages?",
      });
      await watch.check();
      expect(startCalls.map((c) => c.seatId)).toEqual(["flight-1"]);
      expect(startCalls[0]?.first).toContain("operator");
      expect(flightState({ config, store, busy: [], now: nowMs }).wake?.operator).toContain(
        message?.id.replace("comms:", ""),
      );
      expect(store.notes().filter((n) => n.key === FLIGHT_DOWN_NOTE_KEY)).toEqual([]);
    },
  );

  it("does not let a crew message bypass the account stop", async () => {
    store.addUsage({
      accountId: "claude-main",
      window: "7d",
      at: T0 - 1000,
      pct: 95,
      resetAt: T0 + 60 * MIN,
      source: "test",
    });
    store.addComms({ at: T0, from: "guido-1", to: "flight-1", ticket: null, text: "Please work." });
    await watch.check();
    expect(startCalls).toEqual([]);
  });

  it("keeps the operator's Stop when an unread message waits at the account stop", async () => {
    store.addUsage({
      accountId: "claude-main",
      window: "7d",
      at: T0 - 1000,
      pct: 95,
      resetAt: T0 + 60 * MIN,
      source: "test",
    });
    store.setSeatSession(row("flight-1", null, "stopped"));
    store.addComms({ at: T0, from: COMMS_CAPCOM, to: "flight-1", ticket: null, text: "Status?" });
    await watch.check();
    expect(startCalls).toEqual([]);
  });

  it("keeps one safe outage alert when an operator-message start fails", async () => {
    store.addUsage({
      accountId: "claude-main",
      window: "7d",
      at: T0 - 1000,
      pct: 95,
      resetAt: T0 + 60 * MIN,
      source: "test",
    });
    store.addComms({ at: T0, from: COMMS_CAPCOM, to: "flight-1", ticket: null, text: "Status?" });
    startFails = "private provider failure detail";
    await watch.check();
    expect(startCalls).toHaveLength(1);
    const down = store.notes().filter((n) => n.key === FLIGHT_DOWN_NOTE_KEY);
    expect(down).toHaveLength(1);
    expect(down[0]?.text).toContain("message is saved");
    expect(down[0]?.text).not.toContain(startFails);
  });

  it("keeps one outage alert when an operator request is held by a pending change", async () => {
    let held = true;
    makeWatch({ blocked: () => held });
    store.addUsage({
      accountId: "claude-main",
      window: "7d",
      at: T0 - 1000,
      pct: 95,
      resetAt: T0 + 60 * MIN,
      source: "test",
    });
    await watch.check();
    const beforeRequest = store.notes().filter((n) => n.key === FLIGHT_DOWN_NOTE_KEY);
    expect(beforeRequest).toHaveLength(1);
    expect(beforeRequest[0]?.text).toContain("usage stop line");
    nowMs += MIN;
    store.addComms({
      at: nowMs,
      from: COMMS_CAPCOM,
      to: "flight-1",
      ticket: null,
      text: "Status?",
    });
    await watch.check();
    expect(startCalls).toEqual([]);
    const down = store.notes().filter((n) => n.key === FLIGHT_DOWN_NOTE_KEY);
    expect(down).toHaveLength(1);
    expect(down[0]?.text).toContain("message is saved");
    nowMs += MIN;
    await watch.check();
    expect(store.notes().filter((n) => n.key === FLIGHT_DOWN_NOTE_KEY)).toEqual(down);
    held = false;
    await watch.check();
    expect(startCalls).toHaveLength(1);
    expect(store.notes().filter((n) => n.key === FLIGHT_DOWN_NOTE_KEY)).toEqual([]);
  });

  it("an operator POST starts FLIGHT within a minute at the usage stop", async () => {
    // Fastify's injection uses real immediates; only the watch's timers and clock are controlled.
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    vi.setSystemTime(T0);
    store.addUsage({
      accountId: "claude-main",
      window: "7d",
      at: T0 - 1000,
      pct: 95,
      resetAt: T0 + 60 * MIN,
      source: "test",
    });
    const app = buildApp({ config, store, bus, now: () => nowMs });
    try {
      watch.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(startCalls).toEqual([]);
      const response = await app.inject({
        method: "POST",
        url: "/api/comms",
        payload: { to: "flight-1", text: "Please answer my messages." },
      });
      expect(response.statusCode).toBe(200);
      nowMs += FLIGHT_DEBOUNCE_MS;
      await vi.advanceTimersByTimeAsync(FLIGHT_DEBOUNCE_MS);
      expect(startCalls.map((c) => c.seatId)).toEqual(["flight-1"]);
      expect(nowMs - T0).toBeLessThan(60_000);
      expect(startCalls[0]?.first).toContain("operator");
      expect(startCalls[0]?.first).not.toContain("is at its usage stop line");
    } finally {
      await app.close();
    }
  });

  it("keeps starting FLIGHT while its account's weekly pace passes 100%", async () => {
    for (const [at, pct] of [
      [T0 - 6 * 60 * MIN, 40],
      [T0 - 1000, 60],
    ] as const)
      store.addUsage({
        accountId: "claude-main",
        window: "7d",
        at,
        pct,
        resetAt: T0 + 24 * 60 * MIN,
        source: "test",
      });
    expect(weeklyProjection(store, "claude-main")?.projected).toBeGreaterThan(100);
    await watch.check();
    expect(startCalls.map((c) => c.seatId)).toEqual(["flight-1"]);
    expect(store.notes().filter((n) => n.key === FLIGHT_DOWN_NOTE_KEY)).toEqual([]);
  });

  describe("FLIGHT down without a failed start", () => {
    const down = () => store.notes().filter((n) => n.key === FLIGHT_DOWN_NOTE_KEY);

    it("says so while FLIGHT is parked, and clears once it is live again", async () => {
      store.upsertRun(run("r-parked", "flight-1"));
      store.setSeatSession(row("flight-1", "r-parked", "parked"));
      await watch.check();
      expect(down().map((n) => [n.kind, n.text])).toEqual([
        ["blocked", flightDownText("it is parked")],
      ]);
      await watch.check();
      expect(down()).toHaveLength(1);
      live("flight-1", "r-flight");
      facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
      await watch.check();
      expect(down()).toEqual([]);
    });

    it("says so while FLIGHT waits on its account at the stop line", async () => {
      store.addUsage({
        accountId: "claude-main",
        window: "5h",
        at: T0 - 1000,
        pct: 95,
        resetAt: T0 + 60 * MIN,
        source: "test",
      });
      await watch.check();
      expect(down().map((n) => n.text)).toEqual([
        flightDownText("account claude-main is at its usage stop line"),
      ]);
    });

    it("says nothing when the operator stopped FLIGHT", async () => {
      store.upsertRun(run("r-stopped", "flight-1", { endedAt: T0, status: "ok" }));
      store.setSeatSession(row("flight-1", "r-stopped", "stopped"));
      await watch.check();
      expect(down()).toEqual([]);
    });

    const atStop = (resetAt: number) =>
      store.addUsage({
        accountId: "claude-main",
        window: "5h",
        at: nowMs - 1000,
        pct: 95,
        resetAt,
        source: "test",
      });
    const failedStart = () => store.notes().filter((n) => n.key === FLIGHT_NOTE_KEY);

    it("hands over from the stop line to failed starts, never both open", async () => {
      atStop(T0 + 10 * MIN);
      await watch.check();
      expect(down()).toHaveLength(1);
      // past the reset FLIGHT is restarting, not down; then its starts fail
      nowMs = T0 + 11 * MIN;
      atStop(nowMs - 1);
      startFails = "boom";
      for (let i = 0; i < 4; i++) {
        await watch.check();
        expect(down().length + failedStart().length).toBeLessThanOrEqual(1);
      }
      expect(down()).toEqual([]);
      expect(failedStart()).toHaveLength(1);
    });

    it("hands over from a silent turn to failed starts when FLIGHT dies", async () => {
      live("flight-1", "r-flight");
      facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      nowMs = T0 + FLIGHT_DOWN_STALL_MS + MIN;
      await watch.check();
      expect(down()).toHaveLength(1);
      noFlight();
      startFails = "boom";
      for (let i = 0; i < 4; i++) {
        await watch.check();
        expect(down().length + failedStart().length).toBeLessThanOrEqual(1);
      }
      expect(failedStart()).toHaveLength(1);
    });

    it("leaves the note alone while FLIGHT's facts are unknown after a hub restart", async () => {
      live("flight-1", "r-flight");
      facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      nowMs = T0 + FLIGHT_DOWN_STALL_MS + MIN;
      await watch.check();
      expect(down()).toHaveLength(1);
      facts = null;
      await watch.check();
      expect(down()).toHaveLength(1);
    });

    it("gives FLIGHT the background-task allowance a loop gets", async () => {
      live("flight-1", "r-flight");
      store.setDigest("r-flight", {
        toolCalls: 1,
        turns: 1,
        lastEventAt: T0,
        model: "opus",
        contextTokens: 100,
        contextWindow: null,
        liveTool: null,
        tools: {},
        subagents: [],
        minuteTokens: [],
        turnUsage: [],
        background: [{ taskId: "b1", description: "full suite", type: "bash" }],
        compactions: 0,
      });
      facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      nowMs = T0 + FLIGHT_DOWN_STALL_MS + MIN;
      await watch.check();
      expect(down()).toEqual([]);
      nowMs = T0 + BACKGROUND_STALL_MS + MIN;
      await watch.check();
      expect(down()).toHaveLength(1);
    });

    it("clears the note when the watch is off", async () => {
      store.upsertRun(run("r-parked", "flight-1"));
      store.setSeatSession(row("flight-1", "r-parked", "parked"));
      await watch.check();
      expect(down()).toHaveLength(1);
      enabled = false;
      await watch.check();
      expect(down()).toEqual([]);
    });

    it("says so when FLIGHT has been silent in a turn for 30 minutes", async () => {
      live("flight-1", "r-flight");
      facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      nowMs = T0 + FLIGHT_DOWN_STALL_MS - MIN;
      await watch.check();
      expect(down()).toEqual([]);
      nowMs = T0 + FLIGHT_DOWN_STALL_MS + MIN;
      await watch.check();
      expect(down().map((n) => n.text)).toEqual([flightDownText("no output for 31 min in a turn")]);
      facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
      await watch.check();
      expect(down()).toEqual([]);
    });

    describe("a FLIGHT run silent in a turn for an hour", () => {
      let recreate = false;
      const startupDigest = {
        toolCalls: 0,
        turns: 0,
        lastEventAt: null,
        model: "opus",
        contextTokens: null,
        contextWindow: null,
        liveTool: null,
        tools: {},
        subagents: [],
        minuteTokens: [],
        turnUsage: [],
        background: [],
        compactions: 0,
      };
      const silentHour = async (startup?: (at: number) => RunDigest) => {
        const runId = store.seatSession("flight-1")?.runId ?? "r-flight";
        store.upsertRun(run(runId, "flight-1", { startedAt: nowMs }));
        // the startup input frame is on the digest; it is not output
        store.setDigest(runId, startup?.(nowMs) ?? { ...startupDigest, lastEventAt: nowMs });
        if (recreate) makeWatch();
        facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
        nowMs += FLIGHT_STALL_RESTART_MS - MIN;
        await watch.check();
        nowMs += 2 * MIN;
        await watch.check(); // ends the run
        await watch.check(); // starts the fresh one
      };

      it("is ended and replaced by the hub, with no operator action", async () => {
        live("flight-1", "r-flight");
        await silentHour();
        expect(endCalls).toEqual(["r-flight"]);
        expect(startCalls).toHaveLength(1);
        expect(notesOpen()).toEqual([]);
      });

      it("is not ended before the hour is up", async () => {
        live("flight-1", "r-flight");
        facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
        nowMs = T0 + FLIGHT_STALL_RESTART_MS - MIN;
        await watch.check();
        expect(endCalls).toEqual([]);
      });

      it("stops after two restarts with no output between, and raises one operator item", async () => {
        live("flight-1", "r-flight");
        for (let i = 0; i < FLIGHT_STALL_RESTARTS_MAX + 2; i++) await silentHour();
        expect(startCalls).toHaveLength(FLIGHT_STALL_RESTARTS_MAX);
        expect(notesOpen().map((n) => n.text)).toEqual([
          flightStallLoopText(FLIGHT_STALL_RESTARTS_MAX),
        ]);
      });

      it("is not reset by a Codex turn-start frame with no assistant item", async () => {
        live("flight-1", "r-flight");
        for (let i = 0; i < FLIGHT_STALL_RESTARTS_MAX + 2; i++) {
          await silentHour((at) => {
            const turnStart = JSON.stringify({
              method: "turn/started",
              timestamp: new Date(at).toISOString(),
              params: { threadId: "t", turn: { id: "x" } },
            });
            return foldTranscript(null, [turnStart], at, "codex").digest;
          });
        }
        expect(startCalls).toHaveLength(FLIGHT_STALL_RESTARTS_MAX);
        expect(notesOpen()).toHaveLength(1);
      });

      it("keeps the count across a hub restart", async () => {
        live("flight-1", "r-flight");
        recreate = true;
        for (let i = 0; i < FLIGHT_STALL_RESTARTS_MAX + 2; i++) await silentHour();
        recreate = false;
        expect(startCalls).toHaveLength(FLIGHT_STALL_RESTARTS_MAX);
        expect(notesOpen()).toHaveLength(1);
      });

      it("counts again once a run has written output", async () => {
        live("flight-1", "r-flight");
        for (let i = 0; i < FLIGHT_STALL_RESTARTS_MAX; i++) await silentHour();
        const runId = store.seatSession("flight-1")?.runId ?? "";
        store.setDigest(runId, {
          toolCalls: 1,
          turns: 1,
          lastEventAt: nowMs,
          lastOutputAt: nowMs,
          model: "opus",
          contextTokens: 100,
          contextWindow: null,
          liveTool: null,
          tools: {},
          subagents: [],
          minuteTokens: [],
          turnUsage: [],
          background: [],
          compactions: 0,
        });
        await watch.check();
        await silentHour();
        expect(startCalls).toHaveLength(FLIGHT_STALL_RESTARTS_MAX + 1);
        expect(notesOpen()).toEqual([]);
      });
    });

    it("uses the last turn line rather than a transcript touch while FLIGHT is in a turn", async () => {
      const transcriptPath = join(dir, "flight.jsonl");
      const first = JSON.stringify({
        type: "assistant",
        timestamp: new Date(T0).toISOString(),
        message: { content: [{ type: "text", text: "working" }] },
      });
      writeFileSync(transcriptPath, `${first}\n`);
      live("flight-1", "r-flight");
      store.upsertRun(run("r-flight", "flight-1", { transcriptPath }));
      store.setDigest("r-flight", foldTranscript(null, [first], T0).digest);
      facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };

      nowMs = T0 + FLIGHT_DOWN_STALL_MS + MIN;
      // HUD context reads refresh mtime without adding an agent turn.
      utimesSync(transcriptPath, nowMs / 1000, nowMs / 1000);
      await watch.check();
      expect(down().map((n) => n.text)).toEqual([flightDownText("no output for 31 min in a turn")]);

      const next = JSON.stringify({
        type: "assistant",
        timestamp: new Date(nowMs).toISOString(),
        message: { content: [{ type: "text", text: "back" }] },
      });
      writeFileSync(transcriptPath, `${first}\n${next}\n`);
      store.setDigest("r-flight", foldTranscript(null, [first, next], nowMs).digest);
      await watch.check();
      expect(down()).toEqual([]);
    });
  });

  it("does not wake while FLIGHT is rate-limited", async () => {
    liveCrew();
    ask();
    facts = { inTurn: false, resumedAt: null, rateLimitedUntil: nowMs + MIN };
    await watch.check();
    expect(sendCalls).toEqual([]);
    facts = { inTurn: false, resumedAt: null, rateLimitedUntil: nowMs - 1 };
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });

  it("FLIGHT's own event checks at once; other seats' events and boards are debounced", async () => {
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    statusCalls = 0;
    listener?.({ kind: "idle", seatId: "flight-1", runId: "r", resumed: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls).toBe(1);
    listener?.({ kind: "idle", seatId: "guido-1", runId: "r", resumed: false });
    bus.emit("boards");
    await vi.advanceTimersByTimeAsync(FLIGHT_DEBOUNCE_MS - 1);
    expect(statusCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusCalls).toBe(2);
    bus.emit("boards");
    await vi.advanceTimersByTimeAsync(FLIGHT_DEBOUNCE_MS);
    expect(statusCalls).toBe(3);
    listener?.({ kind: "idle", seatId: "guido-1", runId: "r", resumed: false });
    await vi.advanceTimersByTimeAsync(FLIGHT_DEBOUNCE_MS - 1);
    expect(statusCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusCalls).toBe(4);
  });

  it("wakes for due plans once, retains overdue labels and retries pending work hourly after restart", async () => {
    flightOnly();
    store.setFlightPlans(
      "s1",
      {
        upsert: [
          {
            id: "recheck",
            dueAt: T0 + MIN,
            kind: "PR recheck",
            target: "mc#2368",
            label: "Re-check PR #2368 after the nudge",
            status: "pending",
          },
        ],
      },
      T0,
    );
    await watch.check();
    expect(sendCalls).toHaveLength(0);
    expect(flightState({ config, store, busy: [], now: nowMs }).planned?.[0]).toMatchObject({
      id: "recheck",
      minutesFromNow: 1,
      overdue: false,
    });
    nowMs += MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain("Re-check PR #2368 after the nudge");
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    store.close();
    store = new Store(join(dir, "mc.sqlite"));
    store.setSetting(
      `${FLIGHT_RETROSPECTIVE_SETTING}:mc`,
      JSON.stringify({ day: "2026-10-22", told: true }),
    );
    watch.stop();
    makeWatch();
    nowMs += 61 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    const state = flightState({ config, store, busy: [], now: nowMs });
    expect(state.planned?.[0]).toMatchObject({
      status: "pending",
      overdue: true,
      label: "Re-check PR #2368 after the nudge",
      target: "mc#2368",
    });
    store.setFlightPlans(
      "s1",
      {
        upsert: [
          {
            id: "recheck",
            dueAt: T0 + MIN,
            kind: "PR recheck",
            target: "mc#2368",
            label: "Re-check PR #2368 after the nudge",
            status: "cancelled",
          },
        ],
      },
      nowMs,
    );
    nowMs += 61 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
  });

  it("wakes on a new question, once", async () => {
    liveCrew();
    ask();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.key).toBe("flight:wake:r-flight:1");
    expect(
      sendCalls[0]?.text.startsWith(
        `${FLIGHT_WAKE_HEAD} 1 question · 1 item to brief · woke on: q (1), items (1)\n`,
      ),
    ).toBe(true);
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });

  it("wakes FLIGHT again, that question first, when a seat's question waits 10 minutes unanswered (#2285)", async () => {
    liveCrew();
    ask();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs += 10 * MIN - 1;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs += 1;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    const head = sendCalls[1]?.text.split("\n") ?? [];
    expect(head[0]).toContain("woke on: qAgain (1)");
    expect(head[1]?.startsWith(questionAgainAsk([{ id: 1, seat: "guido-1", ageMin: 10 }]))).toBe(
      true,
    );
    // the second wake is the last for it: no wake every 10 minutes after
    await watch.check();
    nowMs += 30 * MIN;
    await watch.check();
    expect(sendCalls.filter((c) => c.text.includes("woke on: qAgain"))).toHaveLength(1);
  });

  it("sends no wake while the runaway breaker is tripped, and lists it in the wake facts", async () => {
    liveCrew();
    ask();
    store.setSetting(FLIGHT_RUNAWAY_SETTING, JSON.stringify({ at: nowMs, reason: "a loop" }));
    await watch.check();
    expect(sendCalls).toHaveLength(0);
    const state = flightState({ config, store, busy: [], now: nowMs });
    expect(JSON.parse(wakeFacts(state)).breaker).toEqual(["a loop"]);
    // lifted, the waiting question wakes it
    store.deleteSetting(FLIGHT_RUNAWAY_SETTING);
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });

  it("lifts the runaway breaker by itself once its wait passes, and the waiting question wakes FLIGHT", async () => {
    liveCrew();
    ask();
    store.setSetting(FLIGHT_RUNAWAY_SETTING, JSON.stringify({ at: nowMs, reason: "a loop" }));
    await watch.check();
    expect(sendCalls).toHaveLength(0);
    nowMs += FLIGHT_RUNAWAY_AUTO_LIFT_MS;
    await watch.check();
    expect(store.getSetting(FLIGHT_RUNAWAY_SETTING)).toBeNull();
    expect(sendCalls).toHaveLength(1);
  });

  it("wakes on a new Needs-you item, once", async () => {
    liveCrew();
    raiseBlocked();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text.startsWith(`${FLIGHT_WAKE_HEAD} 1 item to brief`)).toBe(true);
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });

  it("a second Needs-you item wakes again", async () => {
    liveCrew();
    raiseBlocked();
    await watch.check();
    nowMs = T0 + FLIGHT_BATCH_MS;
    raiseBlocked("blocked:r1:1", { at: nowMs });
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.text.split("\n")[0]).toContain("2 items to brief");
  });

  it("an unbriefed item wakes once, when it goes stale, and never on a timer", async () => {
    flightOnly();
    raiseBlocked();
    await watch.check();
    // it goes stale after 10 minutes; the wake for it waits out the 30-minute gap, then comes once
    nowMs = T0 + 11 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs = T0 + FLIGHT_BATCH_MS + MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    nowMs = T0 + 100 * MIN;
    await watch.check();
    nowMs = T0 + 102 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
  });

  it("a question that goes away and comes back wakes again", async () => {
    liveCrew();
    ask();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    // the seat's run ends: the question no longer counts, and the wake facts are empty
    store.upsertRun(run("r-guido", "guido-1", { endedAt: nowMs, status: "ok" }));
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    store.upsertRun(run("r-guido", "guido-1"));
    nowMs = T0 + FLIGHT_MIN_WAKE_GAP_MS;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
  });

  it("does not hold the wake for a crew PR nobody owns until the batch", async () => {
    flightOnly();
    raiseBlocked();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    // a crew run carried PR 7 and ended; ten minutes on its CI is green and nobody owns it
    store.upsertRun(
      run("r-guido", "guido-1", {
        ticket: "mc#7",
        branch: "feature/7-x",
        endedAt: T0,
        status: "ok",
        loop: { ...NEW_LOOP, phase: "parked", prNumber: 7 },
      }),
    );
    nowMs = T0 + 10 * MIN;
    store.upsertPullRequests("mc", [stored(7, { ci: "passing" })], nowMs);
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    expect(flightView(config, store, nowMs, () => true).wake?.wokeOn).toContain("unheld (1)");
    // the same result is not told again
    nowMs = T0 + 15 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
  });

  it("holds a second wake until the gap has passed, then sends it without another event", async () => {
    liveCrew();
    raiseBlocked();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs = T0 + MIN;
    raiseBlocked("blocked:r1:1", { at: nowMs });
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(FLIGHT_BATCH_MS - MIN - 1);
    expect(sendCalls).toHaveLength(1);
    nowMs = T0 + FLIGHT_BATCH_MS;
    await vi.advanceTimersByTimeAsync(1);
    expect(sendCalls).toHaveLength(2);
  });

  it("measures the gap from the end of FLIGHT's turn, not only from the wake", async () => {
    liveCrew();
    raiseBlocked();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendCalls).toHaveLength(1);
    // a turn longer than the gap: its own end must not wake it straight away
    nowMs = T0 + 3 * MIN;
    raiseBlocked("blocked:r1:1", { at: nowMs });
    listener?.({ kind: "idle", seatId: "flight-1", runId: "r-flight", resumed: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendCalls).toHaveLength(1);
    nowMs = T0 + 3 * MIN + FLIGHT_BATCH_MS;
    await vi.advanceTimersByTimeAsync(FLIGHT_BATCH_MS);
    expect(sendCalls).toHaveLength(2);
    watch.stop();
  });

  it("drops a held wake when the watcher stops", async () => {
    liveCrew();
    raiseBlocked();
    await watch.check();
    nowMs = T0 + MIN;
    raiseBlocked("blocked:r1:1", { at: nowMs });
    await watch.check();
    watch.stop();
    nowMs = T0 + FLIGHT_MIN_WAKE_GAP_MS;
    await vi.advanceTimersByTimeAsync(FLIGHT_MIN_WAKE_GAP_MS);
    expect(sendCalls).toHaveLength(1);
  });

  it("does not wake mid-turn", async () => {
    liveCrew();
    ask();
    facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    await watch.check();
    expect(sendCalls).toEqual([]);
    facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });

  it("does not re-wake while something waits, whatever the hour, even with a run live", async () => {
    liveCrew();
    ask();
    await watch.check();
    nowMs = T0 + 11 * MIN;
    await watch.check();
    // unanswered at 10 minutes: the one second wake (#2285), its stale signal with it
    expect(sendCalls).toHaveLength(2);
    nowMs = T0 + FLIGHT_BATCH_MS + MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    nowMs = T0 + 70 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    nowMs = T0 + 72 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);

    store.answerQuestions("guido-1", nowMs);
    nowMs = T0 + 200 * MIN;
    await watch.check();
    nowMs = T0 + 300 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
  });

  it("a rotation requested before a fresh start needs no second session", async () => {
    watch.rotate();
    await watch.check();
    expect(startCalls).toHaveLength(1);
    facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
    await watch.check();
    expect(endCalls).toEqual([]);
  });

  it("a requested rotation waits for the turn and does not consume a start", async () => {
    liveCrew();
    facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    watch.rotate();
    await watch.check();
    expect(endCalls).toEqual([]);
    facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
    await watch.check();
    expect(endCalls).toEqual(["r-flight"]);
    await watch.check();
    expect(startCalls).toHaveLength(1);
    startFails = "boom";
    noFlight();
    ask(); // new work: an unchanged board would not start FLIGHT (#2557)
    for (let i = 0; i < 3; i++) await watch.check();
    expect(startCalls).toHaveLength(4);
    expect(notesOpen()).toEqual([]);
    await watch.check();
    expect(notesOpen()).toHaveLength(1);
  });

  describe("a handover at FLIGHT_CONTEXT_ROTATE_TOKENS of context", () => {
    /** A digest whose last assistant turn reports this much context. */
    const context = (tokens: number, runId = "r-flight") => {
      const line = JSON.stringify({
        type: "assistant",
        timestamp: new Date(nowMs).toISOString(),
        message: {
          id: "m1",
          content: [{ type: "text", text: "working" }],
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: tokens - 11_000,
            cache_creation_input_tokens: 10_000,
            output_tokens: 50,
          },
        },
      });
      store.setDigest(runId, foldTranscript(null, [line], nowMs).digest);
    };
    const idle = () =>
      listener?.({ kind: "idle", seatId: "flight-1", runId: "r-flight", resumed: false });

    it("sends one handover wake just past the limit, then rotates once that turn ends", async () => {
      liveCrew();
      watch.start();
      // the session's first turn, well under the line; then it grows past it
      context(FLIGHT_CONTEXT_ROTATE_TOKENS - FLIGHT_CONTEXT_GROWTH_TOKENS);
      await watch.check();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 1000);
      await watch.check();
      expect(sendCalls.map((c) => c.text)).toEqual([FLIGHT_HANDOVER_ASK]);
      expect(endCalls).toEqual([]);

      // its turn is running, then it ends
      facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      await watch.check();
      facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
      nowMs += MIN;
      idle();
      await watch.check();
      expect(sendCalls.map((c) => c.text)).toEqual([FLIGHT_HANDOVER_ASK]);
      expect(endCalls).toEqual(["r-flight"]);
      await watch.check();
      expect(startCalls).toHaveLength(1);
    });

    it("an operator's /clear in cmux is no handover: the cleared context is not read as the new session's", async () => {
      liveCrew();
      watch.start();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS - FLIGHT_CONTEXT_GROWTH_TOKENS);
      await watch.check();
      // the run's transcript as the cmux driver writes it: the full session, the /clear, the new prompt
      const full = JSON.stringify({
        type: "assistant",
        message: {
          id: "m1",
          content: [{ type: "text", text: "working" }],
          usage: { input_tokens: FLIGHT_CONTEXT_ROTATE_TOKENS + 1000 },
        },
      });
      const clear = JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "s2",
        [CMUX_CLEAR_MARK]: true,
      });
      const user = JSON.stringify({ type: "user", message: { content: "hello" } });
      store.setDigest("r-flight", foldTranscript(null, [full, clear, user], nowMs).digest);
      for (let k = 0; k < 3; k++) {
        nowMs += MIN;
        idle();
        await watch.check();
      }
      expect(sendCalls.map((c) => c.text)).not.toContain(FLIGHT_HANDOVER_ASK);
      expect(endCalls).toEqual([]);
    });

    it("keeps first-turn context for at most 200 sessions: an older one starts over", async () => {
      liveCrew();
      watch.start();
      const COUNT = 205;
      for (let i = 0; i < COUNT; i++) {
        live("flight-1", `r-ctx-${i}`);
        context(FLIGHT_CONTEXT_ROTATE_TOKENS - FLIGHT_CONTEXT_GROWTH_TOKENS, `r-ctx-${i}`);
        await watch.check();
      }
      // the newest session's first turn is remembered: growing past the margin hands over
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 1000, `r-ctx-${COUNT - 1}`);
      await watch.check();
      expect(sendCalls.map((c) => c.text)).toEqual([FLIGHT_HANDOVER_ASK]);
      // the oldest session's was dropped, so this reading becomes its first turn: no handover
      sendCalls.length = 0;
      live("flight-1", "r-ctx-0");
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 1000, "r-ctx-0");
      await watch.check();
      expect(sendCalls).toEqual([]);
    });

    it("keeps the first-turn context across a hub restart, so the handover still comes (24 November)", async () => {
      liveCrew();
      watch.start();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS - FLIGHT_CONTEXT_GROWTH_TOKENS);
      await watch.check();

      // the hub restarts (FLIGHT's own Update): the new watcher has an empty map
      watch.stop();
      makeWatch();
      watch.start();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 1000);
      await watch.check();
      expect(sendCalls.map((c) => c.text)).toEqual([FLIGHT_HANDOVER_ASK]);
    });

    it("never takes another run's stored first turn as this run's (#7 November loop)", async () => {
      liveCrew();
      watch.start();
      store.setSetting(
        FLIGHT_FIRST_CONTEXT_SETTING,
        JSON.stringify({ runId: "r-old", tokens: 100_000 }),
      );
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 7000);
      await watch.check();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 8000);
      await watch.check();
      expect(sendCalls).toEqual([]);
      expect(endCalls).toEqual([]);
    });

    it("does nothing at the limit or under it", async () => {
      liveCrew();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS);
      await watch.check();
      await watch.check();
      expect(sendCalls).toEqual([]);
      expect(endCalls).toEqual([]);
    });

    it("never hands over a fresh session that starts above the line (#7 November loop)", async () => {
      liveCrew();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 7000);
      await watch.check();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 7000 + FLIGHT_CONTEXT_GROWTH_TOKENS - 1);
      await watch.check();
      expect(sendCalls).toEqual([]);
      expect(endCalls).toEqual([]);
      // grown by the full margin since its first turn: now it hands over
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 7000 + FLIGHT_CONTEXT_GROWTH_TOKENS);
      await watch.check();
      expect(sendCalls.map((c) => c.text)).toEqual([FLIGHT_HANDOVER_ASK]);
    });

    it("stops restarting FLIGHT after FLIGHT_ROTATIONS_MAX handovers in an hour, and says why", async () => {
      liveCrew();
      let runId = "r-flight";
      for (let i = 1; i <= FLIGHT_ROTATIONS_MAX + 1; i++) {
        facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
        context(FLIGHT_CONTEXT_ROTATE_TOKENS - FLIGHT_CONTEXT_GROWTH_TOKENS, runId);
        await watch.check();
        context(FLIGHT_CONTEXT_ROTATE_TOKENS + 1000, runId);
        store.claimLine(handoverKey(runId), {
          runId,
          seatId: "flight-1",
          origin: "engine",
          text: FLIGHT_HANDOVER_ASK,
          at: T0,
        });
        await watch.check(); // rotates
        await watch.check(); // starts the fresh session, unless the cap holds it
        nowMs += MIN;
        runId = `r-flight-${i}`;
      }
      expect(startCalls).toHaveLength(FLIGHT_ROTATIONS_MAX);
      expect(notesOpen().map((n) => n.text)).toEqual([
        expect.stringContaining(`FLIGHT handed over ${FLIGHT_ROTATIONS_MAX} times in an hour`),
      ]);
    });

    describe("the handover guard's cooldown", () => {
      // FLIGHT's live run, from its seat row: a start that threw makes no run
      const liveRun = (fallback: string) => store.seatSession("flight-1")?.runId ?? fallback;
      const tripGuard = async (): Promise<void> => {
        let runId = liveRun("r-flight");
        for (let i = 1; i <= FLIGHT_ROTATIONS_MAX + 1; i++) {
          facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
          context(FLIGHT_CONTEXT_ROTATE_TOKENS - FLIGHT_CONTEXT_GROWTH_TOKENS, runId);
          await watch.check();
          context(FLIGHT_CONTEXT_ROTATE_TOKENS + 1000, runId);
          store.claimLine(handoverKey(runId), {
            runId,
            seatId: "flight-1",
            origin: "engine",
            text: FLIGHT_HANDOVER_ASK,
            at: T0,
          });
          await watch.check(); // rotates
          await watch.check(); // starts the fresh session, unless the cap holds it
          nowMs += MIN;
          runId = liveRun(runId);
          if (notesOpen().length > 0) break;
        }
      };

      it("restarts FLIGHT on its own 30 minutes after the guard trips, and clears the note", async () => {
        liveCrew();
        await tripGuard();
        expect(notesOpen()).toHaveLength(1);
        const started = startCalls.length;
        nowMs += FLIGHT_GUARD_COOLDOWN_MS - 2 * MIN;
        await watch.check();
        expect(startCalls).toHaveLength(started);
        expect(notesOpen()).toHaveLength(1);
        nowMs += 3 * MIN;
        await watch.check();
        expect(startCalls).toHaveLength(started + 1);
        expect(notesOpen()).toEqual([]);
      });

      it("restarts FLIGHT when the cooldown ends, not at the next tick", async () => {
        liveCrew();
        await tripGuard();
        const started = startCalls.length;
        nowMs += FLIGHT_GUARD_COOLDOWN_MS;
        await vi.advanceTimersByTimeAsync(FLIGHT_GUARD_COOLDOWN_MS);
        expect(startCalls).toHaveLength(started + 1);
        expect(notesOpen()).toEqual([]);
      });

      it("a handover trip after a retried failed start waits the trip's own cooldown", async () => {
        liveCrew();
        noFlight();
        startFails = "boom";
        for (let i = 0; i < 4; i++) await watch.check();
        expect(startCalls).toHaveLength(3);
        startFails = null;
        nowMs += FLIGHT_GUARD_COOLDOWN_MS;
        await watch.check(); // the hub's retry starts FLIGHT
        expect(startCalls).toHaveLength(4);
        await tripGuard();
        expect(notesOpen().map((n) => n.text)).toEqual([
          expect.stringContaining(`FLIGHT handed over ${FLIGHT_ROTATIONS_MAX} times in an hour`),
        ]);
        expect(notesOpen()[0]?.text).not.toContain("twice in a row");
        const started = startCalls.length;
        // the trip's 30 minutes, not the 6 hours a failed start's retry would wait
        nowMs += FLIGHT_GUARD_COOLDOWN_MS + MIN;
        await watch.check();
        expect(startCalls).toHaveLength(started + 1);
        expect(notesOpen()).toEqual([]);
      });

      it("restarts FLIGHT when the cooldown ends after the hub restarted, not at a tick", async () => {
        liveCrew();
        await tripGuard();
        const started = startCalls.length;
        const { retryAt } = JSON.parse(store.getSetting(FLIGHT_GUARD_SETTING) ?? "{}") as {
          retryAt: number;
        };
        watch.stop();
        nowMs = retryAt - FLIGHT_GUARD_COOLDOWN_MS + 2 * MIN; // the hub restarts into the cooldown
        makeWatch();
        watch.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(startCalls).toHaveLength(started);
        // ticks fall every 5 minutes from the start; none restarts FLIGHT before retryAt
        await vi.advanceTimersByTimeAsync(FLIGHT_GUARD_COOLDOWN_MS - 3 * MIN);
        expect(startCalls).toHaveLength(started);
        // retryAt is 28 minutes after the start and the next tick is at 30: only the cooldown's timer fires
        nowMs = retryAt;
        await vi.advanceTimersByTimeAsync(MIN);
        expect(startCalls).toHaveLength(started + 1);
      });

      it("keeps the cooldown through a hub restart", async () => {
        liveCrew();
        await tripGuard();
        const started = startCalls.length;
        makeWatch(); // the hub restarted: a new watch with none of the old one's memory
        nowMs += FLIGHT_GUARD_COOLDOWN_MS + MIN;
        await watch.check();
        expect(startCalls).toHaveLength(started + 1);
        expect(notesOpen()).toEqual([]);
      });

      it("counts a trip after a hub restart as the second in a row", async () => {
        liveCrew();
        await tripGuard();
        nowMs += FLIGHT_GUARD_COOLDOWN_MS + MIN;
        await watch.check(); // the cooldown restart
        makeWatch(); // the hub restarted between that restart and the next trip
        await tripGuard();
        expect(notesOpen()[0]?.text).toContain("twice in a row");
        const started = startCalls.length;
        nowMs += 3 * FLIGHT_GUARD_COOLDOWN_MS;
        await watch.check();
        expect(startCalls).toHaveLength(started);
        nowMs += FLIGHT_GUARD_AGAIN_COOLDOWN_MS;
        await watch.check();
        expect(startCalls).toHaveLength(started + 1);
      });

      it("waits the longer cooldown, then restarts on its own, when it trips a second time in a row", async () => {
        liveCrew();
        await tripGuard();
        nowMs += FLIGHT_GUARD_COOLDOWN_MS + MIN;
        await watch.check(); // the cooldown restart
        await tripGuard();
        const started = startCalls.length;
        expect(notesOpen()).toHaveLength(1);
        expect(notesOpen()[0]?.text).toContain("twice in a row");
        expect(notesOpen()[0]?.text).toContain("6 hours");
        nowMs += 3 * FLIGHT_GUARD_COOLDOWN_MS;
        await watch.check();
        expect(startCalls).toHaveLength(started);
        expect(notesOpen()).toHaveLength(1);
        nowMs += FLIGHT_GUARD_AGAIN_COOLDOWN_MS;
        await watch.check();
        expect(startCalls).toHaveLength(started + 1);
        expect(notesOpen()).toEqual([]);
      });
    });

    it("rotates at once when the handover for this run was already sent", async () => {
      liveCrew();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS - FLIGHT_CONTEXT_GROWTH_TOKENS);
      await watch.check();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 1000);
      store.claimLine(handoverKey("r-flight"), {
        runId: "r-flight",
        seatId: "flight-1",
        origin: "engine",
        text: FLIGHT_HANDOVER_ASK,
        at: T0,
      });
      await watch.check();
      // the repeat is refused as a duplicate, and the run is rotated
      expect(sendCalls).toHaveLength(1);
      expect(endCalls).toEqual(["r-flight"]);
    });

    it("gives the next session's start brief the handover and where to read", async () => {
      liveCrew();
      store.putFlightMemory({
        repoId: "mc",
        topic: FLIGHT_HANDOVER_TOPIC,
        kind: "crew",
        body: "Mid-way through #77; promised the operator a PR by noon.",
        source: "flight handover",
        author: "flight",
        updatedAt: T0,
      });
      context(FLIGHT_CONTEXT_ROTATE_TOKENS - FLIGHT_CONTEXT_GROWTH_TOKENS);
      await watch.check();
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 1000);
      store.claimLine(handoverKey("r-flight"), {
        runId: "r-flight",
        seatId: "flight-1",
        origin: "engine",
        text: FLIGHT_HANDOVER_ASK,
        at: T0,
      });
      await watch.check();
      await watch.check();
      expect(startCalls).toHaveLength(1);
      const first = startCalls[0]?.first ?? "";
      expect(first).toContain("Mid-way through #77; promised the operator a PR by noon.");
      // the digest is the state: a fresh session is pointed at what the digest leaves out
      expect(first).toContain("mc ledger");
      expect(first).toContain("mc recall");
    });

    it("tells the FLIGHT page the context and when the session is renewed", () => {
      liveCrew();
      expect(flightView(config, store, nowMs, () => true).seat?.context).toEqual({
        tokens: null,
        rotateAt: FLIGHT_CONTEXT_ROTATE_TOKENS,
        text: null,
      });
      context(FLIGHT_CONTEXT_ROTATE_TOKENS + 1000);
      expect(flightView(config, store, nowMs, () => true).seat?.context).toEqual({
        tokens: FLIGHT_CONTEXT_ROTATE_TOKENS + 1000,
        rotateAt: FLIGHT_CONTEXT_ROTATE_TOKENS,
        text: `context ${FLIGHT_CONTEXT_ROTATE_TOKENS / 1000 + 1}K · fresh session at ${FLIGHT_CONTEXT_ROTATE_TOKENS / 1000}K`,
      });
    });
  });

  it("rotates after 40 wakes, and the next start is not counted", async () => {
    liveCrew();
    for (let i = 1; i <= FLIGHT_MAX_WAKES; i++) {
      store.claimLine(`flight:wake:r-flight:${i}`, {
        runId: "r-flight",
        seatId: "flight-1",
        origin: "engine",
        text: "w",
        at: T0,
      });
    }
    ask();
    await watch.check();
    expect(endCalls).toEqual(["r-flight"]);
    expect(sendCalls).toEqual([]);

    await watch.check();
    expect(startCalls).toHaveLength(1);

    startFails = "boom";
    noFlight();
    ask(); // new work: an unchanged board would not start FLIGHT (#2557)
    for (let i = 0; i < 3; i++) await watch.check();
    expect(startCalls).toHaveLength(4);
    expect(notesOpen()).toEqual([]);
    await watch.check();
    expect(startCalls).toHaveLength(4);
    expect(notesOpen()).toHaveLength(1);
  });

  it("rotates a run whose tool set is older than FLIGHT's, and records the set a fresh run starts with", async () => {
    liveCrew();
    ask();
    // no record (a run from before the set was kept): not rotated for it
    await watch.check();
    expect(endCalls).toEqual([]);
    const sent = sendCalls.length;
    // a record for this run from another tool set: rotated at its next idle pass
    store.setSetting(
      FLIGHT_RUN_TOOLS_SETTING,
      JSON.stringify({ runId: "r-flight", tools: "an-older-set" }),
    );
    await watch.check();
    expect(endCalls).toEqual(["r-flight"]);
    expect(sendCalls).toHaveLength(sent);
    // the fresh run is recorded with today's set, so it is not rotated again
    noFlight();
    await watch.check();
    expect(startCalls).toHaveLength(1);
    expect(JSON.parse(store.getSetting(FLIGHT_RUN_TOOLS_SETTING) ?? "{}")).toMatchObject({
      tools: flightToolsDigest(),
    });
  });

  it("debounces checks after attention", async () => {
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    statusCalls = 0;
    bus.emit("attention");
    await vi.advanceTimersByTimeAsync(2000);
    bus.emit("attention");
    await vi.advanceTimersByTimeAsync(2000);
    bus.emit("attention");
    await vi.advanceTimersByTimeAsync(FLIGHT_DEBOUNCE_MS - 4000 - 1);
    expect(statusCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusCalls).toBe(1);
  });

  it("does nothing when disabled", async () => {
    const off = createFlightWatch({
      config,
      store,
      bus,
      enabled: false,
      now: () => nowMs,
      supervisor: {
        status: () => {
          statusCalls++;
          return { enabled: true, note: null };
        },
        on: () => () => {},
        busy: () => [],
        seatFacts: () => facts,
        startWatch: async (seatId, opts) => {
          startCalls.push({ seatId, first: opts?.first });
          return { runId: "x" };
        },
        send: async () => "sent",
        endRunByEngine: async () => {},
        resumeRun: async () => {},
      },
    });
    await off.check();
    expect(statusCalls).toBe(0);
    expect(startCalls).toEqual([]);
    enabled = false;
    await watch.check();
    expect(startCalls).toEqual([]);
  });

  it("triages another session's question without gaining the power to answer it", async () => {
    const sessions = config.crew?.sessions ?? [];
    sessions.push({
      id: "s2",
      repoId: "mc",
      checkout: "/tmp/none/clone2",
      seats: [seat("guido-9", "GUIDO", { area: ["apps/**"] })],
    });
    try {
      expect(flightOwnSeatIds(config)).toEqual(new Set(["guido-1", "inco-1", "retro-1"]));
      liveCrew();
      facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      ask("guido-9", "r-guido-9");
      nowMs = T0 + 20 * MIN;
      expect(flightState({ config, store, busy: [], now: nowMs }).questions).toEqual([]);
      await watch.check();
      expect(emitted.filter((t) => t === "attention")).toEqual(["attention"]);
      store.addQuestion({ agentId: "guido-1", runId: "r-guido", text: "Which lane?", at: T0 });
      await watch.check();
      expect(emitted.filter((t) => t === "attention")).toEqual(["attention", "attention"]);
    } finally {
      sessions.pop();
    }
  });

  it("announces a 20-minute question once", async () => {
    liveCrew();
    facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    ask();
    raiseBlocked();
    nowMs = T0 + 19 * MIN;
    await watch.check();
    expect(emitted.filter((t) => t === "attention")).toEqual([]);
    nowMs = T0 + 20 * MIN;
    await watch.check();
    await watch.check();
    expect(emitted.filter((t) => t === "attention")).toEqual(["attention"]);
  });
});

describe("wakeSummary", () => {
  const s = (over: Partial<FlightSeatState>): FlightSeatState => ({
    id: "guido-1",
    runId: null,
    call: "GUIDO-1",
    role: "GUIDO",
    loop: "build",
    area: [],
    state: null,
    free: false,
    pause: null,
    stop: null,
    ticket: null,
    title: null,
    phase: null,
    parked: null,
    stalled: false,
    idleMin: null,
    openQuestion: false,
    atStop: false,
    ...over,
  });
  const park = { kind: "silent", reason: "x" };
  const q = {
    id: 1,
    seat: "guido-1",
    ticket: null,
    text: "t",
    ageMin: 0,
    triageRemainingMs: 20 * MIN,
  };
  const pr = {
    ref: "mc#1",
    pr: 1,
    seat: "guido-1",
    runId: "r-1",
    ready: false,
    state: "open" as const,
    headSha: null,
    readAt: "12:00",
    stale: false,
    review: null,
    failingChecks: [],
  };
  const state = (over: Partial<FlightState>): FlightState => ({
    signals: [],
    triage: [],
    time: "12:00",
    repo: "mc",
    lane: null,
    hubLogin: null,
    seats: [],
    aside: [],
    questions: [],
    tickets: [],
    prs: [],
    items: [],
    recent: [],
    breaker: { tripped: false, reason: null },
    brief: [],
    headlineAgeMin: null,
    headline: "",
    ledger: [],
    ledgerMore: 0,
    ...over,
  });

  it("counts the items to brief", () => {
    const item = {
      key: "a",
      kind: "blocked" as const,
      ticket: null,
      text: "t",
      ageMin: 0,
      triageRemainingMs: 20 * MIN,
    };
    expect(wakeSummary(state({ items: [item] }))).toBe("1 item to brief");
    expect(wakeSummary(state({ items: [item, { ...item, key: "b" }] }))).toBe("2 items to brief");
  });

  it("says nothing new, then each part with its singular", () => {
    expect(wakeSummary(state({}))).toBe("nothing new");
    expect(wakeSummary(state({ prs: [pr, { ...pr, pr: 2, state: "merged" }] }))).toBe(
      "1 PR in review",
    );
    expect(
      wakeSummary(
        state({
          questions: [q],
          seats: [s({ free: true }), s({ id: "r", parked: park })],
          prs: [pr],
        }),
      ),
    ).toBe("1 question · 1 free seat · 1 parked · 1 PR in review");
    expect(
      wakeSummary(
        state({
          questions: [q, { ...q, id: 2 }],
          seats: [
            s({ free: true }),
            s({ id: "b", free: true }),
            s({ id: "c", parked: park }),
            s({ id: "d", parked: park }),
          ],
          prs: [pr, { ...pr, pr: 2 }],
        }),
      ),
    ).toBe("2 questions · 2 free seats · 2 parked · 2 PRs in review");
  });

  it("does not count a free review seat", () => {
    expect(wakeSummary(state({ seats: [s({ loop: "review", free: true })] }))).toBe("nothing new");
  });

  describe("pending", () => {
    const ticket = {
      ref: "mc#1",
      title: "t",
      column: "Ready" as const,
      priority: null,
      labels: [],
      ready: true,
      blockedBy: [],
      laneLabel: null,
      assignees: [],
    };
    it("an awaiting-flight head is a wake fact and remains pending", () => {
      const before = state({ prs: [pr] });
      const held = state({ prs: [{ ...pr, awaitingFlight: "head" }] });
      expect(wakeFacts(held)).not.toBe(wakeFacts(before));
      expect(pending(held)).toBe(true);
      expect(pending(before)).toBe(false);
    });

    it("is true for a question or a ruling park FLIGHT settles, and false for a free seat with a ticket", () => {
      expect(pending(state({ questions: [q] }))).toBe(true);
      expect(pending(state({ seats: [s({ free: true })], tickets: [ticket] }))).toBe(false);
      expect(pending(state({ seats: [s({ parked: { kind: "ruling", reason: "x" } })] }))).toBe(
        true,
      );
    });

    it("a stuck park is the engine's: it is not pending and leaves the wake facts unchanged", () => {
      const stuck = state({ seats: [s({ parked: { kind: STUCK_PARK, reason: "x" } })] });
      expect(pending(stuck)).toBe(false);
      expect(wakeFacts(stuck)).toBe(wakeFacts(state({ seats: [s({})] })));
    });

    it("is true for a stopped build seat even with no ticket, and the summary counts it", () => {
      const stopped = state({ seats: [s({ state: "stopped", free: true })] });
      expect(pending(stopped)).toBe(true);
      expect(wakeSummary(stopped)).toBe("1 free seat · 1 stopped");
      // a merged PR is the hub's: it is no wake fact
      expect(wakeFacts(state({ prs: [{ ...pr, state: "merged" }] }))).toBe(
        wakeFacts(state({ prs: [pr] })),
      );
      expect(wakeFacts(state({ prs: [{ ...pr, awaitingFlight: "sha" }] }))).not.toBe(
        wakeFacts(state({ prs: [pr] })),
      );
      expect(wakeFacts(stopped)).not.toBe(wakeFacts(state({ seats: [s({ state: "running" })] })));
    });

    it("names the fault in the wake line only for an idle seat whose own review has waited", () => {
      const fault = "Queued reviews with idle review seats are a fault";
      const seats = (waited: number) => [
        { seat: "retro-1", queued: 3, running: 1, waitMin: 30, idle: false },
        { seat: "retro-2", queued: waited > 0 ? 1 : 0, running: 0, waitMin: waited, idle: true },
      ];
      const line = (waited: number) =>
        wakeLine(
          state({ reviewQueue: { queued: 4, running: 1, waitMin: 30, seats: seats(waited) } }),
        );
      expect(line(0)).not.toContain(fault);
      expect(line(5)).not.toContain(fault);
      expect(line(10)).toContain(fault);
    });

    it("is false for a park that is the operator's, a free seat with no ticket, or nothing", () => {
      expect(pending(state({ seats: [s({ parked: { kind: "operator", reason: "x" } })] }))).toBe(
        false,
      );
      expect(pending(state({ seats: [s({ free: true })] }))).toBe(false);
      expect(pending(state({}))).toBe(false);
    });

    it("is true for a ruling park, which FLIGHT settles, and false for a budget park", () => {
      expect(pending(state({ seats: [s({ parked: { kind: "ruling", reason: "r" } })] }))).toBe(
        true,
      );
      expect(pending(state({ seats: [s({ parked: { kind: "budget", reason: "r" } })] }))).toBe(
        false,
      );
    });

    it("counts a parked set-aside run, in pending and in wakeFacts", () => {
      const aside = {
        runId: "r1",
        seat: "guido-1",
        ticket: "#1",
        phase: "parked" as const,
        parked: { kind: "ruling", reason: "r" },
      };
      expect(pending(state({ aside: [aside] }))).toBe(true);
      const unparked = state({ aside: [{ ...aside, parked: null }] });
      expect(pending(unparked)).toBe(false);
      expect(wakeFacts(state({ aside: [aside] }))).not.toBe(wakeFacts(unparked));
    });
  });
});

describe("the stored wake record", () => {
  const put = (record: object) => store.setSetting(FLIGHT_WAKE_SETTING, JSON.stringify(record));
  it("keeps a whole record, and one from before next was kept", () => {
    put({ repo: "mc", at: T0, wokeOn: ["q (1)"], next: T0 + MIN });
    expect(lastRecordedWake(store, "mc")).toBe(T0);
    put({ repo: "mc", at: T0, wokeOn: ["q (1)"], next: null });
    expect(lastRecordedWake(store, "mc")).toBe(T0);
    put({ repo: "mc", at: T0, wokeOn: ["q (1)"] });
    expect(lastRecordedWake(store, "mc")).toBe(T0);
  });
  it("discards a record with a wokeOn entry that is not text, or a next that is not a time", () => {
    for (const bad of [
      { repo: "mc", at: T0, wokeOn: ["q (1)", 7], next: null },
      { repo: "mc", at: T0, wokeOn: ["q (1)"], next: "soon" },
    ]) {
      put(bad);
      expect(lastRecordedWake(store, "mc")).toBe(0);
    }
    // JSON keeps no Infinity, but a hand-edited 1e999 reads as one
    store.setSetting(
      FLIGHT_WAKE_SETTING,
      `{"repo":"mc","at":${T0},"wokeOn":["q (1)"],"next":1e999}`,
    );
    expect(lastRecordedWake(store, "mc")).toBe(0);
  });
});

describe("ownReply", () => {
  it("leaves FLIGHT's own direct-line reply out of its digest and keeps another seat's", () => {
    expect(ownReply({ kind: "message", agentId: "flight-1" }, "flight-1")).toBe(true);
    expect(ownReply({ kind: "message", agentId: "guido-1" }, "flight-1")).toBe(false);
    expect(ownReply({ kind: "tag", agentId: "flight-1" }, "flight-1")).toBe(true);
    expect(ownReply({ kind: "question", agentId: "flight-1" }, "flight-1")).toBe(false);
    expect(ownReply({ kind: "message", agentId: "flight-1" }, null)).toBe(false);
  });
});

const triageCard = (over: Partial<BoardItem> = {}): BoardItem => ({
  repoId: "mc",
  issueNumber: 176,
  title: "Ops signals",
  status: "Backlog",
  state: "planned",
  labels: [],
  priority: null,
  prioritySource: null,
  updatedAt: T0,
  createdAt: T0,
  url: "u",
  stage: null,
  owner: null,
  parent: null,
  subIssues: null,
  blockedBy: [],
  milestone: null,
  size: null,
  closed: false,
  itemId: "I176",
  projectId: "P1",
  ...over,
});
const signalState = () => flightState({ config, store, busy: [], now: nowMs });
const observeCheck = (
  sha: string,
  state: "failing" | "passing" | "pending",
  attempt = 1,
  runId = 1,
) => {
  observeFlightChecks(
    store,
    "mc",
    [
      stored(7, {
        headSha: sha,
        checks: [
          {
            name: "unit (linux)",
            workflow: "keeper",
            kind: "check",
            state,
            conclusion: state,
            attempt,
            url: `https://github.com/o/mc/actions/runs/${runId}/job/7`,
          },
        ],
      }),
    ],
    nowMs,
  );
};
const flake = (sha: string) => {
  observeCheck(sha, "failing");
  observeCheck(sha, "pending", 2);
  observeCheck(sha, "passing", 2);
};

describe("ops signals", () => {
  beforeEach(() => {
    signalState();
  });
  const setup = {
    flaky_test() {
      flake("head-a");
      flake("head-b");
    },
    repeat_park() {
      store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
      store.upsertRun(run("r-build", "guido-1", { ticket: "mc#176" }));
      store.addLoopEvent("park-1", "r-build", "parked: push stuck", T0 - MIN);
      store.addLoopEvent("park-2", "r-build", "parked: push stuck", T0);
    },
    main_red() {
      store.setSetting(
        `${FLIGHT_MAIN_SETTING}:mc`,
        JSON.stringify({ sha: "main-sha", ci: "failing", at: T0 }),
      );
    },
    idle_seat() {
      store.setSeatSession({ ...row("guido-1", null), updatedAt: T0 - FLIGHT_IDLE_MS });
      store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
      store.replaceQueue("guido-1", [{ repoId: "mc", issue: 176 }]);
    },
    old_park() {
      store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
      store.upsertRun(run("r-park", "guido-1", { ticket: "mc#176" }));
      store.setRunLoop("r-park", {
        ...NEW_LOOP,
        phase: "parked",
        hold: { kind: "push", reason: "push stuck", ended: false, worktree: null, wake: false },
      });
      store.setSeatSession(row("guido-1", "r-park", "parked"));
      store.addLoopEvent("park-old", "r-park", "parked: push stuck", T0 - 16 * MIN);
    },

    merge_stalled() {
      store.upsertRun(run("r-ready", "guido-1", { ticket: "mc#176" }));
      store.setRunLoop("r-ready", { ...NEW_LOOP, prNumber: 7 });
      store.setSeatSession(row("guido-1", "r-ready"));
      store.upsertPullRequests("mc", [stored(7, { ticket: "mc#176", isDraft: false })], T0);
      store.raiseNote({
        key: "ready:r-ready",
        kind: "ready",
        runId: "r-ready",
        seatId: "guido-1",
        repoId: "mc",
        text: "mc#176 is ready to merge",
        at: T0 - 11 * MIN,
      });
    },
    item_stale() {
      store.raiseNote({
        key: "blocked:r1:0",
        kind: "blocked",
        runId: null,
        seatId: "guido-1",
        repoId: "mc",
        text: "mc#7 parked",
        at: T0 - 11 * MIN,
      });
    },
    run_no_pr() {
      store.upsertRun(
        run("r-nopr", "guido-1", {
          ticket: "mc#176",
          endedAt: T0 - MIN,
          endedBy: "exit",
          status: "failed",
        }),
      );
    },
    controller_unanswered() {
      store.addFlightDecision({
        at: T0 - 16 * MIN,
        kind: "note",
        seatId: null,
        targetRunId: null,
        ref: null,
        questionId: null,
        about: `${FOR_THE_CONTROLLER} approve the budget change`,
        decision: "asked",
        basis: "b",
      });
    },
    seat_call() {
      recordSeatCall(store, "mc", {
        seat: "guido-1",
        reason: "blocked on a change outside my area",
        ref: "mc#7",
        at: T0,
      });
    },
    github_budget() {
      store.setSetting(
        GITHUB_RATE_SETTING,
        JSON.stringify({
          queries: {
            PullRequests: { cost: 1, limit: 5000, remaining: 1249, resetAt: T0 + 60 * MIN, at: T0 },
          },
          pollCost: 1,
        }),
      );
    },
    hub_error() {
      flightLoopHeartbeat(store, "engine", T0 - 3 * MIN, MIN);
      flightLoopHeartbeat(store, "sessions", T0, MIN);
    },
  };

  it.each(Object.keys(setup) as (keyof typeof setup)[])(
    "delivers %s once per key, including across a hub restart",
    async (kind) => {
      live("flight-1", "r-flight");
      facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
      setup[kind]();
      expect(signalState().signals.map((s) => s.kind)).toContain(kind);
      await watch.check();
      const digest = JSON.parse(sendCalls[0]?.text.split("\n").at(-1) ?? "{}");
      expect(digest.signals.entries).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind, evidence: expect.any(String) })]),
      );
      expect(sendCalls[0]?.text.split("\n")[0]).toContain("woke on: signals");
      expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
      nowMs += FLIGHT_MIN_WAKE_GAP_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(1);
      watch.stop();
      store.close();
      store = new Store(join(dir, "mc.sqlite"));
      store.setSetting(
        `${FLIGHT_RETROSPECTIVE_SETTING}:mc`,
        JSON.stringify({ day: "2026-10-22", told: true }),
      );
      makeWatch();
      expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
      await watch.check();
      expect(
        sendCalls
          .flatMap((c) => JSON.parse(c.text.split("\n").at(-1) ?? "{}").signals.entries)
          .filter((s: { told?: boolean }) => !s.told),
      ).toHaveLength(1);
    },
  );

  it("needs two fail-then-pass cases within seven days, never just two failures or a new head", () => {
    observeCheck("head-a", "failing");
    observeCheck("head-a", "failing");
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    observeCheck("head-b", "passing", 2);
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    flake("head-c");
    observeCheck("head-c", "passing", 2);
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    flake("head-d");
    expect(signalState().signals).toEqual([
      expect.objectContaining({ kind: "flaky_test", key: "mc:keeper/unit (linux)" }),
    ]);
  });

  it("delivers red main already present on the first run", async () => {
    liveCrew();
    store.setSetting(`${FLIGHT_SIGNALS_SETTING}:mc`, "");
    observeFlightMain(store, "mc", { sha: "first-red", ci: "failing", at: nowMs });
    await watch.check();
    const digest = JSON.parse(sendCalls[0]?.text.split("\n").at(-1) ?? "{}");
    expect(digest.signals.entries).toContainEqual(
      expect.objectContaining({
        kind: "main_red",
        key: "first-red",
        told: false,
      }),
    );
    expect(signalState().signals[0]?.told).toBe(true);
  });

  it.each(["main_red", "github_budget", "idle_seat", "hub_error"] as const)(
    "leaves live %s untold during first-run seeding",
    (kind) => {
      store.setSetting(`${FLIGHT_SIGNALS_SETTING}:mc`, "");
      setup[kind]();
      expect(signalState().signals).toContainEqual(expect.objectContaining({ kind, told: false }));
    },
  );

  it("seeds historical flakes and missing reports but leaves watch errors untold", () => {
    setup.flaky_test();
    store.upsertRun(
      run("old-report", "guido-1", {
        ticket: "mc#176",
        loop: { ...NEW_LOOP },
        endedAt: T0,
        endedBy: "engine",
        status: "failed",
      }),
    );
    store.setSeatSession({ ...row("flight-1", null, "error"), reason: "resume failed" });
    const saved = JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}");
    store.setSetting(
      `${FLIGHT_SIGNALS_SETTING}:mc`,
      JSON.stringify({ ...saved, initialized: false }),
    );
    expect(signalState().signals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "flaky_test", told: true }),
        expect.objectContaining({ key: "report:old-report", told: true }),
        expect.objectContaining({ key: `watch:flight-1:${T0}`, told: false }),
      ]),
    );
  });

  it.each(["checks", "notes"])(
    "tracks flaky jobs separately within one workflow using %s",
    (source) => {
      for (const n of [1, 2]) {
        const sha = `head-${n}`;
        const observe = (passing: boolean) =>
          observeFlightChecks(
            store,
            "mc",
            [
              stored(7, {
                headSha: sha,
                checks: ["unit", "integration", "healthy"].map((name, job) => ({
                  name,
                  workflow: "CI",
                  kind: "check",
                  state: passing || name === "healthy" ? "passing" : "failing",
                  conclusion: passing || name === "healthy" ? "success" : "failure",
                  attempt: passing ? 2 : 1,
                  url: `https://github.com/o/mc/actions/runs/${n}/job/${job}`,
                })),
              }),
            ],
            nowMs,
          );
        observe(false);
        if (source === "checks") observe(true);
        const runId = `flake-${n}`;
        store.upsertRun(
          run(runId, "guido-1", {
            loop: {
              ...NEW_LOOP,
              rerun: { sha, at: T0, runs: [{ id: n, name: "CI" }], flaked: true },
            },
          }),
        );
        store.raiseNote({
          key: `flake:${runId}:${sha}`,
          kind: "flag",
          repoId: "mc",
          seatId: "guido-1",
          runId,
          text: `CI failed on ${sha} then passed`,
          at: nowMs,
        });
        if (n === 1) expect(signalState().signals).toEqual([]);
      }
      expect(
        signalState()
          .signals.map((s) => s.key)
          .sort(),
      ).toEqual(["mc:CI/integration", "mc:CI/unit"]);
      const saved = JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}");
      expect(Object.values(saved.flakes)).toHaveLength(4);
    },
  );

  it("counts two distinct re-run attempts on the same head", () => {
    flake("head-a");
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    observeCheck("head-a", "failing", 3);
    observeCheck("head-a", "passing", 4);
    expect(signalState().signals[0]?.kind).toBe("flaky_test");
  });

  it("reads flake records and does not count a check observation of the same flake twice", () => {
    const note = (sha: string, n: number) => {
      const id = `flake-run-${n}`;
      store.upsertRun(
        run(id, "guido-1", {
          loop: {
            ...NEW_LOOP,
            rerun: { sha, at: T0, runs: [{ id: n, name: "keeper" }], flaked: true },
          },
        }),
      );
      store.raiseNote({
        key: `flake:${id}:${sha}`,
        kind: "flag",
        repoId: "mc",
        seatId: "guido-1",
        runId: id,
        text: `keeper failed on ${sha} then passed`,
        at: T0,
      });
    };
    flake("head-a");
    note("head-a", 1);
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    observeCheck("head-b", "failing", 1, 2);
    note("head-b", 2);
    expect(signalState().signals[0]).toMatchObject({
      kind: "flaky_test",
      evidence: expect.stringContaining("head-b"),
    });
  });

  it("prunes fired keys and old flake cases after seven days", () => {
    flake("old-head");
    setup.main_red();
    const state = signalState();
    markFlightSignalsShown(store, state, nowMs);
    nowMs += FLIGHT_SIGNAL_KEEP_MS + 1;
    flake("new-head");
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    const saved = JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}");
    expect(Object.values(saved.signals)).toHaveLength(1); // Main is still red and remains told.
    expect(Object.values(saved.flakes)).toHaveLength(1);
  });

  it("does not spend a signal on a failed delivery", async () => {
    liveCrew();
    setup.main_red();
    sendFails = true;
    await watch.check();
    expect(signalState().signals).toHaveLength(1);
    sendFails = false;
    await watch.check();
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    expect(sendCalls).toHaveLength(2);
  });

  it("retains a fired key for seven days from delivery, not from the fault's onset", () => {
    store.setSetting(
      `${FLIGHT_MAIN_SETTING}:mc`,
      JSON.stringify({ sha: "old-fault", ci: "failing", at: T0 - 6 * 24 * 60 * MIN }),
    );
    markFlightSignalsShown(store, signalState(), nowMs);
    nowMs += 2 * 24 * 60 * MIN;
    store.setSetting(
      `${FLIGHT_MAIN_SETTING}:mc`,
      JSON.stringify({ sha: "old-fault", ci: "failing", at: nowMs }),
    );
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
  });

  it("keeps the first red SHA until green resets the episode, including null rollups", () => {
    observeFlightMain(store, "mc", { sha: "first-red", ci: "failing", at: nowMs });
    expect(signalState().signals[0]).toMatchObject({ key: "first-red", told: false });
    markFlightSignalsShown(store, signalState(), nowMs);
    observeFlightMain(store, "mc", { sha: "second-red", ci: "failing", at: ++nowMs });
    expect(signalState().signals).toEqual([
      expect.objectContaining({
        key: "first-red",
        told: true,
        evidence: expect.stringContaining("second-red"),
      }),
    ]);
    expect(JSON.parse(wakeFacts(signalState())).signals).toEqual([]);
    observeFlightMain(store, "mc", { sha: "pending", ci: null, at: ++nowMs });
    observeFlightMain(store, "mc", { sha: "third-red", ci: "failing", at: ++nowMs });
    expect(signalState().signals[0]).toMatchObject({ key: "first-red", told: true });
    observeFlightMain(store, "mc", { sha: "green", ci: "passing", at: ++nowMs });
    expect(signalState().signals).toEqual([]);
    observeFlightMain(store, "mc", { sha: "next-red", ci: "failing", at: ++nowMs });
    expect(signalState().signals[0]).toMatchObject({ key: "next-red", told: false });
  });

  it("retains a collected main failure that recovers before FLIGHT reads it", () => {
    observeFlightMain(store, "mc", { sha: "main-sha", ci: "failing", at: T0 });
    observeFlightMain(store, "mc", { sha: "main-sha", ci: "passing", at: T0 + 1 });
    nowMs++;
    expect(signalState().signals).toEqual([
      expect.objectContaining({ kind: "main_red", key: "main-sha", since: T0, told: false }),
    ]);
    markFlightSignalsShown(store, signalState(), nowMs);
    expect(signalState().signals).toEqual([]);
    observeFlightMain(store, "mc", { sha: "main-sha", ci: "failing", at: ++nowMs });
    expect(signalState().signals[0]).toMatchObject({ key: "main-sha", told: false });
  });

  it("prefers the first red merge SHA over newer merges and names both episode SHAs", () => {
    store.upsertPullRequests(
      "mc",
      [
        stored(7, { state: "merged", mergedAt: T0, mergeCommitSha: "first-red" }),
        stored(8, { state: "merged", mergedAt: T0 + MIN, mergeCommitSha: "latest-red" }),
      ],
      T0,
    );
    observeFlightMain(store, "mc", { sha: "first-red", ci: "failing", at: nowMs, committedAt: T0 });
    observeFlightMain(store, "mc", {
      sha: "latest-red",
      ci: "failing",
      at: ++nowMs,
      committedAt: T0 + MIN,
    });
    const evidence = signalState().signals[0]?.evidence;
    expect(evidence).toContain("first red SHA first-red");
    expect(evidence).toContain("latest SHA latest-red");
    expect(evidence).toContain("episode merge: #7");
    expect(evidence).not.toContain("#8");
  });

  it.each([0, 5_000, 5_001])(
    "uses a five-second fallback tolerance for merge time +%i",
    (offset) => {
      store.upsertPullRequests(
        "mc",
        [
          stored(7, { state: "merged", mergedAt: T0 - MIN }),
          stored(8, { state: "merged", mergedAt: T0 + offset }),
        ],
        T0,
      );
      observeFlightMain(store, "mc", { sha: "red", ci: "failing", at: nowMs, committedAt: T0 });
      expect(signalState().signals[0]?.evidence).toContain(offset <= 5_000 ? ": #8" : ": #7");
    },
  );

  it("keeps distinct park reasons and tickets separate", () => {
    store.replaceBoard("mc", [
      triageCard({ issueNumber: 1, status: "Ready" }),
      triageCard({ issueNumber: 2, status: "Ready" }),
    ]);
    store.upsertRun(
      run("r1", "guido-1", {
        ticket: "mc#1",
        loop: {
          ...NEW_LOOP,
          phase: "parked",
          hold: { kind: "push", reason: "push stuck", ended: false, worktree: null, wake: false },
        },
      }),
    );
    store.upsertRun(run("r2", "inco-1", { ticket: "mc#2" }));
    store.addLoopEvent("p1", "r1", "parked: push stuck", T0);
    store.addLoopEvent("p2", "r2", "parked: push stuck", T0);
    store.addLoopEvent("p3", "r1", "parked: no report", T0);
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    store.addLoopEvent("p4", "r1", "parked: push stuck", T0);
    expect(signalState().signals[0]?.key).toBe("mc#1:push stuck");
  });

  it("requires fifteen idle minutes and eligible queued work", () => {
    setup.idle_seat();
    nowMs = T0 - 1;
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    nowMs = T0;
    store.replaceBoard("mc", [
      triageCard({ status: "Ready", blockedBy: [{ ref: "mc#1", closed: false }] }),
    ]);
    expect(signalState().signals.filter((s) => s.kind === "idle_seat" && !s.told)).toEqual([]);
    store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
    expect(signalState().signals.map((s) => s.kind)).toContain("idle_seat");
  });

  it("does not count a previous run's last turn as time idle after the seat is freed", () => {
    setup.idle_seat();
    store.setSeatTurnEnded("guido-1", T0 - 30 * MIN);
    store.setSeatSession({ ...row("guido-1", null), updatedAt: T0 });
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
  });

  it("checks every token reading with a strict 25% threshold, once per reset", () => {
    const rate = (remaining: number, resetAt: number) =>
      store.setSetting(
        GITHUB_RATE_SETTING,
        JSON.stringify({
          queries: {
            old: { limit: 5000, remaining: 0, at: T0 - 1, resetAt: T0 },
            new: { limit: 5000, remaining, at: T0, resetAt },
          },
          pollCost: 1,
        }),
      );
    rate(1250, T0 + 60 * MIN);
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    rate(1249, T0 + 60 * MIN);
    markFlightSignalsShown(store, signalState(), nowMs);
    rate(0, T0 + 60 * MIN);
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    rate(1249, T0 + 120 * MIN);
    expect(signalState().signals[0]?.kind).toBe("github_budget");
  });

  it("reports watch failures, missing run reports and silent hub loops by source", () => {
    store.setSeatSession({
      ...row("flight-1", "watch-failed", "error"),
      reason: "failed to resume session",
    });
    store.upsertRun(
      run("no-report", "guido-1", {
        ticket: "mc#176",
        loop: { ...NEW_LOOP },
        endedAt: T0,
        endedBy: "engine",
        status: "failed",
      }),
    );
    store.upsertRun(run("reported", "inco-1", { endedAt: T0, endedBy: "engine", status: "ok" }));
    store.setRunEnded("no-report", T0, "failed", "engine");
    store.setRunEnded("reported", T0, "ok", "engine");
    store.addEvidence("reported", "Done", T0);
    flightLoopHeartbeat(store, "engine", T0 - 3 * MIN, MIN);
    flightLoopHeartbeat(store, "sessions", T0, MIN);

    expect(
      signalState()
        .signals.map((s) => s.key)
        .sort(),
    ).toEqual([`loop:engine:${T0 - 3 * MIN}`, "report:no-report", `watch:flight-1:${T0}`]);
    markFlightSignalsShown(store, signalState(), nowMs);
    expect(signalState().signals.filter((s) => !s.told)).toEqual([]);
    expect(store.getSetting(FLIGHT_LOOPS_SETTING)).toContain("sessions");
  });
});

describe("triage and quiet wakes", () => {
  beforeEach(() => {
    signalState();
  });
  it("wakes once for a new Backlog ticket with Ready empty, also across restart", async () => {
    flightOnly();
    store.replaceBoard("mc", [triageCard()]);
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text.split("\n")[0]).toContain("woke on: triage");
    expect(signalState().triage).toEqual([]);
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    await watch.check();
    watch.stop();
    store.close();
    store = new Store(join(dir, "mc.sqlite"));
    store.setSetting(
      `${FLIGHT_RETROSPECTIVE_SETTING}:mc`,
      JSON.stringify({ day: "2026-10-22", told: true }),
    );
    makeWatch();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });

  it("keeps the stored PR list and wake facts stable on a phase-only move and metadata timestamp change", () => {
    liveCrew();
    const build = run("r-guido", "guido-1", {
      ticket: "mc#176",
      loop: { ...NEW_LOOP, phase: "ci", prNumber: 7 },
    });
    store.upsertRun(build);
    store.setRunLoop(build.id, build.loop ?? null);
    store.upsertPullRequests("mc", [stored(7)], T0);
    const before = signalState();
    store.setRunLoop(build.id, {
      ...NEW_LOOP,
      prNumber: 7,
      phase: "review",
      hold: { kind: null, reason: null, ended: false, worktree: "/tmp/aside", wake: false },
    });
    store.upsertPullRequests("mc", [stored(7, { updatedAt: T0 + MIN })], T0 + MIN);
    const after = signalState();
    expect(after.prs.map(({ readAt: _readAt, ...pr }) => pr)).toEqual(
      before.prs.map(({ readAt: _readAt, ...pr }) => pr),
    );
    expect(wakeFacts(after)).toBe(wakeFacts(before));
    expect(deliveredFacts(after)).toBe(deliveredFacts(before));
  });

  it("ignores PR attention timestamps", () => {
    store.replaceBoard("mc", [triageCard()]);
    store.upsertPullRequests(
      "mc",
      [stored(7, { ticket: "mc#176", isDraft: false, updatedAt: T0 - 120 * MIN })],
      T0,
    );
    const before = signalState();
    store.upsertPullRequests(
      "mc",
      [stored(7, { ticket: "mc#176", isDraft: false, updatedAt: T0 - 60 * MIN })],
      T0,
    );
    expect(wakeFacts(signalState())).toBe(wakeFacts(before));
  });

  it("only wakes for a stream question, whose key survives later progress messages", () => {
    liveCrew();
    const path = join(dir, "guido.jsonl");
    store.upsertRun(run("r-guido", "guido-1", { transcriptPath: path }));
    store.addComms({
      from: COMMS_CAPCOM,
      to: "guido-1",
      text: "How is it going?",
      ticket: null,
      at: T0 - MIN,
    });
    const messages = (texts: string[]) =>
      writeFileSync(
        path,
        `${texts
          .map((text, n) =>
            JSON.stringify({
              type: "assistant",
              timestamp: new Date(T0 + n).toISOString(),
              message: { content: [{ type: "text", text }] },
            }),
          )
          .join("\n")}\n`,
      );
    messages(["Tests are running. https://example.test/?q=1 `?`"]);
    expect(signalState().items).toEqual([]);
    // narration on the direct line is no item at all: its unread count lives on the Comms thread
    expect(attentionItems(config, store, nowMs).find((i) => i.kind === "message")).toBeUndefined();
    messages(["Tests are running.", "Please confirm the target branch."]);
    const question = signalState();
    const hudQuestion = attentionItems(config, store, nowMs).find((i) => i.kind === "message");
    expect(hudQuestion).toMatchObject({ owner: "flight", flightTriage: "waiting" });
    expect(question.items).toHaveLength(1);
    expect(question.items[0]?.text).toBe("Please confirm the target branch.");
    messages(["Tests are running.", "Please confirm the target branch.", "Still waiting."]);
    expect(signalState().items[0]?.key).toBe(question.items[0]?.key);
    expect(signalState().items[0]).not.toHaveProperty("wakeKey");
    expect(question.items[0]).not.toHaveProperty("wakeKey");
    expect(wakeFacts(signalState())).toBe(wakeFacts(question));
    store.addBrief({
      key: question.items[0]?.key ?? "",
      context: "Checking branch",
      recommendation: "I will handle it",
      options: [],
      basis: "question",
      at: T0 + 2,
      for: "flight",
    });
    expect(attentionItems(config, store, nowMs).find((i) => i.kind === "message")).toMatchObject({
      key: question.items[0]?.key,
      owner: "flight",
      flightTriage: "handling",
      brief: { context: "Checking branch" },
    });
  });
});

describe("ops review regressions", () => {
  beforeEach(() => {
    signalState();
  });

  it("groups budget parks by their ceiling, not the tokens each one used", () => {
    store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
    for (const [id, used] of [
      ["budget-a", 1001],
      ["budget-b", 1043],
    ]) {
      const reason = `used ${used} input + output tokens of a 1000-token budget`;
      store.upsertRun(
        run(id as string, "guido-1", {
          ticket: "mc#176",
          loop: {
            ...NEW_LOOP,
            phase: "parked",
            hold: { kind: "budget", reason, ended: false, worktree: null, wake: false },
          },
        }),
      );
      store.addLoopEvent(`${id}:park`, id as string, `parked: ${reason}`, T0);
    }
    expect(signalState().signals).toEqual([
      expect.objectContaining({
        kind: "repeat_park",
        key: "mc#176:used <n> input + output tokens of a 1000-token budget",
      }),
    ]);
  });

  it("normalizes SHA evidence and keys repeated parks by ticket and reason, excluding closed and absent tickets", () => {
    store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
    for (const [id, sha] of [
      ["push-a", "abcdef123"],
      ["push-b", "fedcba321"],
    ]) {
      const reason = `CI pending for 20 minutes on ${sha}`;
      store.upsertRun(
        run(id as string, "guido-1", {
          ticket: "mc#176",
          loop: {
            ...NEW_LOOP,
            phase: "parked",
            hold: { kind: "ci-pending", reason, ended: false, worktree: null, wake: false },
          },
        }),
      );
      store.addLoopEvent(`${id}:park`, id as string, `parked: ${reason}`, T0);
    }
    const current = signalState();
    expect(current.signals).toEqual([
      expect.objectContaining({
        kind: "repeat_park",
        key: "mc#176:CI pending for 20 minutes on <sha>",
        told: false,
        evidence: expect.stringContaining("<sha>"),
      }),
    ]);
    expect(current.signals[0]?.evidence).not.toMatch(/abcdef123|fedcba321/);
    markFlightSignalsShown(store, current, nowMs);
    store.setRunLoop("push-a", {
      ...NEW_LOOP,
      phase: "parked",
      hold: { kind: "push", reason: "push stuck", ended: false, worktree: null, wake: false },
    });
    expect(signalState().signals).toHaveLength(1);
    expect(signalState().signals[0]?.key).toBe(current.signals[0]?.key);
    expect(signalState().signals[0]?.told).toBe(true);
    expect(JSON.parse(wakeFacts(signalState())).signals).toEqual([]);
    store.replaceBoard("mc", [triageCard({ closed: true })]);
    expect(signalState().signals).toEqual([]);
    store.replaceBoard("mc", []);
    expect(signalState().signals).toEqual([]);
  });

  it("seeds existing backlog, plans and parks as told and prunes closed/off-board triage", () => {
    store.setSetting(`${FLIGHT_SIGNALS_SETTING}:mc`, "");
    store.replaceBoard("mc", [triageCard(), triageCard({ issueNumber: 177, closed: true })]);
    for (const n of [176, 177, 178]) {
      const id = `plan-${n}`;
      store.upsertRun(run(id, "guido-1", { ticket: `mc#${n}` }));
      store.addLoopEvent(`${id}:plan`, id, "plan landed", T0);
      store.addLoopEvent(`${id}:park:1`, id, "parked: push stuck", T0);
      store.addLoopEvent(`${id}:park:2`, id, "parked: push stuck", T0);
    }
    const initial = signalState();
    expect(initial.triage).toEqual([]);
    expect(initial.signals).toEqual([expect.objectContaining({ kind: "repeat_park", told: true })]);
    expect(JSON.parse(wakeFacts(initial)).signals).toEqual([]);
    const saved = JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}");
    expect(Object.keys(saved.triage).sort()).toEqual(["mc#176:new", "mc#176:plan"]);
    store.replaceBoard("mc", [triageCard({ issueNumber: 179 })]);
    expect(signalState().triage).toEqual([
      expect.objectContaining({ ref: "mc#179", cause: "new" }),
    ]);
    expect(
      Object.keys(JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").triage),
    ).toEqual(["mc#179:new"]);
  });

  it("names only the facts that cause the second wake", async () => {
    liveCrew();
    observeFlightMain(store, "mc", { sha: "red", ci: "failing", at: T0 });
    await watch.check();
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    ask();
    await watch.check();
    const header = sendCalls[1]?.text.split("\n")[0] ?? "";
    expect(header).toContain("woke on: q (1), items (1)");
    expect(header).not.toContain("signals (");
    expect(Buffer.byteLength(header)).toBeLessThan(1000);
  });

  it("observes both token budgets even when the latest reading is healthy", () => {
    store.setSetting(
      GITHUB_RATE_SETTING,
      JSON.stringify({
        queries: {
          first: { limit: 5000, remaining: 100, resetAt: T0 + MIN, at: T0 - 1 },
          second: { limit: 5000, remaining: 4500, resetAt: T0 + 2 * MIN, at: T0 },
          third: { limit: 5000, remaining: 50, resetAt: T0 + 3 * MIN, at: T0 - 2 },
        },
        pollCost: 3,
      }),
    );
    expect(
      signalState()
        .signals.map((s) => s.key)
        .sort(),
    ).toEqual([String(T0 + MIN), String(T0 + 3 * MIN)]);
    markFlightSignalsShown(store, signalState(), nowMs);
    nowMs += 4 * MIN;
    expect(signalState().signals).toEqual([]);
  });

  it("requires the pass to follow the latest failing attempt", () => {
    for (const sha of ["a", "b"]) {
      observeCheck(sha, "failing", 1);
      observeCheck(sha, "failing", 2);
      observeCheck(sha, "passing", 2);
    }
    expect(signalState().signals).toEqual([]);
  });

  it("does not read a cancelled attempt as failed then passed", () => {
    for (const sha of ["a", "b"]) {
      observeFlightChecks(
        store,
        "mc",
        [
          stored(7, {
            headSha: sha,
            checks: [
              {
                name: "unit (linux)",
                workflow: "keeper",
                kind: "check",
                state: "failing",
                conclusion: "CANCELLED",
                attempt: 1,
                url: "https://github.com/o/mc/actions/runs/1/job/7",
              },
            ],
          }),
        ],
        nowMs,
      );
      observeCheck(sha, "passing", 2);
    }
    expect(signalState().signals).toEqual([]);
    expect(JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").flakes).toEqual({});
  });

  it("ignores statuses, same-attempt passes and closed PR checks", () => {
    for (const kind of ["status", "check"] as const) {
      for (const sha of ["a", "b"]) {
        for (const state of ["failing", "passing"] as const) {
          observeFlightChecks(
            store,
            "mc",
            [
              stored(7, {
                headSha: sha,
                checks: [
                  { name: "mc/review", kind, state, conclusion: state, attempt: 1, url: null },
                ],
              }),
            ],
            nowMs,
          );
        }
      }
    }
    for (const state of ["failing", "passing"] as const) {
      observeFlightChecks(
        store,
        "mc",
        [
          stored(8, {
            state: "closed",
            headSha: "a",
            checks: [
              {
                name: "test",
                kind: "check",
                state,
                conclusion: state,
                attempt: state === "failing" ? 1 : 2,
                url: null,
              },
            ],
          }),
        ],
        nowMs,
      );
    }
    expect(signalState().signals).toEqual([]);
    expect(JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").flakes).toEqual({});
  });

  it("detects engine-ended missing reports and live silent parks, excluding operator stops", () => {
    for (const [id, endedBy] of [
      ["engine-ended", "engine"],
      ["operator-ended", "operator"],
    ] as const) {
      store.upsertRun(
        run(id, "guido-1", {
          ticket: "mc#176",
          loop: { ...NEW_LOOP },
          status: "failed",
          endedAt: T0,
          endedBy,
        }),
      );
      store.setRunEnded(id, T0, "failed", endedBy);
    }
    store.upsertRun(
      run("silent", "inco-1", {
        ticket: "mc#176",
        loop: {
          ...NEW_LOOP,
          phase: "parked",
          hold: {
            kind: "silent",
            reason: "stopped twice without reporting",
            ended: false,
            worktree: null,
            wake: false,
          },
        },
      }),
    );
    expect(
      signalState()
        .signals.map((s) => s.key)
        .sort(),
    ).toEqual(["report:engine-ended", "report:silent"]);
  });

  it.each(["failed", "superseded"] as const)(
    "uses only structured diagnostics for a %s review",
    (state) => {
      const reviewId = store.requestReview({
        authorRunId: "author",
        repoId: "mc",
        seatId: "retro-1",
        prNumber: 7,
        sha: "head",
        epoch: 1,
        attempt: 1,
        round: 1,
        at: T0,
      }) as number;
      store.setReviewState(reviewId, ["queued"], state, { at: T0 });
      const r = run("failed-review", "retro-1", { reviewId, endedAt: T0, status: "failed" });
      store.upsertRun(r);
      recordNoReport(
        store,
        r,
        "review",
        { code: 1, signal: null, lastStderr: "private stderr" },
        foldTranscript(
          null,
          [
            JSON.stringify({
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              stop_reason: "model_context_window_exceeded",
              terminal_reason: "aborted_streaming",
              errors: ["private error text"],
            }),
          ],
          T0,
        ),
        T0,
      );
      const signals = signalState().signals;
      if (state === "superseded") {
        expect(signals).toEqual([]);
        return;
      }
      expect(JSON.stringify(signals)).not.toContain("private");
      expect(JSON.stringify(signals)).toContain("aborted_streaming");
      expect(signals).toContainEqual(
        expect.objectContaining({
          key: `report:${r.id}`,
          kind: "hub_error",
          evidence: expect.stringContaining("stop reason model_context_window_exceeded"),
        }),
      );
    },
  );

  it.each(["queued", "starting", "running", "reported", "superseded", "failed"] as const)(
    "only treats pending reviews as missing reports: %s",
    (state) => {
      const reviewId = store.requestReview({
        authorRunId: "author",
        repoId: "mc",
        seatId: "retro-1",
        prNumber: 7,
        sha: "head",
        epoch: 1,
        attempt: 1,
        round: 1,
        at: T0,
      });
      expect(reviewId).not.toBeNull();
      store.setReviewState(reviewId as number, ["queued"], state, { at: T0, runId: "review-run" });
      store.upsertRun(
        run("review-run", "retro-1", {
          reviewId,
          ticket: "mc#176",
          endedAt: T0,
          endedBy: "engine",
          status: "failed",
        }),
      );
      const signals = signalState().signals;
      if (["queued", "starting", "running"].includes(state))
        expect(signals).toContainEqual(expect.objectContaining({ key: "report:review-run" }));
      else expect(signals).toEqual([]);
    },
  );

  it.each([
    ["superseded", false],
    ["engine", true],
    ["exit", true],
  ] as const)(
    "a running review's run ended by %s without a report: signal is %s",
    (endedBy, raised) => {
      const reviewId = store.requestReview({
        authorRunId: "author",
        repoId: "mc",
        seatId: "retro-1",
        prNumber: 7,
        sha: "head",
        epoch: 1,
        attempt: 1,
        round: 1,
        at: T0,
      }) as number;
      store.setReviewState(reviewId, ["queued"], "running", { at: T0, runId: "review-run" });
      const r = run("review-run", "retro-1", { reviewId, endedAt: T0, status: "ok", endedBy });
      store.upsertRun(r);
      store.setRunEnded(r.id, T0, "ok", endedBy);
      recordNoReport(store, r, "review", { code: 0, signal: null, lastStderr: "" }, null, T0);
      const signals = signalState().signals;
      if (raised)
        expect(signals).toContainEqual(expect.objectContaining({ key: "report:review-run" }));
      else expect(signals).toEqual([]);
    },
  );

  it("raises a hub_error for a blocking review that holds no finding text", () => {
    live("guido-1", "r-guido");
    const reviewId = store.requestReview({
      authorRunId: "r-guido",
      repoId: "mc",
      seatId: "retro-1",
      prNumber: 7,
      sha: "head1234",
      epoch: 1,
      attempt: 1,
      round: 2,
      at: T0,
    }) as number;
    store.setReviewState(reviewId, ["queued"], "reported", { at: T0 });
    expect(signalState().signals).toEqual([]);
    const raw = store as unknown as {
      db: { prepare(sql: string): { run(...a: number[]): unknown } };
    };
    raw.db.prepare("UPDATE reviews SET blocking = 1 WHERE id = ?").run(reviewId);
    expect(signalState().signals).toContainEqual(
      expect.objectContaining({
        kind: "hub_error",
        key: `findings:r-guido:${reviewId}`,
        evidence: expect.stringContaining("no finding text is stored"),
      }),
    );
  });

  it("keeps watch errors stable across updates and restart, and keys a new error after recovery", () => {
    store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
    store.replaceQueue("guido-1", [{ repoId: "mc", issue: 176 }]);
    store.setSeatSession({ ...row("guido-1", null), updatedAt: T0 - FLIGHT_IDLE_MS });
    store.setSeatSession({ ...row("flight-1", null, "error"), reason: "resume failed" });
    markFlightSignalsShown(store, signalState(), nowMs);
    store.setSeatSession({ ...row("guido-1", null), updatedAt: T0 });
    store.setSeatSession({
      ...row("flight-1", null, "error"),
      reason: "resume failed",
      updatedAt: T0 + 1,
    });
    nowMs += FLIGHT_IDLE_MS;
    expect(
      signalState()
        .signals.filter((s) => !s.told)
        .map((s) => s.key)
        .sort(),
    ).toEqual([`guido-1:${T0}`]);
    store.close();
    store = new Store(join(dir, "mc.sqlite"));
    store.setSetting(
      `${FLIGHT_RETROSPECTIVE_SETTING}:mc`,
      JSON.stringify({ day: "2026-10-22", told: true }),
    );
    expect(signalState().signals.filter((s) => s.key.startsWith("watch:"))).toEqual([
      expect.objectContaining({ key: `watch:flight-1:${T0}`, told: true }),
    ]);
    store.setSeatSession({ ...row("flight-1", null), updatedAt: nowMs });
    store.setSeatSession({
      ...row("flight-1", null, "error"),
      reason: "resume failed",
      updatedAt: ++nowMs,
    });
    expect(signalState().signals.filter((s) => s.key.startsWith("watch:"))).toEqual([
      expect.objectContaining({ key: `watch:flight-1:${nowMs}`, told: false }),
    ]);
  });

  it("names what a stuck engine tick is doing in the silent-engine signal", () => {
    flightLoopHeartbeat(store, "engine", T0 - 3 * MIN, MIN);
    flightLoopHeartbeat(store, "sessions", T0, MIN);
    expect(signalState().signals[0]?.evidence).not.toContain("still running");
    const ticks = tickLogOf(store);
    ticks.begin(T0 - 2 * MIN);
    ticks.step("reconcile mc guido-1:run-1 ci");
    expect(signalState().signals[0]?.evidence).toContain(
      "still running; on reconcile mc guido-1:run-1 ci",
    );
  });

  it("guards sleep/wake silence and writes each source heartbeat at most once a minute", () => {
    const write = vi.spyOn(store, "setSetting");
    flightLoopHeartbeat(store, "engine", T0, MIN);
    flightLoopHeartbeat(store, "sessions", T0, MIN);
    for (let n = 1; n < 60; n++) flightLoopHeartbeat(store, "sessions", T0 + n * 1000, MIN);
    expect(write.mock.calls.filter(([key]) => key === FLIGHT_LOOPS_SETTING)).toHaveLength(2);
    nowMs += 10 * MIN;
    expect(signalState().signals).toEqual([]);
    flightLoopHeartbeat(store, "sessions", nowMs, MIN);
    expect(signalState().signals[0]?.key).toBe(`loop:engine:${T0}`);
    markFlightSignalsShown(store, signalState(), nowMs);
    flightLoopHeartbeat(store, "engine", nowMs, MIN);
    expect(signalState().signals).toEqual([]);
    nowMs += 3 * MIN;
    flightLoopHeartbeat(store, "sessions", nowMs, MIN);
    expect(signalState().signals[0]).toMatchObject({
      key: `loop:engine:${T0 + 10 * MIN}`,
      told: false,
    });
  });

  it("recovers from malformed settings", () => {
    for (const key of [
      `${FLIGHT_SIGNALS_SETTING}:mc`,
      `${FLIGHT_MAIN_SETTING}:mc`,
      FLIGHT_LOOPS_SETTING,
      GITHUB_RATE_SETTING,
    ])
      store.setSetting(key, "{broken");
    expect(signalState().signals).toEqual([]);
    flightLoopHeartbeat(store, "engine", T0, MIN);
    observeFlightMain(store, "mc", { sha: "red", ci: "failing", at: T0 });
    expect(signalState().signals[0]?.told).toBe(false);
  });

  it.each([
    ["Tests pass. https://example.com/?q=1", false],
    ["`should I?` is code", false],
    ["Please confirm the target branch.", true],
    ["Let me know when ready.", true],
    ["Waiting on you", true],
    ["Need your approval", true],
  ])("classifies direct message %s", (text, question) => {
    expect(flightQuestion(text as string)).toBe(question);
  });
});

describe("daily retrospective wakes", () => {
  it("retries failed preparation at most once an hour without restarting", async () => {
    flightOnly();
    nowMs = Date.parse("2026-10-24T02:00:00Z");
    const prepare = vi
      .spyOn(retrospective, "prepareRetrospective")
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockRejectedValueOnce(new Error("still unavailable"));
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        await watch.check();
        await watch.check();
        expect(prepare).toHaveBeenCalledTimes(attempt);
        expect(sendCalls).toHaveLength(0);
        nowMs += FLIGHT_HOUR_MS - 1;
        await watch.check();
        expect(prepare).toHaveBeenCalledTimes(attempt);
        nowMs++;
      }
      await watch.check();
      await watch.check();
      expect(prepare).toHaveBeenCalledTimes(3);
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]?.text).toContain('"day":"2026-10-24"');
      nowMs += FLIGHT_HOUR_MS;
      await watch.check();
      expect(prepare).toHaveBeenCalledTimes(3);
      expect(sendCalls).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }
  });

  it("prepares off the serial chain once per day, serves questions meanwhile and replaces stale reports", async () => {
    liveCrew();
    nowMs = Date.parse("2026-10-24T02:00:00Z");
    store.setSetting(
      `${FLIGHT_RETROSPECTIVE_SETTING}:mc`,
      JSON.stringify({ day: "2026-10-23", told: false, report: { day: "2026-10-23" } }),
    );
    const original = retrospective.prepareRetrospective;
    let finish: () => void = () => {};
    const work = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const prepare = vi
      .spyOn(retrospective, "prepareRetrospective")
      .mockImplementation(async (...args) => {
        await work;
        await original(...args);
      });
    try {
      ask();
      await watch.check(); // Must resolve while retrospective git work is still pending.
      expect(sendCalls).toHaveLength(1);
      expect(
        JSON.parse(sendCalls[0]?.text.split("\n").at(-1) ?? "{}").retrospective,
      ).toBeUndefined();
      await watch.check();
      expect(prepare).toHaveBeenCalledTimes(1);
      nowMs += FLIGHT_MIN_WAKE_GAP_MS;
      finish();
      await work;
      await watch.check();
      await watch.check();
      expect(sendCalls).toHaveLength(2);
      expect(sendCalls.at(-1)?.text).toContain('"day":"2026-10-24"');
      expect(sendCalls.every((c) => !c.text.includes('"day":"2026-10-23"'))).toBe(true);
      expect(prepare).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      prepare.mockRestore();
    }
  });

  it.each([
    ["2026-10-24T01:59:00Z", "2026-10-24T02:00:00Z", "2026-10-24"],
    ["2026-10-25T02:59:00Z", "2026-10-25T03:00:00Z", "2026-10-25"],
  ])("wakes at local 03:00 (%s), once across a durable restart", async (before, at, day) => {
    flightOnly();
    nowMs = Date.parse(before);
    await watch.check();
    expect(sendCalls).toHaveLength(0);
    nowMs = Date.parse(at);
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain('"retrospective":');
    expect(sendCalls[0]?.text).toContain(`"${day}"`);
    expect(sendCalls[0]?.text.split("\n")[0]).toContain("woke on: retrospective (1)");
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    watch.stop();
    store.close();
    store = new Store(join(dir, "mc.sqlite"));
    makeWatch();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs += 25 * 60 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
  });
  it("a hub restart keeps the failure gap: an open ruling park does not wake FLIGHT again", async () => {
    flightOnly();
    store.upsertRun(run("r-pr", "guido-1", { ticket: "mc#176" }));
    store.setRunLoop("r-pr", {
      ...NEW_LOOP,
      prNumber: 7,
      phase: "parked",
      hold: {
        kind: RULING_PARK,
        reason: "needs a ruling",
        ended: false,
        worktree: null,
        wake: false,
      },
    });
    store.setSeatSession(row("guido-1", "r-pr", "parked"));
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs += MIN;
    watch.stop();
    store.close();
    store = new Store(join(dir, "mc.sqlite"));
    makeWatch();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs += FLIGHT_BATCH_MS;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
  });
  it("retries an undelivered fact after restart without recomputing it", async () => {
    liveCrew();
    nowMs = Date.parse("2026-10-24T02:00:00Z");
    sendFails = true;
    await watch.check();
    const first = flightState({ config, store, busy: [], now: nowMs }).retrospective;
    expect(first?.day).toBe("2026-10-24");
    const failedAttempts = sendCalls.length;
    watch.stop();
    makeWatch();
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    sendFails = false;
    await watch.check();
    expect(sendCalls).toHaveLength(failedAttempts + 1);
    expect(sendCalls.at(-1)?.text).toContain(`"at":${first?.at}`);
    expect(flightState({ config, store, busy: [], now: nowMs }).retrospective).toBeUndefined();
  });
  it("includes the retrospective in a fresh run's first wake and honours Stop", async () => {
    nowMs = Date.parse("2026-10-24T02:00:00Z");
    store.setSeatSession(row("flight-1", null, "stopped"));
    await watch.check();
    expect(startCalls).toHaveLength(0);
    store.setSeatSession(row("flight-1", null));
    await watch.check();
    expect(startCalls[0]?.first).toContain('"retrospective":');
    expect(flightState({ config, store, busy: [], now: nowMs }).retrospective).toBeUndefined();
  });
});

describe("the pace of FLIGHT's re-wake", () => {
  it("does not speed up while a run is live: nothing pending means no re-wake", async () => {
    live("guido-1", "r-guido");
    noFlight();
    await watch.check();
    expect(startCalls).toHaveLength(1);
    facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
    for (const later of [16 * MIN, HOUR + MIN, 3 * HOUR]) {
      nowMs = T0 + later;
      await watch.check();
    }
    expect(sendCalls).toHaveLength(0);
  });
});

describe("a seat's call to FLIGHT", () => {
  it("wakes FLIGHT within one tick for a freed seat in another repo", async () => {
    watch.stop();
    makeWatch({ config: multi });
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    sendCalls = [];
    recordSeatCallForFlight(multi, store, "eb", {
      seat: "guido-eb",
      reason: "Free after #5, but no Ready ticket fits: eb#6 is in area:web, not GUIDO-EB's area.",
      ref: "eb#5",
      at: nowMs,
    });
    bus.emit("attention");
    nowMs += FLIGHT_DEBOUNCE_MS;
    await vi.advanceTimersByTimeAsync(FLIGHT_DEBOUNCE_MS);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain("guido-eb calls FLIGHT about eb#5");
  });

  it("wakes FLIGHT once naming the idle seat after another repo's close leaves Ready empty", async () => {
    watch.stop();
    makeWatch({ config: multi });
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    sendCalls = [];
    // main.ts hands this exact callback to the engine as wakeFlightIfIdle
    const wakeFlightIfIdle = idleSeatWake(
      multi,
      store,
      () => nowMs,
      () => bus.emit("attention"),
    );
    wakeFlightIfIdle("guido-eb", "eb", 5);
    // a second pass over the same merged close is the same call
    wakeFlightIfIdle("guido-eb", "eb", 5);
    nowMs += FLIGHT_DEBOUNCE_MS;
    await vi.advanceTimersByTimeAsync(FLIGHT_DEBOUNCE_MS);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain(
      "guido-eb calls FLIGHT about eb#5: No Ready ticket after closing #5; promote the next ticket.",
    );
  });

  it("wakes FLIGHT within one tick with the seat's reason", async () => {
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    sendCalls = [];
    recordSeatCall(store, "mc", {
      seat: "guido-1",
      reason: "blocked on a change in apps/web",
      ref: "mc#7",
      at: nowMs,
    });
    bus.emit("attention");
    nowMs += FLIGHT_DEBOUNCE_MS;
    await vi.advanceTimersByTimeAsync(FLIGHT_DEBOUNCE_MS);
    expect(FLIGHT_DEBOUNCE_MS).toBeLessThanOrEqual(FLIGHT_TICK_MS);
    expect(sendCalls).toHaveLength(1);
    const text = sendCalls[0]?.text ?? "";
    expect(text.split("\n")[0]).toContain("woke on: signals (1)");
    expect(text).toContain("guido-1 calls FLIGHT about mc#7: blocked on a change in apps/web");
  });

  it("is not held to the failure gap: a call two minutes after a question wakes at once", async () => {
    liveCrew();
    ask();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    recordSeatCall(store, "mc", {
      seat: "guido-1",
      reason: "blocked on a change in apps/web",
      ref: "mc#7",
      at: nowMs,
    });
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.text).toContain("guido-1 calls FLIGHT about mc#7");
  });

  it("is told once: a call FLIGHT leaves alone does not wake it again", async () => {
    liveCrew();
    watch.start();
    recordSeatCall(store, "mc", {
      seat: "guido-1",
      reason: "need a ruling",
      ref: "mc#7",
      at: nowMs,
    });
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    listener?.({ kind: "idle", seatId: "flight-1", runId: "r-flight", resumed: false });
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    await watch.check();
    // not woken again
    expect(sendCalls).toHaveLength(1);
  });
});

describe("a message an idle seat never took (#2342)", () => {
  it("wakes FLIGHT at its 5-minute deadline, not after the 30-minute batch", async () => {
    liveCrew();
    ask();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendCalls).toHaveLength(1);
    store.addComms({
      at: nowMs,
      from: "flight-1",
      to: "guido-1",
      ticket: null,
      text: "Your workspace was full. Run terminal_run again.",
      label: "none",
      mentions: [],
    });
    const step = 10_000;
    for (let waited = 0; waited < FLIGHT_MESSAGE_UNDELIVERED_MS - step; waited += step) {
      nowMs += step;
      await vi.advanceTimersByTimeAsync(step);
    }
    expect(sendCalls).toHaveLength(1);
    for (let waited = 0; waited < 2 * step; waited += step) {
      nowMs += step;
      await vi.advanceTimersByTimeAsync(step);
    }
    expect(FLIGHT_MESSAGE_UNDELIVERED_MS + step).toBeLessThan(FLIGHT_BATCH_MS);
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.text).toContain("guido-1 run r-guido");
  });

  it("reaches FLIGHT at five minutes even when an unrelated wake came a minute before", async () => {
    liveCrew();
    ask();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendCalls).toHaveLength(1);
    const sentAt = nowMs;
    store.addComms({
      at: sentAt,
      from: "flight-1",
      to: "guido-1",
      ticket: null,
      text: "Your workspace was full. Run terminal_run again.",
      label: "none",
      mentions: [],
    });
    const step = 10_000;
    const advanceTo = async (at: number) => {
      while (nowMs < at) {
        nowMs += step;
        await vi.advanceTimersByTimeAsync(step);
      }
    };
    await advanceTo(sentAt + FLIGHT_MESSAGE_UNDELIVERED_MS - MIN);
    // an unrelated question wakes FLIGHT a minute before the message falls due
    ask("inco-1", "r-inco");
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.text).not.toContain("guido-1 run r-guido");
    expect(MIN).toBeLessThan(FLIGHT_MIN_WAKE_GAP_MS);
    await advanceTo(sentAt + FLIGHT_MESSAGE_UNDELIVERED_MS + step);
    expect(sendCalls).toHaveLength(3);
    expect(sendCalls[2]?.text).toContain("guido-1 run r-guido");
  });

  it("wakes FLIGHT at five minutes for a seat in another repo's session (#2418)", async () => {
    watch.stop();
    makeWatch({ config: multi });
    liveCrew();
    store.upsertRun(run("r-eb", "guido-eb", { repoId: "eb", ticket: "eb#5" }));
    store.setSeatSession(row("guido-eb", "r-eb"));
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendCalls).toHaveLength(0);
    const step = 10_000;
    const advanceTo = async (at: number) => {
      while (nowMs < at) {
        nowMs += step;
        await vi.advanceTimersByTimeAsync(step);
      }
    };
    // sent between the watch's ticks, so only the deadline the watcher books is on time
    await advanceTo(nowMs + 2 * MIN);
    expect((2 * MIN + FLIGHT_MESSAGE_UNDELIVERED_MS) % FLIGHT_TICK_MS).not.toBe(0);
    const sentAt = nowMs;
    store.addComms({
      at: sentAt,
      from: "flight-1",
      to: "guido-eb",
      ticket: null,
      text: "Your workspace was full. Run terminal_run again.",
      label: "none",
      mentions: [],
    });
    await advanceTo(sentAt + FLIGHT_MESSAGE_UNDELIVERED_MS - step);
    expect(sendCalls).toHaveLength(0);
    await advanceTo(sentAt + FLIGHT_MESSAGE_UNDELIVERED_MS + step);
    expect(FLIGHT_MESSAGE_UNDELIVERED_MS + step).toBeLessThan(FLIGHT_BATCH_MS);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain("guido-eb run r-eb (eb#5) is idle");
  });
});

describe("a blocking review whose rework was never sent (#2357)", () => {
  it("wakes FLIGHT once at its 10-minute deadline, with nothing else changing", async () => {
    // no question or other work: only the review's deadline can wake FLIGHT
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendCalls).toHaveLength(0);
    const step = 10_000;
    const advanceTo = async (at: number) => {
      while (nowMs < at) {
        nowMs += step;
        await vi.advanceTimersByTimeAsync(step);
      }
    };
    // reported between the watch's 5-minute ticks, so only the deadline's own timer is on time
    await advanceTo(nowMs + 2 * MIN);
    expect((2 * MIN + FLIGHT_REWORK_UNSENT_MS) % FLIGHT_TICK_MS).not.toBe(0);
    const sha = "e".repeat(40);
    store.upsertRun(run("r-guido", "guido-1", { ticket: "mc#7" }));
    store.setRunPush({ runId: "r-guido", sha, at: nowMs });
    store.setRunLoop("r-guido", { ...NEW_LOOP, phase: "review", prNumber: 7 }, nowMs);
    const id = store.requestReview({
      authorRunId: "r-guido",
      repoId: "mc",
      seatId: "retro-1",
      prNumber: 7,
      sha,
      epoch: 0,
      attempt: 1,
      round: 1,
      at: nowMs,
    });
    if (id === null) throw new Error("review not queued");
    store.setReviewState(id, ["queued"], "running", { runId: "r-retro", at: nowMs });
    const reportedAt = nowMs;
    store.recordFindings(id, "r-retro", {
      verdict: { spec: "fail", quality: "pass" },
      summary: "s",
      findings: [
        {
          severity: "Important" as const,
          file: "a.ts",
          line: 1,
          summary: "x",
          scenario: "y",
          fix: "z",
        },
      ],
      at: reportedAt,
    });
    await advanceTo(reportedAt + FLIGHT_REWORK_UNSENT_MS - step);
    expect(sendCalls).toHaveLength(0);
    await advanceTo(reportedAt + FLIGHT_REWORK_UNSENT_MS + step);
    expect(2 * FLIGHT_REWORK_UNSENT_MS).toBeLessThan(FLIGHT_BATCH_MS);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain(`run r-guido (mc#7): review ${id} (round 1)`);
    // told once: FLIGHT leaves it alone and is not woken for it again
    listener?.({ kind: "idle", seatId: "flight-1", runId: "r-flight", resumed: false });
    await advanceTo(reportedAt + 2 * FLIGHT_REWORK_UNSENT_MS);
    expect(sendCalls).toHaveLength(1);
  });

  it("wakes FLIGHT at ten minutes for a review in another repo's session (#2418)", async () => {
    watch.stop();
    makeWatch({ config: multi });
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendCalls).toHaveLength(0);
    const step = 10_000;
    const advanceTo = async (at: number) => {
      while (nowMs < at) {
        nowMs += step;
        await vi.advanceTimersByTimeAsync(step);
      }
    };
    // reported between the watch's ticks, so only the deadline the watcher books is on time
    await advanceTo(nowMs + 2 * MIN);
    const sha = "f".repeat(40);
    store.upsertRun(run("r-eb", "guido-eb", { repoId: "eb", ticket: "eb#5" }));
    store.setSeatSession(row("guido-eb", "r-eb"));
    store.setRunPush({ runId: "r-eb", sha, at: nowMs });
    store.setRunLoop("r-eb", { ...NEW_LOOP, phase: "review", prNumber: 9 }, nowMs);
    const id = store.requestReview({
      authorRunId: "r-eb",
      repoId: "eb",
      seatId: "retro-1",
      prNumber: 9,
      sha,
      epoch: 0,
      attempt: 1,
      round: 1,
      at: nowMs,
    });
    if (id === null) throw new Error("review not queued");
    store.setReviewState(id, ["queued"], "running", { runId: "r-retro", at: nowMs });
    const reportedAt = nowMs;
    store.recordFindings(id, "r-retro", {
      verdict: { spec: "fail", quality: "pass" },
      summary: "s",
      findings: [
        {
          severity: "Important" as const,
          file: "a.ts",
          line: 1,
          summary: "x",
          scenario: "y",
          fix: "z",
        },
      ],
      at: reportedAt,
    });
    await advanceTo(reportedAt + FLIGHT_REWORK_UNSENT_MS - step);
    expect(sendCalls).toHaveLength(0);
    await advanceTo(reportedAt + FLIGHT_REWORK_UNSENT_MS + step);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain(`guido-eb run r-eb (eb#5): review ${id} (round 1)`);
  });
});

describe("a run's PR that stops moving (#2503)", () => {
  /** Starts the watch idle, then puts a run in review on a PR between its ticks, and returns the clock helper. */
  async function stalledRun(ci: "passing" | null) {
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendCalls).toHaveLength(0);
    const step = 10_000;
    const advanceTo = async (at: number) => {
      while (nowMs < at) {
        nowMs += step;
        await vi.advanceTimersByTimeAsync(step);
      }
    };
    // between the watch's 5-minute ticks, so only the deadline's own timer is on time
    await advanceTo(nowMs + 2 * MIN);
    const sha = "e".repeat(40);
    store.upsertRun(run("r-guido", "guido-1", { ticket: "mc#7" }));
    store.setRunPush({ runId: "r-guido", sha, at: nowMs });
    store.setRunLoop("r-guido", { ...NEW_LOOP, phase: "review", prNumber: 7 }, nowMs);
    store.upsertPullRequests("mc", [stored(7, { headSha: sha, ci })], nowMs);
    const at = nowMs;
    if (ci === "passing")
      store.addLoopEvent("r-guido:0:passed", "r-guido", `CI passed on ${sha.slice(0, 7)}`, at);
    return { at, step, advanceTo };
  }

  it("wakes FLIGHT once at the ready deadline for a green draft", async () => {
    const { at, step, advanceTo } = await stalledRun("passing");
    await advanceTo(at + FLIGHT_READY_STALL_MS - step);
    expect(sendCalls).toHaveLength(0);
    await advanceTo(at + FLIGHT_READY_STALL_MS + step);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain("run r-guido: PR #7 (mc#7)");
    expect(sendCalls[0]?.text).toContain("not marked it ready");
    listener?.({ kind: "idle", seatId: "flight-1", runId: "r-flight", resumed: false });
    await advanceTo(at + FLIGHT_READY_STALL_MS + 10 * MIN);
    expect(sendCalls).toHaveLength(1);
  });

  it("wakes FLIGHT once at the review deadline for a run with no review", async () => {
    const { at, step, advanceTo } = await stalledRun(null);
    await advanceTo(at + FLIGHT_REVIEW_STALL_MS - step);
    expect(sendCalls).toHaveLength(0);
    await advanceTo(at + FLIGHT_REVIEW_STALL_MS + step);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain("no review started");
    listener?.({ kind: "idle", seatId: "flight-1", runId: "r-flight", resumed: false });
    await advanceTo(at + FLIGHT_REVIEW_STALL_MS + 10 * MIN);
    expect(sendCalls).toHaveLength(1);
  });
});

describe("a held Update nobody has run", () => {
  it("wakes FLIGHT once by its 5-minute mark, not after the batch gap", async () => {
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    const step = 10_000;
    const advanceTo = async (at: number) => {
      while (nowMs < at) {
        nowMs += step;
        await vi.advanceTimersByTimeAsync(step);
      }
    };
    // FLIGHT has just been woken, so only an urgent fact may wake it again inside the batch gap
    ask("inco-1", "r-inco");
    await watch.check();
    const before = sendCalls.length;
    expect(before).toBeGreaterThan(0);
    // raised just after a poll, between the watch's ticks: only the deadline's own timer is on time
    await advanceTo(nowMs + 2 * MIN);
    expect((2 * MIN + FLIGHT_UPDATE_WAKE_MS) % FLIGHT_TICK_MS).not.toBe(0);
    const heldAt = nowMs;
    store.raiseNote({
      key: HUB_UPDATE_HELD_KEY,
      kind: "blocked",
      runId: null,
      seatId: null,
      repoId: null,
      text: "A new version of Mission Control is waiting.",
      at: heldAt,
    });
    await watch.check();
    const updateWakes = () =>
      sendCalls.slice(before).filter((c) => c.text.includes("Update waiting, 0 starts held"));
    await advanceTo(heldAt + FLIGHT_UPDATE_WAKE_MS - step);
    expect(updateWakes()).toHaveLength(0);
    await advanceTo(heldAt + FLIGHT_UPDATE_WAKE_MS + step);
    expect(FLIGHT_UPDATE_WAKE_MS).toBeLessThan(FLIGHT_BATCH_MS);
    expect(updateWakes()).toHaveLength(1);
    // told once: the note stays, and FLIGHT is not woken for it again
    listener?.({ kind: "idle", seatId: "flight-1", runId: "r-flight", resumed: false });
    await advanceTo(heldAt + FLIGHT_BATCH_MS + FLIGHT_UPDATE_WAKE_MS);
    expect(store.notes().some((n) => n.key === HUB_UPDATE_HELD_KEY)).toBe(true);
    expect(updateWakes()).toHaveLength(1);
  });

  const advanceTo = async (at: number) => {
    while (nowMs < at) {
      nowMs += 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
    }
  };
  const holdUpdate = () =>
    store.raiseNote({
      key: HUB_UPDATE_HELD_KEY,
      kind: "blocked",
      runId: null,
      seatId: null,
      repoId: null,
      text: "A new version of Mission Control is waiting.",
      at: nowMs,
    });
  const updateWakes = () => sendCalls.filter((c) => c.text.includes("Update waiting"));

  /** Auto-Update holds a range beyond the page and docs, as it does on each check. */
  const holdRange = (commits: string[]) =>
    createHeldUpdateNote(store, bus)({ commits, paths: ["apps/server/src/main.ts"] });

  it("does not wake FLIGHT for a held Update while a seat works, and wakes it once when the crew is idle", async () => {
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    busySeats = [{ seatId: "guido-1", state: "running" }];
    const heldAt = nowMs;
    holdUpdate();
    await advanceTo(heldAt + FLIGHT_BATCH_MS + 2 * FLIGHT_UPDATE_WAKE_MS);
    expect(updateWakes()).toHaveLength(0);
    // the seat stops: POST /api/update would now accept, so FLIGHT hears of it once
    busySeats = [];
    listener?.({ kind: "idle", seatId: "guido-1", runId: "r-guido", resumed: false });
    await advanceTo(nowMs + FLIGHT_BATCH_MS + FLIGHT_UPDATE_WAKE_MS);
    expect(updateWakes()).toHaveLength(1);
  });

  it("wakes FLIGHT once for a held Update when the crew is idle", async () => {
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    const heldAt = nowMs;
    holdUpdate();
    await advanceTo(heldAt + FLIGHT_UPDATE_WAKE_MS + 20_000);
    expect(updateWakes()).toHaveLength(1);
    // a second wake would come a debounce or a tick later: look past both
    await advanceTo(nowMs + FLIGHT_BATCH_MS + FLIGHT_UPDATE_WAKE_MS);
    expect(updateWakes()).toHaveLength(1);
  });

  it("keeps the first deadline when the waiting range grows before it", async () => {
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    const heldAt = nowMs;
    holdRange(["a1"]);
    await advanceTo(heldAt + 4 * MIN);
    // another commit joins the held range: the note is raised again, the wait goes on
    holdRange(["a1", "a2"]);
    await advanceTo(heldAt + FLIGHT_UPDATE_WAKE_MS + 20_000);
    expect(updateWakes()).toHaveLength(1);
  });

  it("does not wake FLIGHT again when the waiting range grows after its wake", async () => {
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    const heldAt = nowMs;
    holdRange(["a1"]);
    await advanceTo(heldAt + FLIGHT_UPDATE_WAKE_MS + 20_000);
    expect(updateWakes()).toHaveLength(1);
    holdRange(["a1", "a2"]);
    listener?.({ kind: "idle", seatId: "flight-1", runId: "r-flight", resumed: false });
    await advanceTo(nowMs + FLIGHT_BATCH_MS + FLIGHT_UPDATE_WAKE_MS);
    expect(updateWakes()).toHaveLength(1);
  });

  it("says how many starts the Update hold refused", async () => {
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    const heldAt = nowMs;
    holdUpdate();
    recordHeldStart(store, "mc#5");
    recordHeldStart(store, "mc#6");
    recordHeldStart(store, "mc#5");
    await advanceTo(heldAt + FLIGHT_UPDATE_WAKE_MS + 20_000);
    expect(updateWakes().map((c) => c.text.match(/Update waiting, \d+ starts? held/)?.[0])).toEqual(
      ["Update waiting, 2 starts held"],
    );
  });

  it("does not wake FLIGHT again for the same Update after a hub restart", async () => {
    liveCrew();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    const heldAt = nowMs;
    holdUpdate();
    await advanceTo(heldAt + FLIGHT_UPDATE_WAKE_MS + 20_000);
    expect(updateWakes()).toHaveLength(1);
    // the hub restarts: a fresh watch has no memory of the last wake's facts
    watch.stop();
    makeWatch();
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    listener?.({ kind: "idle", seatId: "flight-1", runId: "r-flight", resumed: false });
    await advanceTo(heldAt + FLIGHT_BATCH_MS + FLIGHT_UPDATE_WAKE_MS);
    expect(store.notes().some((n) => n.key === HUB_UPDATE_HELD_KEY)).toBe(true);
    expect(updateWakes()).toHaveLength(1);
    // the Update runs and a new one is held later: that one wakes FLIGHT again
    createHeldUpdateNote(store, bus)(null);
    const nextAt = nowMs;
    holdUpdate();
    await advanceTo(nextAt + FLIGHT_BATCH_MS + FLIGHT_UPDATE_WAKE_MS);
    expect(updateWakes()).toHaveLength(2);
  });
});

describe("the sweep's new checks hold back until their time", () => {
  beforeEach(() => {
    store.setSeatSession({ ...row("guido-1", null), updatedAt: nowMs });
    flightOnly();
  });
  const kinds = () =>
    flightState({ config, store, busy: [], now: nowMs }).signals.map((s) => s.kind);

  it("a stored signal of a kind the hub no longer raises is dropped, so it cannot wake FLIGHT", () => {
    store.setSetting(
      `${FLIGHT_SIGNALS_SETTING}:mc`,
      JSON.stringify({
        initialized: true,
        signals: {
          "idle_no_work:inco-1:1": {
            kind: "idle_no_work",
            key: "inco-1:1",
            since: nowMs,
            evidence: "promote work for it",
            toldAt: null,
          },
        },
      }),
    );
    expect(kinds()).not.toContain("idle_no_work");
    const saved = JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}");
    expect(Object.keys(saved.signals ?? {})).not.toContain("idle_no_work:inco-1:1");
  });

  it("a stored wait_over signal is dropped on read; the left-undecided note and the stored waits go when the watch starts", () => {
    store.setSetting(
      `${FLIGHT_SIGNALS_SETTING}:mc`,
      JSON.stringify({
        initialized: true,
        signals: {
          "wait_over:mc#9:1": {
            kind: "wait_over",
            key: "mc#9:1",
            since: nowMs,
            evidence: "look again",
            toldAt: null,
          },
        },
      }),
    );
    store.setSetting("flight.waits", JSON.stringify({ "mc#9": { on: "x", until: 1, at: 0 } }));
    store.raiseNote({
      key: "flight:left",
      kind: "blocked",
      runId: null,
      seatId: "flight-1",
      repoId: "mc",
      text: "left",
      at: nowMs,
    });
    expect(kinds()).not.toContain("wait_over");
    const saved = JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}");
    expect(Object.keys(saved.signals ?? {})).not.toContain("wait_over:mc#9:1");
    watch.start();
    expect(store.notes().some((n) => n.key === "flight:left")).toBe(false);
    expect(store.getSetting("flight.waits")).toBeNull();
  });

  it("an idle seat with startable work counts after 10 minutes, not before", () => {
    store.setSeatSession({ ...row("guido-1", null), updatedAt: T0 - 9 * MIN });
    store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
    store.replaceQueue("guido-1", [{ repoId: "mc", issue: 176 }]);
    expect(kinds()).not.toContain("idle_seat");
    nowMs += MIN;
    expect(kinds()).toContain("idle_seat");
  });

  it("a park counts after 15 minutes, not before", () => {
    store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
    store.upsertRun(run("r-park", "guido-1", { ticket: "mc#176" }));
    store.setRunLoop("r-park", {
      ...NEW_LOOP,
      phase: "parked",
      hold: { kind: "push", reason: "push stuck", ended: false, worktree: null, wake: false },
    });
    store.setSeatSession(row("guido-1", "r-park", "parked"));
    store.addLoopEvent("p", "r-park", "parked: push stuck", T0 - 14 * MIN);
    expect(kinds()).not.toContain("old_park");
    nowMs += 2 * MIN;
    expect(kinds()).toContain("old_park");
  });

  it("a controller request counts after 15 minutes, and an answer from CAPCOM ends it", () => {
    store.addFlightDecision({
      at: T0 - 14 * MIN,
      kind: "note",
      seatId: null,
      targetRunId: null,
      ref: null,
      questionId: null,
      about: `${FOR_THE_CONTROLLER} approve it`,
      decision: "asked",
      basis: "b",
    });
    expect(kinds()).not.toContain("controller_unanswered");
    nowMs += 2 * MIN;
    expect(kinds()).toContain("controller_unanswered");
    // once told, it stays only while the request is unanswered
    markFlightSignalsShown(store, flightState({ config, store, busy: [], now: nowMs }), nowMs);
    store.addComms({
      at: nowMs,
      from: COMMS_CAPCOM,
      to: "flight-1",
      ticket: null,
      text: "approved",
    });
    expect(kinds()).not.toContain("controller_unanswered");
  });

  it("an answer from the controller ends a controller request too", () => {
    store.addFlightDecision({
      at: T0 - 14 * MIN,
      kind: "note",
      seatId: null,
      targetRunId: null,
      ref: null,
      questionId: null,
      about: `${FOR_THE_CONTROLLER} approve it`,
      decision: "asked",
      basis: "b",
    });
    nowMs += 2 * MIN;
    expect(kinds()).toContain("controller_unanswered");
    store.addComms({
      at: nowMs,
      from: COMMS_CONTROLLER,
      senderKind: "controller",
      to: "flight-1",
      ticket: null,
      text: "approved",
    });
    expect(kinds()).not.toContain("controller_unanswered");
  });

  it("an ended run with no PR counts; one with a PR, or a missing report already told, does not", () => {
    store.upsertRun(
      run("r-nopr", "guido-1", {
        ticket: "mc#176",
        endedAt: T0,
        endedBy: "exit",
        status: "failed",
      }),
    );
    expect(kinds()).toContain("run_no_pr");
    store.upsertPullRequests("mc", [stored(7, { ticket: "mc#176" })], T0);
    expect(kinds()).not.toContain("run_no_pr");
  });
});

describe("routine pipeline steps stay in the digest (#1239)", () => {
  /** A tick past the minimum gap, so a wake that is due is not held back. */
  const tick = async () => {
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    vi.setSystemTime(nowMs);
    await watch.check();
  };
  const holdPr = (over: Partial<PullRequestView> = {}) => {
    store.upsertRun(run("r-pr", "guido-1", { ticket: "mc#176" }));
    store.setRunLoop("r-pr", { ...NEW_LOOP, prNumber: 7 });
    store.setSeatSession(row("guido-1", "r-pr"));
    store.upsertPullRequests(
      "mc",
      [stored(7, { ticket: "mc#176", isDraft: false, ...over })],
      nowMs,
    );
  };

  it("a ready PR with a queued merge wakes nothing until the stall rule fires, then once", async () => {
    flightOnly();
    holdPr({ ci: "passing" });
    store.raiseNote({
      key: "ready:r-pr",
      kind: "ready",
      runId: "r-pr",
      seatId: "guido-1",
      repoId: "mc",
      text: "mc#176 is ready to merge",
      at: nowMs,
    });
    await watch.check();
    expect(sendCalls).toEqual([]);
    nowMs += FLIGHT_MERGE_STALL_MS - MIN;
    await watch.check();
    expect(sendCalls).toEqual([]);
    nowMs += MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    const head = sendCalls[0]?.text.split("\n")[0] ?? "";
    expect(head).toContain("signals");
    const digest = JSON.parse(sendCalls[0]?.text.split("\n").at(-1) ?? "{}");
    expect(JSON.stringify(digest.signals.entries)).toContain("PR #7");
    await tick();
    expect(sendCalls).toHaveLength(1);
  });

  it("a park the engine clears alone is no wake; a ruling park is", async () => {
    flightOnly();
    holdPr();
    store.setRunLoop("r-pr", {
      ...NEW_LOOP,
      prNumber: 7,
      phase: "parked",
      hold: { kind: "push", reason: "push stuck", ended: false, worktree: null, wake: false },
    });
    store.setSeatSession(row("guido-1", "r-pr", "parked"));
    await watch.check();
    expect(sendCalls).toEqual([]);
    store.setRunLoop("r-pr", {
      ...NEW_LOOP,
      prNumber: 7,
      phase: "parked",
      hold: {
        kind: RULING_PARK,
        reason: "needs a ruling",
        ended: false,
        worktree: null,
        wake: false,
      },
    });
    await tick();
    expect(sendCalls).toHaveLength(1);
  });

  it("a question wakes FLIGHT within one tick", async () => {
    liveCrew();
    await watch.check();
    ask();
    await tick();
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text.split("\n")[0]).toContain("q (1)");
  });

  it("an item for FLIGHT wakes it within one tick", async () => {
    liveCrew();
    await watch.check();
    store.raiseNote({
      key: "blocked:r1:0",
      kind: "blocked",
      runId: null,
      seatId: "guido-1",
      repoId: "mc",
      text: "mc#7 parked",
      at: nowMs,
    });
    await tick();
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text.split("\n")[0]).toContain("items");
  });

  it("an awaiting-FLIGHT head wakes within the minimum gap and clears from the wake facts", async () => {
    liveCrew();
    holdPr({ ci: "passing" });
    ask();
    await watch.check();
    expect(sendCalls).toHaveLength(1);

    store.setRunLoop("r-pr", { ...NEW_LOOP, phase: "review", prNumber: 7, awaitingFlight: "head" });
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    await watch.check();

    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.text.split("\n")[0]).toContain("prs (1)");
    expect(wakeFacts(signalState())).toContain('"prs":["mc#176:7:false:open:head:"]');

    store.setRunLoop("r-pr", {
      ...NEW_LOOP,
      phase: "review",
      prNumber: 7,
      awaitingFlight: "new-head",
    });
    expect(wakeFacts(signalState())).not.toContain('"prs":["mc#176:7:false:open:head:"]');
    expect(wakeFacts(signalState())).toContain('"prs":["mc#176:7:false:open:new-head:"]');

    store.setRunLoop("r-pr", { ...NEW_LOOP, phase: "review", prNumber: 7, awaitingFlight: null });
    expect(wakeFacts(signalState())).not.toContain('"prs":["mc#176:7:false:open:new-head:"]');
  });

  it("a failed run wakes FLIGHT within one tick", async () => {
    liveCrew();
    await watch.check();
    store.upsertRun(
      run("r-nopr", "guido-1", {
        ticket: "mc#176",
        endedAt: nowMs,
        endedBy: "exit",
        status: "failed",
      }),
    );
    await tick();
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text.split("\n")[0]).toContain("signals");
  });

  it("a plain message from the operator wakes FLIGHT within the gap", async () => {
    flightOnly();
    store.setSeatSession(row("guido-1", null));
    ask("inco-1", "r-inco");
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    store.addComms({ at: nowMs, from: COMMS_CAPCOM, to: "flight-1", ticket: null, text: "hello" });
    nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.text.split("\n")[0]).toContain("operator");
  });

  it("wakes for an operator message in under a minute despite the ordinary wake gap", async () => {
    liveCrew();
    ask();
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs += 1;
    store.addComms({
      at: nowMs,
      from: COMMS_CAPCOM,
      to: "flight-1",
      ticket: null,
      text: "Please answer.",
    });
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    nowMs = T0 + 45_000;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.text.split("\n")[0]).toContain("operator");
  });

  it("a message from the controller wakes FLIGHT as the operator's does", async () => {
    flightOnly();
    store.setSeatSession(row("guido-1", null));
    ask("inco-1", "r-inco");
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    store.addComms({
      at: nowMs,
      from: COMMS_CONTROLLER,
      senderKind: "controller",
      to: "flight-1",
      ticket: null,
      text: "checked",
    });
    nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.text.split("\n")[0]).toContain("operator");
  });

  it("reading the operator's message does not wake FLIGHT a second time", async () => {
    flightOnly();
    const sent = store.addComms({
      at: nowMs,
      from: COMMS_CAPCOM,
      to: "flight-1",
      ticket: null,
      text: "hello",
    });
    nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
    store.markCommsInboxRead("flight-1", [String(sent?.id)]);
    // FLIGHT answered it, so nothing is owed
    store.addComms({
      at: nowMs,
      from: "flight-1",
      to: COMMS_CAPCOM,
      ticket: null,
      text: "hi",
      replyTo: sent?.id,
    });
    nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });

  it("wakes FLIGHT again for an operator message it read and did not answer, and lists it as owed", async () => {
    flightOnly();
    const sent = store.addComms({
      at: nowMs,
      from: COMMS_CAPCOM,
      to: "flight-1",
      ticket: null,
      text: "hello",
    });
    nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
    await watch.check();
    store.markCommsInboxRead("flight-1", [String(sent?.id)]);
    nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.text).toContain("owed (1)");
    expect(sendCalls[1]?.text).toContain('"owed":["1"]');
    // an owed message is no timer
    nowMs += HOUR + 1;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
    // FLIGHT reacts to it: nothing is owed any more, and nothing wakes it
    store.addCommsReaction("comms:1", "flight-1", "seen", undefined, nowMs);
    nowMs += HOUR + 1;
    await watch.check();
    expect(sendCalls).toHaveLength(2);
  });

  it("an acked Needs-you item is not listed for FLIGHT to triage again", () => {
    liveCrew();
    ask();
    const items = () => flightState({ config, store, busy: [], now: nowMs }).items;
    expect(items()).toHaveLength(1);
    store.ack([items()[0]?.key ?? ""], nowMs + 1);
    nowMs += 2;
    expect(items()).toHaveLength(0);
  });

  it("the hour re-wake fires for a fact left unhandled, not for a digest change", async () => {
    liveCrew();
    holdPr({ ci: "pending" });
    await watch.check();
    holdPr({ ci: "passing" });
    nowMs += HOUR + MIN;
    await tick();
    expect(sendCalls).toEqual([]);
    ask();
    await tick();
    expect(sendCalls).toHaveLength(1);
    nowMs += HOUR;
    await tick();
    expect(sendCalls).toHaveLength(2);
  });

  const pointedEntry = (): FlightLedgerEntry => ({
    kind: "watch",
    key: "w-pr",
    title: "w-pr",
    status: "active",
    next: null,
    owner: null,
    waitsOn: null,
    due: null,
    refs: [],
    priority: null,
    createdAt: nowMs,
    updatedAt: nowMs,
    outcome: null,
    basis: "ticket",
    pointers: [{ kind: "pr", target: "mc#7", changedAt: null, change: null, readAt: null }],
  });

  it("a start wake lists the moved pointers, stamps them read and records wake id 0", async () => {
    store.putFlightLedgerEntry("s1", pointedEntry(), 0);
    store.markFlightPointers("pr", "mc#7", "CI failing", nowMs);
    await watch.check();
    const start = JSON.parse(startCalls[0]?.first?.split("\n").at(-1) ?? "") as FlightWake;
    expect(start.moved).toEqual([
      { entry: "w-pr", kind: "pr", target: "mc#7", change: "CI failing", at: nowMs },
    ]);
    expect(store.movedFlightPointers("s1")).toEqual([]);
    expect(store.flightWakes(0)[0]?.wakeId).toBe("r-flight-1:0");
  });

  it("a sent wake lists the moved pointers, stamps them read and records its wake id", async () => {
    liveCrew();
    await watch.check();
    store.putFlightLedgerEntry("s1", pointedEntry(), 0);
    const markedAt = nowMs;
    store.markFlightPointers("pr", "mc#7", "merged", markedAt);
    ask();
    await tick();
    const sent = JSON.parse(sendCalls[0]?.text.split("\n").at(-1) ?? "") as FlightWake;
    expect(sent.moved).toEqual([
      { entry: "w-pr", kind: "pr", target: "mc#7", change: "merged", at: markedAt },
    ]);
    expect(store.movedFlightPointers("s1")).toEqual([]);
    expect(store.flightWakes(0).at(-1)?.wakeId).toBe("r-flight:1");
  });

  it("stores each wake's reasons on the run, and counts them per hour by reason", async () => {
    liveCrew();
    await watch.check();
    ask();
    await tick();
    expect(store.flightWakes(0)).toEqual([
      {
        runId: "r-flight",
        at: nowMs,
        reasons: ["q", "items"],
        wakeId: "r-flight:1",
      },
    ]);
    const view = flightView(config, store, nowMs + MIN);
    expect(view.wakeHistory?.byReason).toEqual([
      { reason: "items", n: 1 },
      { reason: "q", n: 1 },
    ]);
    const hours = view.wakeHistory?.perHour ?? [];
    expect(hours).toHaveLength(24);
    expect(hours.at(-1)).toEqual({ at: expect.any(Number), n: 1, byReason: { q: 1, items: 1 } });
  });

  it("writes no wake row for the hub's own routine work: a free seat, a Ready ticket, CI, a merge", async () => {
    flightOnly();
    store.setSeatSession(row("guido-1", null));
    await watch.check();
    store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
    await tick();
    holdPr({ ci: "pending" });
    await tick();
    holdPr({ ci: "passing" });
    await tick();
    holdPr({ ci: "passing", state: "merged", mergedAt: nowMs });
    await tick();
    // the seat sits idle for hours with open tickets: a log line, not a wake
    nowMs += 3 * HOUR;
    vi.setSystemTime(nowMs);
    await watch.check();
    expect(sendCalls).toEqual([]);
    expect(store.flightWakes(0)).toEqual([]);
  });

  it("writes a wake row for an operator message, a seat's question and a failure", async () => {
    liveCrew();
    store.addComms({
      at: nowMs,
      from: COMMS_CAPCOM,
      to: "flight-1",
      ticket: null,
      text: "status?",
    });
    await watch.check();
    expect(store.flightWakes(0).map((w) => w.reasons)).toEqual([["operator"]]);
    nowMs += FLIGHT_MIN_WAKE_GAP_MS;
    ask();
    await watch.check();
    expect(store.flightWakes(0).at(-1)?.reasons).toContain("q");
    nowMs += FLIGHT_BATCH_MS;
    holdPr();
    store.setRunLoop("r-pr", {
      ...NEW_LOOP,
      prNumber: 7,
      phase: "parked",
      hold: {
        kind: RULING_PARK,
        reason: "needs a ruling",
        ended: false,
        worktree: null,
        wake: false,
      },
    });
    store.setSeatSession(row("guido-1", "r-pr", "parked"));
    await watch.check();
    expect(store.flightWakes(0).at(-1)?.reasons).toContain("parked");
  });

  it("wakes FLIGHT at most twice an hour over a day of failures, and only for them", async () => {
    flightOnly();
    // one new failure every twenty minutes for a day, and routine churn between them
    for (let i = 0; i < 72; i++) {
      nowMs += 20 * MIN;
      vi.setSystemTime(nowMs);
      store.raiseNote({
        key: `blocked:r1:${i}`,
        kind: "blocked",
        runId: null,
        seatId: "guido-1",
        repoId: "mc",
        text: `mc#${i} parked`,
        at: nowMs,
      });
      await watch.check();
    }
    const wakes = store.flightWakes(0);
    expect(wakes.length).toBeGreaterThan(0);
    for (let h = 0; h < 24; h++) {
      const from = T0 + h * HOUR;
      expect(wakes.filter((w) => w.at >= from && w.at < from + HOUR).length).toBeLessThanOrEqual(2);
    }
  }, 60_000);
});

describe("what wakes FLIGHT for an item", () => {
  it("lists an item as new until FLIGHT has been shown it", () => {
    liveCrew();
    ask();
    const read = () => flightState({ config, store, busy: [], now: T0 });
    const first = read();
    expect(first.items).toHaveLength(1);
    expect(first.wake?.fresh).toEqual(first.items.map((x) => x.key));
    expect(JSON.parse(wakeFacts(first)).items).toHaveLength(1);
    markItemsShown(store, first);
    const second = read();
    expect(second.items).toHaveLength(1);
    expect(second.wake?.fresh).toEqual([]);
    expect(JSON.parse(wakeFacts(second)).items).toEqual([]);
    expect(wakeFacts(second)).toBe(deliveredFacts(first));
  });

  it("lists a seen item again when its text changes, and forgets it once it is gone", () => {
    liveCrew();
    ask();
    const read = () => flightState({ config, store, busy: [], now: T0 });
    const state = read();
    markItemsShown(store, {
      ...state,
      items: state.items.map((x) => ({ ...x, text: "Which repo?" })),
    });
    expect(read().wake?.fresh).toHaveLength(1);
    markItemsShown(store, { ...state, items: [] });
    markItemsShown(store, read());
    expect(read().wake?.fresh).toEqual([]);
  });

  it("counts the wakes that led to no decision within four minutes", () => {
    store.addFlightWake("r-flight", T0, ["items"]);
    store.addFlightWake("r-flight", T0 + 10 * MIN, ["free"]);
    store.addFlightWake("r-flight", T0 + 20 * MIN, ["q"]);
    store.addFlightDecision({
      at: T0 + 2 * MIN,
      kind: "answer",
      seatId: null,
      targetRunId: null,
      ref: null,
      questionId: null,
      about: "a",
      decision: "d",
      basis: "b",
    });
    store.addFlightDecision({
      at: T0 + 20 * MIN + 5 * MIN,
      kind: "answer",
      seatId: null,
      targetRunId: null,
      ref: null,
      questionId: null,
      about: "a",
      decision: "d",
      basis: "b",
    });
    expect(flightWakeHistory(store, T0 + 30 * MIN)).toMatchObject({ total: 3, idle: 2 });
  });
});

it("does not rearm triage or wake a seat when stopped during author refresh", async () => {
  let finishRefresh!: () => void;
  let entered!: () => void;
  const refreshing = new Promise<void>((resolve) => {
    finishRefresh = resolve;
  });
  const startedRefresh = new Promise<void>((resolve) => {
    entered = resolve;
  });
  makeWatch({
    refreshAuthors: () => {
      entered();
      return refreshing;
    },
  });
  liveCrew();
  ask();
  const checking = watch.check();
  await startedRefresh;
  watch.stop();
  finishRefresh();
  await checking;
  expect(vi.getTimerCount()).toBe(0);
  expect(emitted).toEqual([]);
  expect(sendCalls).toEqual([]);
  expect(startCalls).toEqual([]);
  nowMs += FLIGHT_IDLE_MS;
  await vi.advanceTimersByTimeAsync(FLIGHT_IDLE_MS);
  expect(emitted).toEqual([]);
  expect(sendCalls).toEqual([]);
});

it("wakes once for a new or revoked order and retries a failed delivery without an unchanged-order loop", async () => {
  await watch.check();
  facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
  nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
  const order = store.instructions.create(
    null,
    { kind: "text", text: "QA first" },
    "operator",
    nowMs,
  ).entry;
  sendFails = true;
  await watch.check();
  expect(sendCalls).toHaveLength(1);
  sendFails = false;
  nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
  await watch.check();
  expect(sendCalls).toHaveLength(2);
  facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
  nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
  await watch.check();
  expect(sendCalls).toHaveLength(2);
  store.instructions.revoke(order.id, null, "operator", nowMs);
  await watch.check();
  expect(sendCalls).toHaveLength(3);
  facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
  nowMs += FLIGHT_MIN_WAKE_GAP_MS + 1;
  await watch.check();
  expect(sendCalls).toHaveLength(3);
});

describe("a free seat with open tickets and an empty Ready (#1451)", () => {
  const areas = { "area:server": ["apps/server/**"], "area:web": ["apps/web/**"] };
  const card = (n: number, status: string, labels: string[] = ["area:server"]): BoardItem => ({
    repoId: "mc",
    issueNumber: n,
    title: `Ticket ${n}`,
    status,
    state: "planned",
    labels,
    priority: null,
    updatedAt: T0,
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
    createdAt: T0 - n,
    itemId: `I${n}`,
    projectId: "P1",
  });
  const read = (at: number) => flightState({ config, store, busy: [], now: at, areas });
  /** The seats idle past 10 minutes, each with the start of its spell. */
  const idleFact = (at: number) => idleLong(read(at).wake?.idle).map((x) => `${x.id}:${x.since}`);
  /** The hub's tick notes the state, as the watcher does each time it looks. */
  const tick = (at: number) => trackIdleSeat(store, read(at), at);
  const GAP = FLIGHT_IDLE_MS;

  beforeEach(() => {
    store.replaceBoard("mc", [card(1, "Backlog"), card(2, ""), card(3, "Refinement")]);
  });

  it("names the idle seat once it has stood 10 minutes, as one fact for the whole spell", () => {
    tick(T0);
    expect(idleFact(T0)).toEqual([]);
    expect(idleFact(T0 + GAP - 1)).toEqual([]);
    expect(idleFact(T0 + GAP)).toEqual([`guido-1:${T0}`]);
    // later periods of the same spell are the same fact; a crew still idle is told again by `idleAgain`
    expect(idleFact(T0 + GAP + FLIGHT_IDLE_SEAT_WAKE_MS - 1)).toEqual([`guido-1:${T0}`]);
    expect(idleFact(T0 + GAP + FLIGHT_IDLE_SEAT_WAKE_MS)).toEqual([`guido-1:${T0}`]);
    expect(idleFact(T0 + 5 * HOUR)).toEqual([`guido-1:${T0}`]);
  });

  it("a seat whose account is at its stop line does not ask FLIGHT again: nothing can start on it", () => {
    const told = { at: T0 + GAP, repeats: 0 };
    tick(T0);
    store.setSetting(
      "flight.idle-seat",
      JSON.stringify({ seats: { "guido-1": T0 }, delivered: [`guido-1:${T0}`], told }),
    );
    const due = T0 + GAP + FLIGHT_IDLE_SEAT_AGAIN_MS;
    expect(read(due).wake?.idle).toMatchObject({ againAt: due, again: `again:${told.at}` });
    store.addUsage({
      accountId: "claude-main",
      window: "5h",
      at: due - 1000,
      pct: 95,
      resetAt: due + 10 * HOUR,
      source: "test",
    });
    // still listed as idle, with its spell kept, but no repeat
    expect(read(due).wake?.idle).toMatchObject({ againAt: null, again: null });
    expect(idleFact(due)).toEqual([`guido-1:${T0}`]);
  });

  it("starts the wait for a spell an older hub delivered, so the repeat comes after an Update", () => {
    tick(T0);
    store.setSetting(
      "flight.idle-seat",
      JSON.stringify({ seats: { "guido-1": T0 }, delivered: [`guido-1:${T0}`] }),
    );
    const at = T0 + 10 * HOUR;
    expect(read(at).wake?.idle?.againAt).toBeNull();
    tick(at);
    expect(read(at).wake?.idle).toMatchObject({ againAt: at + FLIGHT_IDLE_SEAT_AGAIN_MS });
    expect(read(at + FLIGHT_IDLE_SEAT_AGAIN_MS).wake?.idle?.again).toBe(`again:${at}`);
  });

  it("under a slow pace a seat the pace holds is no fit and wakes no one; a ticket it names is", () => {
    store.setSetting(
      PACE_SETTING,
      JSON.stringify({
        on: true,
        until: T0 + 10 * GAP,
        since: T0 - 1,
        labels: ["bug"],
        maxStarts: 2,
        note: "weekend",
      }),
    );
    store.replaceBoard("mc", [card(4, "Ready")]);
    tick(T0);
    const held = read(T0 + GAP);
    expect(held.pace).toMatchObject({ note: "weekend", startsLeft: 2 });
    expect(held.wake?.fit["guido-1"]).toEqual([]);
    expect(held.wake?.idle).toBeUndefined();
    store.replaceBoard("mc", [card(4, "Ready"), card(5, "Ready", ["area:server", "bug"])]);
    expect(read(T0 + GAP).wake?.fit["guido-1"]).toEqual(["mc#5"]);
  });

  it("counts a ticket with no board status as work to triage, and says so", () => {
    tick(T0);
    const state = read(T0 + GAP);
    expect(state.wake?.idle?.seats.map((x) => x.id)).toEqual(["guido-1"]);
    expect(state.wake?.idle?.untriaged).toEqual(["mc#2"]);
    expect(state.wake?.idle?.open).toEqual(["mc#1", "mc#2", "mc#3"]);
    expect(wakeSummary(state)).toContain("1 with no board status to triage");
    expect(wakeSummary(state)).toContain("longest 10 min");
    // the hub takes the next ticket itself: an idle seat is a log line, not work for FLIGHT
    expect(pending(state)).toBe(false);
  });

  it("ends when no ticket is open, and the clock restarts", () => {
    tick(T0);
    expect(idleFact(T0 + GAP)).toHaveLength(1);
    store.replaceBoard("mc", []);
    tick(T0 + GAP);
    store.replaceBoard("mc", [card(1, "Backlog")]);
    // the clock restarted when the condition lapsed
    expect(idleFact(T0 + GAP + 1)).toEqual([]);
  });

  it("ignores tickets that are only in another seat's area", () => {
    live("guido-1", "r-guido");
    tick(T0);
    // inco-1 is free too, but owns apps/web/**: the server tickets are not near it
    expect(idleFact(T0 + GAP)).toEqual([]);
    store.replaceBoard("mc", [card(1, "Backlog", ["area:web"])]);
    tick(T0);
    expect(idleFact(T0 + GAP)).toEqual([`inco-1:${T0}`]);
  });

  it("times each seat on its own: a seat freed late has no inherited idle time", () => {
    // a ticket with no area label is near every seat
    store.replaceBoard("mc", [card(1, "Backlog", [])]);
    live("inco-1", "r-inco");
    tick(T0);
    const at41 = T0 + 41 * MIN;
    tick(at41);
    // inco-1's run ends at minute 41 and its seat is free from then
    store.upsertRun(run("r-inco", "inco-1", { endedAt: at41, status: "ok" }));
    store.setSeatSession(row("inco-1", null));
    expect(idleFact(at41)).toEqual([`guido-1:${T0}`]);
    tick(at41);
    expect(idleFact(at41 + 9 * MIN)).toEqual([`guido-1:${T0}`]);
    expect(idleFact(at41 + GAP)).toEqual([`guido-1:${T0}`, `inco-1:${at41}`]);
    expect(read(at41 + GAP).wake?.idle?.seats.map((x) => [x.id, x.ms])).toEqual([
      ["guido-1", at41 + GAP - T0],
      ["inco-1", GAP],
    ]);
  });

  it("counts every open ticket, not the 30 the digest lists", () => {
    const many = Array.from({ length: 40 }, (_, n) => card(n + 1, n < 9 ? "" : "Backlog"));
    store.replaceBoard("mc", many);
    tick(T0);
    const idle = read(T0 + GAP).wake?.idle;
    expect(idle?.open).toHaveLength(40);
    expect(idle?.untriaged).toHaveLength(9);
    expect(read(T0 + GAP).tickets).toHaveLength(30);
    expect(wakeSummary(read(T0 + GAP))).toContain("40 open tickets (9 with no board status");
  });

  it("puts every open idle ticket in the wake beyond the normal digest cap", async () => {
    // one card by a collaborator, the rest by no known author
    const writer = async () => ({ code: 0, stdout: '{"permission":"write"}', stderr: "" });
    expect(await collaborator(store, writer, "/", "o/mc", "friend", T0)).toBe(true);
    store.replaceBoard(
      "mc",
      Array.from({ length: 40 }, (_, n) =>
        n === 39 ? { ...card(n + 1, "Backlog"), author: "friend" } : card(n + 1, "Backlog"),
      ),
    );
    tick(T0);
    const digest = flightWake(read(T0 + FLIGHT_IDLE_SEAT_WAKE_MS)).digest;
    expect(digest.idleTickets).toEqual(
      expect.arrayContaining(["mc#1 [untrusted] Ticket 1", "mc#40 Ticket 40"]),
    );
    expect(digest.idleTickets).toHaveLength(40);
  });

  it("names a web seat whose only ticket is past the digest's 30", () => {
    const server = Array.from({ length: 31 }, (_, n) => card(n + 1, "Backlog"));
    const web = { ...card(90, "Backlog", ["area:web"]), createdAt: T0 + 1000 };
    store.replaceBoard("mc", [...server, web]);
    live("guido-1", "r-guido");
    tick(T0);
    expect(idleFact(T0 + GAP)).toEqual([`inco-1:${T0}`]);
  });

  it("the wake line tells FLIGHT to follow the working list, allows an idle seat, and never says to wait on the operator or start a session", () => {
    tick(T0);
    const state = read(T0 + GAP);
    const line = wakeLine(state, state, ["idle guido-1:0"]);
    expect(line).toContain("guido-1");
    expect(line).toMatch(/working list/);
    expect(line).toMatch(/leave the seat idle/);
    expect(line).toMatch(
      /do not promote work the working list sets aside, file a ticket or log a wait/,
    );
    expect(line).toMatch(/money, direction, irreversible/);
    expect(line).not.toMatch(/(start|open) (a|the|your) (new )?(controller |claude )?session/i);
    expect(line).not.toMatch(/controller session/i);
  });

  describe("the watcher", () => {
    let logged: string[];
    /** When the first idle wake reaches FLIGHT: the spell's first 30 minutes are over. */
    const T1 = T0 + FLIGHT_IDLE_SEAT_WAKE_MS;
    beforeEach(() => {
      logged = [];
      watch.stop();
      makeWatch({ log: (line: string) => void logged.push(line) });
      flightOnly();
    });

    it("wakes once per idle spell with the idle seat and open tickets, and shows when it tells FLIGHT again", async () => {
      await watch.check();
      nowMs = T1;
      await watch.check();
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]?.text).toContain("guido-1");
      expect(sendCalls[0]?.text).toContain("Ticket 1");
      expect(sendCalls[0]?.text).toContain("Ticket 2");
      expect(sendCalls[0]?.text).toContain("Ticket 3");

      // the same spell says nothing more until FLIGHT_IDLE_SEAT_AGAIN_MS after FLIGHT was told
      nowMs = T1 + FLIGHT_IDLE_SEAT_AGAIN_MS - 40 * MIN;
      await watch.check();
      expect(sendCalls).toHaveLength(1);
      expect(logged.some((l) => l.includes("seat idle"))).toBe(true);
      expect(flightView(config, store, nowMs, () => true).wake?.nextWakeAt).toBe(
        T1 + FLIGHT_IDLE_SEAT_AGAIN_MS,
      );

      live("guido-1", "r-guido");
      await watch.check();
      nowMs += MIN;
      store.upsertRun(run("r-guido", "guido-1", { endedAt: nowMs, status: "ok" }));
      store.setSeatSession(row("guido-1", null));
      await watch.check();
      nowMs += FLIGHT_IDLE_SEAT_WAKE_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(2);
    });

    it("tells FLIGHT again of a crew still idle after 2 hours, then 4, then every 8 (24 November: 10 idle hours)", async () => {
      // other reasons (the daily retrospective) wake FLIGHT over these hours too: count the repeat's own
      const again = () => sendCalls.filter((c) => c.text.includes("idleAgain (1)"));
      const told = () =>
        (JSON.parse(store.getSetting("flight.idle-seat") ?? "{}") as { told: { at: number } }).told
          .at;
      await watch.check();
      nowMs = T1;
      await watch.check();
      expect(sendCalls).toHaveLength(1);

      nowMs = T1 + FLIGHT_IDLE_SEAT_AGAIN_MS - MIN;
      await watch.check();
      expect(sendCalls).toHaveLength(1);
      nowMs += MIN;
      await watch.check();
      expect(sendCalls).toHaveLength(2);
      expect(sendCalls[1]?.text).toContain("idleAgain (1)");
      expect(sendCalls[1]?.text).toContain("2 seats idle in mc, longest 150 min");
      expect(sendCalls[1]?.text).toContain("A free seat has stood idle while tickets are open");
      expect(sendCalls[1]?.text).toContain(IDLE_SEAT_AGAIN_ASK);
      expect(sendCalls[0]?.text).not.toContain(IDLE_SEAT_AGAIN_ASK);

      // the wait doubles: nothing two hours later, one wake four hours later
      nowMs += FLIGHT_IDLE_SEAT_AGAIN_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(2);
      nowMs += FLIGHT_IDLE_SEAT_AGAIN_MS;
      await watch.check();
      expect(again()).toHaveLength(2);

      // then eight hours after it was last told, and it stays at eight
      for (const n of [3, 4]) {
        nowMs = told() + FLIGHT_IDLE_SEAT_AGAIN_MAX_MS - MIN;
        await watch.check();
        expect(again()).toHaveLength(n - 1);
        nowMs = told() + FLIGHT_IDLE_SEAT_AGAIN_MAX_MS;
        await watch.check();
        expect(again()).toHaveLength(n);
      }

      // a hub restart does not repeat the wake, and the stored record has not grown
      watch.stop();
      makeWatch({ log: (line: string) => void logged.push(line) });
      await watch.check();
      nowMs += FLIGHT_BATCH_MS;
      await watch.check();
      expect(again()).toHaveLength(4);
      expect(JSON.parse(store.getSetting("flight.idle-seat") ?? "{}").delivered).toHaveLength(2);
    });

    it("puts the wait back to two hours when a seat's new spell is shown", async () => {
      const told = () =>
        (
          JSON.parse(store.getSetting("flight.idle-seat") ?? "{}") as {
            told: { at: number; repeats: number };
          }
        ).told;
      await watch.check();
      nowMs = T1;
      await watch.check();
      nowMs = T1 + FLIGHT_IDLE_SEAT_AGAIN_MS;
      await watch.check();
      expect(told().repeats).toBe(1);
      // the repeat is delivered: the next one is four hours on, not "now"
      await watch.check();
      expect(flightView(config, store, nowMs, () => true).wake?.nextWakeAt).toBe(
        nowMs + 2 * FLIGHT_IDLE_SEAT_AGAIN_MS,
      );

      // one seat works for a minute, then idles again: its new spell is a new stall
      live("guido-1", "r-guido");
      await watch.check();
      nowMs += MIN;
      store.upsertRun(run("r-guido", "guido-1", { endedAt: nowMs, status: "ok" }));
      store.setSeatSession(row("guido-1", null));
      await watch.check();
      nowMs += FLIGHT_IDLE_SEAT_WAKE_MS;
      await watch.check();
      expect(sendCalls.at(-1)?.text).toContain("idle (");
      expect(told()).toEqual({ at: nowMs, repeats: 0 });
    });

    it("does not bring the repeat forward when the longest-idle seat starts work", async () => {
      await watch.check();
      nowMs = T1;
      await watch.check();
      nowMs = T1 + FLIGHT_IDLE_SEAT_AGAIN_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(2);

      // FLIGHT starts one seat; the other still idles
      live("guido-1", "r-guido");
      nowMs += FLIGHT_BATCH_MS;
      await watch.check();
      nowMs += FLIGHT_IDLE_SEAT_AGAIN_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(2);
      nowMs = T1 + 3 * FLIGHT_IDLE_SEAT_AGAIN_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(3);
    });

    it("counts the wait from any wake that showed the idle crew, not only its own", async () => {
      await watch.check();
      nowMs = T1;
      await watch.check();
      expect(sendCalls).toHaveLength(1);

      // a question wakes FLIGHT five minutes before the repeat is due; that wake names the idle seats
      nowMs = T1 + FLIGHT_IDLE_SEAT_AGAIN_MS - 5 * MIN;
      ask("guido-1", "r-guido", nowMs);
      await watch.check();
      expect(sendCalls).toHaveLength(2);
      expect(sendCalls[1]?.text).toContain("idle");

      // the repeat is not due two hours after the first idle wake: the later wake restarted the wait
      const again = () => sendCalls.filter((c) => c.text.includes("idleAgain"));
      const told = () =>
        (JSON.parse(store.getSetting("flight.idle-seat") ?? "{}") as { told: { at: number } }).told
          .at;
      nowMs += FLIGHT_BATCH_MS + 5 * MIN;
      await watch.check();
      expect(again()).toEqual([]);
      const last = told();
      expect(last).toBeGreaterThan(T1);
      nowMs = last + FLIGHT_IDLE_SEAT_AGAIN_MS - MIN;
      await watch.check();
      expect(again()).toEqual([]);
      nowMs += MIN;
      await watch.check();
      expect(again()).toHaveLength(1);
    });

    it("waits the normal gap before waking FLIGHT for an idle spell", async () => {
      await watch.check();
      nowMs = T0 + FLIGHT_IDLE_SEAT_WAKE_MS - MIN;
      ask("guido-1", "r-guido", nowMs);
      await watch.check();
      expect(sendCalls).toHaveLength(1);

      nowMs += MIN;
      await watch.check();
      expect(sendCalls).toHaveLength(1);
      expect(flightView(config, store, nowMs, () => true).wake?.nextWakeAt).toBe(
        T0 + 2 * FLIGHT_IDLE_SEAT_WAKE_MS - MIN,
      );

      nowMs += FLIGHT_BATCH_MS - MIN;
      await watch.check();
      expect(sendCalls).toHaveLength(2);
    });

    it("does not re-wake a delivered idle spell after a hub restart", async () => {
      await watch.check();
      nowMs += FLIGHT_IDLE_SEAT_WAKE_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(1);

      watch.stop();
      makeWatch({ log: (line: string) => void logged.push(line) });
      await watch.check();
      nowMs += FLIGHT_BATCH_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(1);

      live("guido-1", "r-guido");
      await watch.check();
      nowMs += MIN;
      store.upsertRun(run("r-guido", "guido-1", { endedAt: nowMs, status: "ok" }));
      store.setSeatSession(row("guido-1", null));
      await watch.check();
      nowMs += FLIGHT_IDLE_SEAT_WAKE_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(2);
    });

    it("retries an undelivered idle spell after a hub restart", async () => {
      await watch.check();
      sendFails = true;
      nowMs += FLIGHT_IDLE_SEAT_WAKE_MS;
      await watch.check();
      expect(sendCalls).toHaveLength(1);

      watch.stop();
      makeWatch({ log: (line: string) => void logged.push(line) });
      sendFails = false;
      await watch.check();
      expect(sendCalls).toHaveLength(2);
    });

    it("times and logs the idle hours while FLIGHT is rate limited", async () => {
      facts = { inTurn: false, resumedAt: null, rateLimitedUntil: T0 + 10 * 60 * MIN };
      await watch.check();
      expect(store.getSetting("flight.idle-seat")).toContain("guido-1");
      nowMs = T0 + 31 * MIN;
      await watch.check();
      nowMs = T0 + 61 * MIN;
      await watch.check();
      const idle = logged.filter((l) => l.includes("seat idle"));
      expect(idle).toHaveLength(2);
      expect(idle[1]).toContain("61 min");
      expect(sendCalls).toEqual([]);
    });

    it("logs each period over 30 minutes: how long, and why", async () => {
      await watch.check();
      nowMs = T0 + FLIGHT_IDLE_SEAT_WAKE_MS + MIN;
      await watch.check();
      const idle = logged.filter((l) => l.includes("seat idle"));
      expect(idle).toHaveLength(1);
      expect(idle[0]).toContain("guido-1");
      expect(idle[0]).toContain("31 min");
      expect(idle[0]).toContain("3 open tickets");
      expect(idle[0]).toContain("no Ready ticket");
      await watch.check();
      expect(logged.filter((l) => l.includes("seat idle"))).toHaveLength(1);
      nowMs += FLIGHT_IDLE_SEAT_WAKE_MS;
      await watch.check();
      const later = logged.filter((l) => l.includes("seat idle"));
      expect(later).toHaveLength(2);
      expect(later[1]).toContain("61 min");
    });
  });
});

describe("an idle seat in another repo's crew session (#2418)", () => {
  const areas = { "area:backend": ["app/**"], "area:frontend": ["web/**"] };
  const card = (n: number, status: string, labels = ["area:backend"]): BoardItem => ({
    repoId: "eb",
    issueNumber: n,
    title: `eBull ticket ${n}`,
    status,
    state: "planned",
    labels,
    priority: null,
    updatedAt: T0,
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
    createdAt: T0 - n,
    itemId: `E${n}`,
    projectId: "P2",
  });
  const read = (at: number) =>
    flightState({ config: multi, store, busy: [], now: at, crewAreas: { eb: areas } });

  beforeEach(() => {
    // mc's own board is empty: only the eBull seat has work near it
    store.replaceBoard("mc", []);
    store.replaceBoard("eb", [
      card(5, "Ready"),
      card(6, "Backlog"),
      card(7, "Ready", ["area:frontend"]),
    ]);
  });

  it("times the eBull seat, names its repo, and makes it a wake fact", () => {
    trackIdleSeat(store, read(T0), T0);
    const state = read(T0 + FLIGHT_IDLE_SEAT_WAKE_MS);
    expect(state.wake?.idle).toMatchObject({
      seats: [{ id: "guido-eb", repo: "eb", since: T0, ms: FLIGHT_IDLE_SEAT_WAKE_MS }],
      open: ["eb#5", "eb#6"],
      ready: ["eb#5"],
    });
    expect(JSON.parse(wakeFacts(state)).idle).toEqual([`guido-eb:${T0}`]);
    expect(wakeSummary(state)).toContain("1 seat idle in eb, longest 30 min");
  });

  it("the watcher logs the eBull seat with its repo and wakes FLIGHT for it", async () => {
    const logged: string[] = [];
    watch.stop();
    makeWatch({
      config: multi,
      log: (line: string) => void logged.push(line),
      areas: async (repoId) => (repoId === "eb" ? areas : undefined),
    });
    flightOnly();
    await watch.check();
    nowMs = T0 + FLIGHT_IDLE_SEAT_WAKE_MS;
    await watch.check();
    expect(logged.filter((l) => l.includes("seat idle"))).toEqual([
      "flight watch: seat idle: guido-eb (eb) 30 min with 2 open tickets; why: Ready eb#5 not started",
    ]);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.text).toContain(`guido-eb:${T0}`);
    expect(sendCalls[0]?.text).toContain("in eb");
    expect(sendCalls[0]?.text).toContain("eb#6 [untrusted] eBull ticket 6");
  });
});

describe("question fact watch (#1532)", () => {
  const card = (closed = false): BoardItem => ({
    repoId: "mc",
    issueNumber: 7,
    title: "Ticket 7",
    status: "In progress",
    state: "in progress",
    labels: [],
    priority: null,
    updatedAt: closed ? T0 + 1 : T0,
    url: "u",
    stage: null,
    owner: null,
    parent: null,
    subIssues: null,
    blockedBy: [],
    milestone: null,
    size: null,
    closed,
    prioritySource: null,
    createdAt: T0 - 7,
    itemId: "I7",
    projectId: "P1",
  });
  const pr9 = (headSha: string, at: number): PullRequestView => ({
    repoId: "mc",
    number: 9,
    title: "PR 9",
    url: "u",
    branch: "mc/7",
    ticket: "mc#7",
    state: "open",
    isDraft: false,
    review: null,
    ci: "passing",
    createdAt: T0,
    updatedAt: at,
    mergedAt: null,
    headSha,
    mergeable: "MERGEABLE",
  });
  const changed = () =>
    flightState({ config, store, busy: [], now: nowMs }).signals.filter(
      (s) => s.kind === "question_changed",
    );

  it("wakes FLIGHT once per change, never without one", async () => {
    live("flight-1", "r-flight");
    store.upsertRun(
      run("r-guido", "guido-1", { ticket: "mc#7", loop: { ...NEW_LOOP, prNumber: 9 } }),
    );
    store.setSeatSession(row("guido-1", "r-guido"));
    store.replaceBoard("mc", [card()]);
    store.upsertPullRequests("mc", [pr9("a", T0)], T0);
    const id = ask("guido-1", "r-guido", T0);
    store.addBrief({
      key: `ask:${id}`,
      for: "operator",
      by: "flight",
      ask: "Which lane?",
      assessment: "a",
      context: "The crew asked a question and waits for your answer.",
      recommendation: "Lane 2",
      options: [],
      basis: "b",
      at: T0 + 1,
    });
    store.passQuestion(id, T0 + 1);
    // first sight records, then nothing changes: no reason, however often it is read
    nowMs = T0 + MIN;
    expect(changed()).toEqual([]);
    nowMs = T0 + 2 * MIN;
    expect(changed()).toEqual([]);
    // a new head is one change: exactly one untold reason, and it stays one
    store.upsertPullRequests("mc", [pr9("b", nowMs)], nowMs);
    nowMs += MIN;
    const first = changed();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      told: false,
      key: `ask:${id}@${T0}:ticket=open;pr=open:b;run=live`,
      evidence: `ask:${id}: ticket=open;pr=open:a;run=live → ticket=open;pr=open:b;run=live`,
    });
    nowMs += MIN;
    expect(changed()).toHaveLength(1);
    // the ticket closes: a change that closes the question raises nothing until the hub closes it
    const before = changed().length;
    store.replaceBoard("mc", [card(true)]);
    nowMs += MIN;
    expect(changed()).toHaveLength(before);
    expect(await closeSettledQuestions({ config, store, now: nowMs })).toBe(1);
    nowMs += MIN;
    const after = changed();
    expect(after).toHaveLength(before + 1);
    expect(after.filter((s) => s.key.endsWith(":closed"))).toHaveLength(1);
    nowMs += MIN;
    expect(changed()).toHaveLength(before + 1);
  });
});

describe("FLIGHT's mode", () => {
  it.each(["watch", "on-call"] as const)(
    "outside crew mode only an operator message wakes FLIGHT (%s)",
    async (mode) => {
      store.setSetting(FLIGHT_MODE_SETTING, mode);
      liveCrew();
      await watch.check();
      const tick = async () => {
        nowMs += 5 * MIN;
        vi.setSystemTime(nowMs);
        await watch.check();
      };
      ask();
      await tick();
      recordSeatCall(store, "mc", { seat: "guido-1", reason: "blocked", ref: "mc#7", at: nowMs });
      await tick();
      idleCrew();
      store.setSeatSession({ ...row("guido-1", null), updatedAt: nowMs - FLIGHT_IDLE_MS });
      await tick();
      store.replaceBoard("mc", [triageCard({ status: "Ready" })]);
      while (nowMs < T0 + HOUR) await tick();
      expect(sendCalls).toEqual([]);
      expect(startCalls).toEqual([]);

      store.addComms({ at: nowMs, from: COMMS_CAPCOM, to: "flight-1", ticket: null, text: "Hi" });
      await tick();
      await tick();
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]?.text).toContain("operator");
    },
  );

  it("outside crew mode an operator message alone starts a FLIGHT that is not running", async () => {
    store.setSetting(FLIGHT_MODE_SETTING, "on-call");
    ask();
    await watch.check();
    expect(startCalls).toEqual([]);
    store.addComms({ at: nowMs, from: COMMS_CAPCOM, to: "flight-1", ticket: null, text: "Hi" });
    await watch.check();
    expect(startCalls.map((c) => c.seatId)).toEqual(["flight-1"]);
  });

  it("crew mode wakes FLIGHT for a seat's question as before", async () => {
    liveCrew();
    await watch.check();
    ask();
    nowMs += 5 * MIN;
    await watch.check();
    expect(sendCalls).toHaveLength(1);
  });
});

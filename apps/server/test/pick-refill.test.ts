import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BoardItem,
  DEFAULT_REPO_RULES,
  FLIGHT_PICK_EMPTY_PROMOTE_MS,
  FLIGHT_PICK_EMPTY_WAKE_MS,
  FLIGHT_SIGNALS_SETTING,
  FLIGHT_STUCK_IN_PROGRESS_MS,
  type RepoRules,
  WAITING_OPERATOR_LABEL,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CcConfig, CrewSeatConfig } from "../src/config.ts";
import { createPickRefill } from "../src/flight/pick-refill.ts";
import { Store } from "../src/store.ts";

const T0 = Date.parse("2026-12-06T12:00:00Z");
const MIN = 60_000;
const seat = (id: string, role: string, area: string[] = []): CrewSeatConfig => ({
  id,
  role,
  accountId: "a",
  model: "opus",
  area,
});
const config: CcConfig = {
  operator: { id: "op", timezone: "Europe/London" },
  accounts: [{ id: "a", vendor: "claude", alertAt: 80, stopAt: 95 }],
  repos: [{ id: "mc", github: "o/mc", project: 1, statusMap: {}, autonomy: "merge" }],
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
          seat("guido-1", "GUIDO", ["apps/server/**"]),
          seat("inco-1", "INCO", ["apps/web/**"]),
        ],
      },
    ],
  },
};
const rules: RepoRules = {
  ...DEFAULT_REPO_RULES,
  promoteBacklog: true,
  needs: [],
  areas: { "area:server": ["apps/server/**"], "area:web": ["apps/web/**"] },
};

let dir: string;
let store: Store;
let nowMs: number;
let moves: { issue: number; column: string }[];
let attention: number;
let current: RepoRules;
let enabled: boolean;

const card = (n: number, status: string, over: Partial<BoardItem> = {}): BoardItem => ({
  repoId: "mc",
  issueNumber: n,
  title: `Ticket ${n}`,
  status,
  state: "planned",
  labels: ["area:server"],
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
  createdAt: T0 - 1000 + n,
  itemId: `I${n}`,
  projectId: "P1",
  ...over,
});
const make = () =>
  createPickRefill({
    config,
    store,
    enabled: () => enabled,
    rules: async () => current,
    fetchBody: async () => "## Done when\n- x",
    board: {
      move: async (m) => {
        moves.push({ issue: m.issue, column: m.column });
        store.replaceBoard(
          "mc",
          store
            .board("mc")
            .map((c) => (c.issueNumber === m.issue ? { ...c, status: m.column } : c)),
        );
        return { ok: true, changed: true };
      },
    },
    hubLogin: null,
    now: () => nowMs,
    log: () => {},
    attention: () => {
      attention += 1;
    },
  });
/** The seat calls FLIGHT has been left, oldest first. */
const calls = (): string[] => {
  const raw = store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "";
  if (raw === "") return [];
  const state = JSON.parse(raw) as { signals: Record<string, { kind: string; evidence: string }> };
  return Object.values(state.signals)
    .filter((s) => s.kind === "seat_call")
    .map((s) => s.evidence);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-pick-refill-"));
  store = new Store(join(dir, "mc.sqlite"));
  nowMs = T0;
  moves = [];
  attention = 0;
  current = rules;
  enabled = true;
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("an empty pick column with an idle seat and backlog waiting", () => {
  const setup = () =>
    store.replaceBoard("mc", [
      card(1, "Backlog", { priority: "P2" }),
      card(2, "Backlog", { priority: "P0" }),
      card(3, "Backlog", { priority: "P1" }),
    ]);

  it("wakes FLIGHT at 10 minutes, once, and promotes nothing yet", async () => {
    setup();
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_WAKE_MS - 1;
    await refill.tick();
    expect(calls()).toEqual([]);
    nowMs = T0 + FLIGHT_PICK_EMPTY_WAKE_MS;
    await refill.tick();
    nowMs += 5 * MIN;
    await refill.tick();
    const told = calls();
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("Promote now");
    expect(told[0]).toContain("mc#2");
    expect(attention).toBeGreaterThan(0);
    expect(moves).toEqual([]);
  });

  it("promotes at 30 minutes in priority order, two cards per idle seat, and tells FLIGHT", async () => {
    store.replaceBoard("mc", [
      card(1, "Backlog", { priority: "P2" }),
      card(2, "Backlog", { priority: "P0", labels: ["area:web"] }),
      card(3, "Backlog", { priority: "P1" }),
      card(4, "Backlog", { priority: "P1" }),
      card(5, "Backlog", { priority: "P1" }),
    ]);
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_PROMOTE_MS - 1;
    await refill.tick();
    expect(moves).toEqual([]);
    nowMs = T0 + FLIGHT_PICK_EMPTY_PROMOTE_MS;
    await refill.tick();
    // two idle seats: four cards, P0 first, then P1 oldest first
    expect(moves).toEqual([
      { issue: 2, column: "Ready" },
      { issue: 3, column: "Ready" },
      { issue: 4, column: "Ready" },
      { issue: 5, column: "Ready" },
    ]);
    expect(calls().some((c) => c.includes("moved") && c.includes("mc#2"))).toBe(true);
    // the column has cards now: nothing more moves
    nowMs += 10 * MIN;
    await refill.tick();
    expect(moves).toHaveLength(4);
  });

  it("skips Blocked, operator-only, claimed, in-flight and cards no idle seat's area fits", async () => {
    store.replaceBoard("mc", [
      card(1, "Blocked"),
      card(2, "Backlog", { labels: ["area:server", WAITING_OPERATOR_LABEL] }),
      card(3, "Backlog", { blockedBy: [{ ref: "mc#99", closed: false }] }),
      card(4, "Backlog", { labels: [] }),
      card(5, "Backlog", { assignees: ["someone-else"] }),
      card(6, "Backlog"),
      card(7, "Backlog"),
    ]);
    store.upsertRun({
      id: "r-9",
      agentId: "guido-1",
      repoId: "mc",
      seq: 1,
      startedAt: T0,
      endedAt: null,
      status: "running",
      sessionId: "c",
      model: "opus",
      branch: null,
      ticket: "mc#7",
      costUsd: null,
      tokens: null,
      transcriptPath: "/x",
      prs: [],
      summary: null,
    });
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_PROMOTE_MS;
    await refill.tick();
    expect(moves).toEqual([{ issue: 6, column: "Ready" }]);
  });

  it("takes no action when the column already has a card", async () => {
    store.replaceBoard("mc", [card(1, "Backlog"), card(2, "Ready")]);
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_PROMOTE_MS * 2;
    await refill.tick();
    expect(moves).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it("takes no action when no developer seat is idle", async () => {
    setup();
    for (const id of ["guido-1", "inco-1"]) {
      store.upsertRun({
        id: `r-${id}`,
        agentId: id,
        repoId: "mc",
        seq: 1,
        startedAt: T0,
        endedAt: null,
        status: "running",
        sessionId: "c",
        model: "opus",
        branch: null,
        ticket: "mc#50",
        costUsd: null,
        tokens: null,
        transcriptPath: "/x",
        prs: [],
        summary: null,
      });
      store.setSeatSession({
        seatId: id,
        runId: `r-${id}`,
        cliSessionId: "c",
        state: "running",
        reason: null,
        worktree: null,
        updatedAt: T0,
      });
    }
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_PROMOTE_MS * 2;
    await refill.tick();
    expect(moves).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it("takes no action when promote_backlog is off or the engine is off", async () => {
    setup();
    current = { ...rules, promoteBacklog: false };
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_PROMOTE_MS * 2;
    await refill.tick();
    current = rules;
    enabled = false;
    await refill.tick();
    expect(moves).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it("restarts the clock when the column fills and empties again", async () => {
    setup();
    const refill = make();
    await refill.tick();
    nowMs = T0 + 20 * MIN;
    store.replaceBoard("mc", [card(1, "Ready")]);
    await refill.tick();
    store.replaceBoard("mc", [card(1, "Done", { closed: true }), card(2, "Backlog")]);
    nowMs = T0 + 25 * MIN;
    await refill.tick();
    nowMs = T0 + 50 * MIN;
    await refill.tick();
    expect(moves).toEqual([]);
    nowMs = T0 + 55 * MIN;
    await refill.tick();
    expect(moves).toEqual([{ issue: 2, column: "Ready" }]);
  });
});

describe("cards In progress with no live run", () => {
  it("flags each stuck card once and ignores one with a live run", async () => {
    store.replaceBoard("mc", [
      card(1, "In progress", { updatedAt: T0 - FLIGHT_STUCK_IN_PROGRESS_MS - MIN }),
      card(2, "In progress", { updatedAt: T0 - FLIGHT_STUCK_IN_PROGRESS_MS - MIN }),
      card(3, "In progress", { updatedAt: T0 - MIN }),
      card(4, "Ready"),
    ]);
    store.upsertRun({
      id: "r-2",
      agentId: "guido-1",
      repoId: "mc",
      seq: 1,
      startedAt: T0,
      endedAt: null,
      status: "running",
      sessionId: "c",
      model: "opus",
      branch: null,
      ticket: "mc#2",
      costUsd: null,
      tokens: null,
      transcriptPath: "/x",
      prs: [],
      summary: null,
    });
    const refill = make();
    await refill.tick();
    await refill.tick();
    const told = calls();
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("mc#1");
    expect(told[0]).not.toContain("mc#2");
    expect(told[0]).not.toContain("mc#3");
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AWAY_SETTING,
  auditRepeatNoteKey,
  type BoardItem,
  DEFAULT_REPO_RULES,
  FLIGHT_PICK_EMPTY_PROMOTE_MS,
  FLIGHT_PICK_EMPTY_WAKE_MS,
  FLIGHT_SIGNALS_SETTING,
  FLIGHT_STUCK_IN_PROGRESS_MS,
  NEW_LOOP,
  type RepoRules,
  WAITING_OPERATOR_LABEL,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLOSED_AWAY } from "../src/away.ts";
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
let fetched: number;
let ticketOf: (issue: number) => { body: string; prototypeProblem?: string | null };
let commentOf: (issue: number) => string | (string | { author: string; body: string })[] | null;
let commentReads: number[];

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
    fetchBody: async (_repo, issue) => {
      fetched += 1;
      return ticketOf(issue);
    },
    lastComment: async (_repo, issue, skip) => {
      commentReads.push(issue);
      const c = commentOf(issue);
      const all = (c === null ? [] : Array.isArray(c) ? c : [c]).map((x) =>
        typeof x === "string" ? { author: "someone", body: x } : x,
      );
      return all.findLast((x) => !skip(x)) ?? null;
    },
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
    hubLogin: "mc-hub",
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
  fetched = 0;
  ticketOf = () => ({ body: "## Done when\n- x" });
  commentOf = () => null;
  commentReads = [];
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

  it("holds while the operator is away, and moves the top card once Away ends", async () => {
    setup();
    store.setSetting(AWAY_SETTING, JSON.stringify(CLOSED_AWAY));
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_PROMOTE_MS;
    await refill.tick();
    expect(moves).toEqual([]);
    store.setSetting(AWAY_SETTING, JSON.stringify({ ...CLOSED_AWAY, on: false }));
    await refill.tick();
    expect(moves[0]).toEqual({ issue: 2, column: "Ready" });
  });

  it("skips a card whose prototype link the repo cannot show", async () => {
    setup();
    ticketOf = (n) =>
      n === 2
        ? { body: "## Done when\n- x", prototypeProblem: "links a missing prototype" }
        : { body: "## Done when\n- x" };
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_PROMOTE_MS;
    await refill.tick();
    expect(moves.map((m) => m.issue)).not.toContain(2);
    expect(moves.map((m) => m.issue)).toContain(3);
  });

  it("never fetches cards that lack the size the repo needs", async () => {
    current = { ...rules, needs: ["done_when", "size"] };
    store.replaceBoard(
      "mc",
      Array.from({ length: 25 }, (_, i) => card(i + 1, "Backlog")),
    );
    const refill = make();
    await refill.tick();
    for (let m = 30; m <= 90; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    expect(fetched).toBeLessThanOrEqual(25);
    expect(moves).toEqual([]);
  });

  it("names the cards the body checks refused in one call, then stays quiet", async () => {
    setup();
    ticketOf = () => ({ body: "no sections here" });
    current = { ...rules, needs: ["done_when"] };
    const refill = make();
    await refill.tick();
    for (let m = 30; m <= 90; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    expect(fetched).toBe(3);
    expect(moves).toEqual([]);
    const refused = calls().filter((c) => c.includes("could move no card"));
    expect(refused).toHaveLength(1);
    for (const n of [1, 2, 3]) expect(refused[0]).toContain(`mc#${n}`);
  });

  it("repeats the promote call hourly while the seat stays idle and the hub can move nothing", async () => {
    setup();
    ticketOf = () => ({ body: "no sections here" });
    current = { ...rules, needs: ["done_when"] };
    const refill = make();
    await refill.tick();
    for (let m = 10; m <= 150; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    // at 10, 70 and 130 minutes
    expect(calls().filter((c) => c.includes("Promote now"))).toHaveLength(3);
  });

  it("counts a card with no Status as backlog", async () => {
    store.replaceBoard("mc", [card(1, "")]);
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_WAKE_MS;
    await refill.tick();
    expect(calls()[0]).toContain("mc#1");
    nowMs = T0 + FLIGHT_PICK_EMPTY_PROMOTE_MS;
    await refill.tick();
    expect(moves).toEqual([{ issue: 1, column: "Ready" }]);
  });

  it("keeps both calls when a promote call and a stuck call land in the same millisecond", async () => {
    store.replaceBoard("mc", [
      card(1, "Backlog"),
      card(3, "In progress", {
        updatedAt: T0 + FLIGHT_PICK_EMPTY_WAKE_MS - FLIGHT_STUCK_IN_PROGRESS_MS,
      }),
    ]);
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_WAKE_MS;
    await refill.tick();
    const told = calls();
    expect(told.some((c) => c.includes("Promote now"))).toBe(true);
    expect(told.some((c) => c.includes("mc#3"))).toBe(true);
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

describe("an empty pick column with an idle seat and no promotable card", () => {
  const triageCalls = () => calls().filter((c) => c.includes("Triage"));

  it("wakes FLIGHT within an hour, naming what needs triage (eBull, 8 Dec)", async () => {
    store.replaceBoard("mc", [
      card(1, "Backlog", { labels: [] }),
      card(2, "Backlog", { labels: ["bug"] }),
      card(3, "Refinement", { labels: [] }),
      card(4, "Blocked", { labels: [] }),
      card(5, "Blocked", { labels: [], blockedBy: [{ ref: "mc#1", closed: true }] }),
      card(6, "Blocked", { labels: [], blockedBy: [{ ref: "mc#2", closed: false }] }),
      card(7, "In progress", { labels: [] }),
      card(8, "Done", { closed: true, labels: [] }),
    ]);
    const refill = make();
    await refill.tick();
    for (let m = 1; m <= 150; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    const told = triageCalls();
    // at 10 minutes; the same cards an hour later raise nothing new
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("open cards with no area label: 3 (mc#1, mc#2, mc#3)");
    expect(told[0]).toContain("Blocked cards with no recorded blocker: 2 (mc#4, mc#5)");
    expect(told[0]).toContain("cards In progress with no live run: 1 (mc#7)");
    expect(told[0]).toContain("mc#4");
    expect(told[0]).not.toContain("mc#6");
    expect(moves).toEqual([]);
  });

  it("raises nothing when every open card has a recorded blocker", async () => {
    store.replaceBoard("mc", [
      card(1, "Blocked", { labels: [], blockedBy: [{ ref: "mc#9", closed: false }] }),
      card(2, "Backlog", { labels: [], blockedBy: [{ ref: "mc#9", closed: false }] }),
      card(3, "Blocked", { labels: [WAITING_OPERATOR_LABEL] }),
      card(4, "In progress", { labels: [], blockedBy: [{ ref: "mc#9", closed: false }] }),
      card(5, "In progress", { labels: [WAITING_OPERATOR_LABEL] }),
      card(9, "Done", { closed: true }),
    ]);
    const refill = make();
    for (let m = 0; m <= 150; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    // the 2-hour stuck In progress call is a separate check (#2515)
    expect(triageCalls()).toEqual([]);
    expect(calls().filter((c) => !c.includes("In progress in mc"))).toEqual([]);
  });

  it("wakes FLIGHT for an unblocked card the promote checks refuse for another reason", async () => {
    current = { ...rules, needs: ["size"] };
    store.replaceBoard("mc", [
      card(1, "Backlog", { labels: ["area:server", "area:web"], size: "S" }),
      card(2, "Backlog"),
    ]);
    const refill = make();
    for (let m = 0; m <= 90; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    const told = triageCalls();
    // at 10 minutes, with every count named even when zero
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("open cards with no area label: 0");
    expect(told[0]).toContain("Blocked cards with no recorded blocker: 0");
    expect(told[0]).toContain("cards In progress with no live run: 0");
    expect(told[0]).toContain("the promote checks refuse");
    expect(told[0]).toContain("mc#1, mc#2");
    expect(moves).toEqual([]);
  });

  it("repeats hourly only when the cards it would name have changed", async () => {
    store.replaceBoard("mc", [card(1, "Backlog", { labels: [] })]);
    const refill = make();
    for (let m = 0; m <= 75; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    // at 10 minutes; at 70 the same card raises nothing
    expect(triageCalls()).toHaveLength(1);
    store.replaceBoard("mc", [
      card(1, "Backlog", { labels: [] }),
      card(2, "Backlog", { labels: [] }),
    ]);
    for (let m = 76; m <= 150; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    // at 76, when mc#2 joined; at 136 the same two raise nothing
    const told = triageCalls();
    expect(told).toHaveLength(2);
    expect(told[1]).toContain("open cards with no area label: 2 (mc#1, mc#2)");
  });

  it("counts a Blocked card whose newest comment starts with Blocked: as recorded", async () => {
    store.replaceBoard("mc", [
      card(1, "Blocked", { labels: [] }),
      card(2, "Backlog", {
        labels: ["area:server", "area:web"],
        blockedBy: [{ ref: "mc#9", closed: false }],
      }),
    ]);
    commentOf = (issue) => (issue === 1 ? "Blocked: waits on the operator's API key" : null);
    const refill = make();
    for (let m = 0; m <= 90; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    expect(calls()).toEqual([]);
    // read once for the Blocked card while it is unchanged, never for the Backlog one
    expect(commentReads).toEqual([1]);
  });

  it("wakes FLIGHT again when a card's Blocked: comment is removed", async () => {
    store.replaceBoard("mc", [card(1, "Blocked", { labels: [] })]);
    const refill = make();
    for (let m = 0; m <= 15; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    // at 10 minutes, naming mc#1
    expect(triageCalls()).toHaveLength(1);
    commentOf = () => "Blocked: waits on the operator's API key";
    store.replaceBoard("mc", [card(1, "Blocked", { labels: [], updatedAt: T0 + 16 * MIN })]);
    for (let m = 16; m <= 80; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    // at 70 the comment records the blocker, so nothing is raised
    expect(triageCalls()).toHaveLength(1);
    commentOf = () => "Unblocked, the key arrived.";
    store.replaceBoard("mc", [card(1, "Blocked", { labels: [], updatedAt: T0 + 81 * MIN })]);
    for (let m = 81; m <= 90; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    // at 81, mc#1 needs triage again
    const told = triageCalls();
    expect(told).toHaveLength(2);
    expect(told[1]).toContain("Blocked cards with no recorded blocker: 1 (mc#1)");
  });

  const auditRepeat = (n: number, author = "mc-hub") => ({
    author,
    body: `Audit report ${n} names \`idle-seats\` again.\n\n- Latest (report ${n}, 2026-12-09T17:15:00.000Z): seats idle`,
  });

  it("keeps a Blocked: note recorded when only the hub's Audit repeat comments follow it, however many", async () => {
    store.replaceBoard("mc", [card(1, "Blocked", { labels: [] })]);
    commentOf = () => [
      "Blocked: waits on the operator's API key",
      ...Array.from({ length: 25 }, (_, i) => auditRepeat(70 + i)),
    ];
    const refill = make();
    for (let m = 0; m <= 90; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    expect(calls()).toEqual([]);
  });

  it("does not skip an Audit-looking comment another author wrote", async () => {
    store.replaceBoard("mc", [card(1, "Blocked", { labels: [] })]);
    commentOf = () => ["Blocked: waits on the operator's API key", auditRepeat(99, "someone")];
    const refill = make();
    for (let m = 0; m <= 15; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    expect(triageCalls()[0]).toContain("Blocked cards with no recorded blocker: 1 (mc#1)");
  });

  it("does not count a Blocked: note that someone else's comment follows", async () => {
    store.replaceBoard("mc", [card(1, "Blocked", { labels: [] })]);
    commentOf = () => [
      "Blocked: waits on the operator's API key",
      auditRepeat(99),
      "The key arrived, carry on.",
    ];
    const refill = make();
    for (let m = 0; m <= 15; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    expect(triageCalls()[0]).toContain("Blocked cards with no recorded blocker: 1 (mc#1)");
  });

  it("does not count a Blocked card whose newest comment says something else", async () => {
    store.replaceBoard("mc", [card(1, "Blocked", { labels: [] })]);
    commentOf = () => "Still looking at this. Blocked: maybe";
    const refill = make();
    for (let m = 0; m <= 15; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    expect(triageCalls()[0]).toContain("Blocked cards with no recorded blocker: 1 (mc#1)");
  });

  it("raises nothing when every card is closed", async () => {
    store.replaceBoard("mc", [
      card(1, "Done", { closed: true, labels: [] }),
      card(2, "Backlog", { closed: true, labels: [] }),
    ]);
    const refill = make();
    for (let m = 0; m <= 150; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    expect(calls()).toEqual([]);
  });

  it("counts a Blocked card whose run was parked with a reason as recorded", async () => {
    store.replaceBoard("mc", [card(1, "Blocked")]);
    store.upsertRun({
      id: "r-1",
      agentId: "guido-1",
      repoId: "mc",
      seq: 1,
      startedAt: T0 - 10 * MIN,
      endedAt: T0 - 5 * MIN,
      status: "blocked",
      sessionId: "c",
      model: "opus",
      branch: null,
      ticket: "mc#1",
      costUsd: null,
      tokens: null,
      transcriptPath: "/x",
      prs: [],
      summary: null,
      loop: {
        ...NEW_LOOP,
        phase: "parked",
        hold: {
          kind: "blocker",
          reason: "needs the operator's API key",
          ended: true,
          worktree: null,
          wake: false,
        },
      },
    });
    const refill = make();
    for (let m = 0; m <= 90; m++) {
      nowMs = T0 + m * MIN;
      await refill.tick();
    }
    expect(calls()).toEqual([]);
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

describe("an Audit repeat ticket left unlabelled in the backlog (#2578)", () => {
  const key = auditRepeatNoteKey("mc#7");
  const repeat = (over: Partial<BoardItem> = {}) =>
    card(7, "Backlog", {
      title: "Audit finding repeats on mc: CI first pass is low",
      labels: [],
      ...over,
    });
  const note = () => store.notes().find((n) => n.key === key);

  it("raises a FLIGHT triage note after one wake, naming the three ways to settle it", async () => {
    store.replaceBoard("mc", [repeat()]);
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_WAKE_MS - 1;
    await refill.tick();
    expect(note()).toBeUndefined();
    nowMs = T0 + FLIGHT_PICK_EMPTY_WAKE_MS;
    await refill.tick();
    expect(note()?.text).toMatch(
      /fold it into an open ticket.*label it.*promote it.*close it with evidence/s,
    );
    expect(note()?.repoId).toBe("mc");
  });

  it("raises a dismissed note again one wake later while the card stays unready", async () => {
    store.replaceBoard("mc", [repeat()]);
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_WAKE_MS;
    await refill.tick();
    store.dismissNote(key, nowMs);
    nowMs += MIN;
    await refill.tick();
    expect(note()?.dismissedAt).not.toBeNull();
    nowMs += FLIGHT_PICK_EMPTY_WAKE_MS;
    await refill.tick();
    expect(note()).toBeDefined();
    expect(note()?.dismissedAt ?? null).toBeNull();
  });

  it("raises nothing for an ordinary unlabelled card or a labelled repeat with its Size", async () => {
    current = { ...rules, needs: ["size"] };
    store.replaceBoard("mc", [
      card(1, "Backlog", { labels: [] }),
      repeat({ labels: ["area:server"], size: "S" }),
    ]);
    const refill = make();
    await refill.tick();
    nowMs = T0 + 2 * FLIGHT_PICK_EMPTY_WAKE_MS;
    await refill.tick();
    expect(store.notes()).toEqual([]);
  });

  it.each([
    [
      "labelling it with one area label and a Size",
      { labels: ["area:server"], size: "S" as const },
    ],
    ["closing it (folded or closed with evidence)", { closed: true }],
  ])("settles the note on %s", async (_name, change) => {
    current = { ...rules, needs: ["size"] };
    store.replaceBoard("mc", [repeat()]);
    const refill = make();
    await refill.tick();
    nowMs = T0 + FLIGHT_PICK_EMPTY_WAKE_MS;
    await refill.tick();
    expect(note()).toBeDefined();
    // a label alone is not enough while the repo needs a Size
    store.replaceBoard("mc", [repeat({ labels: ["area:server"] })]);
    nowMs += MIN;
    await refill.tick();
    expect(note()).toBeDefined();
    store.replaceBoard("mc", [repeat(change)]);
    nowMs += MIN;
    await refill.tick();
    expect(note()).toBeUndefined();
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AWAY_SETTING,
  AWAY_START_REFUSED,
  AWAY_WEEKLY_STOP_PCT,
  type BoardItem,
  DEFAULT_AWAY,
  DEFAULT_PROFILES,
  FLIGHT_MODE_SETTING,
  fillLoopText,
  freezeRules,
  type MachineSample,
  NEW_LOOP,
  PACE_SETTING,
  type PullRequestView,
  paceRefusal,
  pauseWithout,
  QUEUE_DEPTH,
  REFUSAL_TRIES,
  type RepoRules,
  type Run,
  type SeatState,
  startMissingNeedsText,
  type TicketView,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CardNow } from "../src/collectors/github.ts";
import { USAGE_STALE_MAX_MS } from "../src/collectors/usage-claude.ts";
import { pausedSeat, writeCrewPause } from "../src/config/crew-pause.ts";
import { ProfilesError } from "../src/config/profiles.ts";
import type { CcConfig } from "../src/config.ts";
import { asideWakeDue, wakeDueAsideRun } from "../src/engine/aside.ts";
import {
  accountAtStop,
  accountHoldsNewWork,
  awayQuotaReserve,
  awayQuotaUnknown,
  clearBodyCache,
  continueTicket,
  dealQueues,
  flightEndHolds,
  holdAfterFlightEnd,
  type QueueDeps,
  refillQueues,
  seatMayTake,
  skippedReady,
  TAKE_FAILED_KEY_PREFIX,
  TAKE_FAILED_TEXT,
  type TakeDeps,
  takeNext,
} from "../src/engine/queue.ts";
import { RepoRulesError } from "../src/engine/rules.ts";
import { clearDependencyStateCache } from "../src/queue/dependencies.ts";
import { CheckoutError } from "../src/runtime/checkouts.ts";
import { SupervisorError } from "../src/runtime/supervisor.ts";
import { Store } from "../src/store.ts";
import { defined } from "./defined.ts";

const NOW = Date.parse("2026-10-21T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const REPO = "mc";
const SERVER = "guido-1";
const WEB = "inco-1";

const RULES: RepoRules = freezeRules({
  pickFrom: ["Ready"],
  promoteBacklog: false,
  needs: ["done_when", "size"],
  areas: {
    "area:server": ["apps/server/**"],
    "area:web": ["apps/web/**"],
    "area:core": ["packages/core/**"],
  },
  hardRules: [],
  hardRulesSet: true,
  hardRulesBy: "operator",
  alwaysAsk: [],
  uat: { labels: [], paths: [] },
  checks: [],
});

let dir: string;
let store: Store;
let config: CcConfig;
let rules: RepoRules | RepoRulesError;
let started: { seatId: string; issue: number; loop: unknown }[];
/** The error a start of this issue throws, if any. */
let startFails: (issue: number) => Error | null;
/** Runs inside a start, before it is recorded (a real start writes its run row late). */
let onStart: ((seatId: string, issue: number) => Promise<void>) | null = null;
let noteCalls: number;
let enabled: boolean;
let logs: string[];
let transientTakes: Map<string, number>;
/** This hub's login. */
const ME = "me";
/** What the fresh read of a card finds; by default the stored card as it is. */
let fresh: (issue: number) => CardNow | null;
let readFails: boolean;
/** The body a ticket read finds; null: GitHub has no such ticket. */
let bodyOf: (issue: number) => string | null;
let myLogin: string | null;
/** The branches the fake `git ls-remote` finds on origin, and whether it fails. */
let heads: string[];
let lsRemoteFails: boolean;
/** An error the fake `git` throws as is (a broken clone); takes precedence over `lsRemoteFails`. */
let lsRemoteError: Error | null;
let takeNow: number;

function makeConfig(autonomy: "merge" | "draft" = "merge"): CcConfig {
  return {
    operator: { id: "op", timezone: "Europe/London" },
    accounts: [{ id: "claude-main", vendor: "claude", alertAt: 80, stopAt: 95 }],
    repos: [{ id: REPO, github: "o/mc", project: 1, statusMap: {}, autonomy }],
    loops: [],
    poll: { usageMinutes: 30, githubSeconds: 60 },
    crew: {
      worktrees: join(dir, "worktrees"),
      maxSeats: 8,
      sessions: [
        {
          id: "mc-crew",
          repoId: REPO,
          checkout: join(dir, "clone"),
          seats: [
            {
              id: SERVER,
              role: "GUIDO",
              accountId: "claude-main",
              model: "haiku",
              area: ["apps/server/**", "packages/core/**"],
            },
            {
              id: WEB,
              role: "INCO",
              accountId: "claude-main",
              model: "haiku",
              area: ["apps/web/**"],
            },
            { id: "retro", role: "RETRO", accountId: "claude-main", model: "haiku", area: [] },
          ],
        },
      ],
    },
  } as CcConfig;
}

const card = (n: number, over: Partial<BoardItem> = {}): BoardItem => ({
  repoId: REPO,
  issueNumber: n,
  title: `Ticket ${n}`,
  status: "Ready",
  state: "planned",
  labels: ["area:server"],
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
  // a lower number is older
  createdAt: NOW - DAY + n * 1000,
  itemId: `I${n}`,
  projectId: "P1",
  ...over,
});

const ticketWith = (n: number, body: string): TicketView => ({
  number: n,
  title: "t",
  url: "u",
  state: "open",
  body,
  bodyTruncated: false,
  labels: [],
  milestone: null,
  subIssues: [],
  pullRequests: [],
});
const refill = (
  rulesOf: () => Promise<RepoRules | RepoRulesError> = async () => rules,
  fetchTicket: QueueDeps["fetchTicket"] = async (_repo, n) => {
    const body = bodyOf(n);
    return body === null ? null : ticketWith(n, body);
  },
  profiles?: QueueDeps["profiles"],
) =>
  refillQueues({
    config,
    store,
    rules: rulesOf,
    login: ME,
    fetchTicket,
    ...(profiles === undefined ? {} : { profiles }),
    now: () => takeNow,
    onNotes: () => void noteCalls++,
  });
const refillWith = (profiles: NonNullable<QueueDeps["profiles"]>) =>
  refill(
    async () => rules,
    async (_repo, n) => ticketWith(n, bodyOf(n) ?? ""),
    profiles,
  );
const takeDeps = (): TakeDeps => ({
  config,
  store,
  enabled,
  login: myLogin,
  rules: async () => rules,
  readCard: async (_repoId, issue) => {
    if (readFails) throw new Error("GitHub is down");
    return fresh(issue);
  },
  git: async (_checkout, args) => {
    if (lsRemoteError !== null) throw lsRemoteError;
    if (lsRemoteFails) throw new Error("origin is down");
    // like ls-remote, only the heads the patterns match
    const [exact = "", glob = ""] = args.slice(-2);
    return heads
      .filter((h) => h === exact || h.startsWith(glob.slice(0, -1)))
      .map((h) => `${"a".repeat(40)}\trefs/heads/${h}\n`)
      .join("");
  },
  transientTakes,
  now: () => takeNow,
  log: (l) => logs.push(l),
  onNotes: () => void noteCalls++,
  supervisor: {
    async startRun(seatId, issue, opts) {
      const fail = startFails(issue);
      if (fail !== null) throw fail;
      await onStart?.(seatId, issue);
      started.push({ seatId, issue, loop: opts?.loop });
      return { runId: `${seatId}:1`, branch: "b" };
    },
  },
});
const take = (seatId = SERVER) => takeNext(takeDeps(), seatId);
const issues = (seatId: string) => store.queue(seatId).map((q) => q.issue);

const seatRow = (state: SeatState, runId: string | null = null) =>
  store.setSeatSession({
    seatId: SERVER,
    runId,
    cliSessionId: "cli",
    state,
    reason: null,
    worktree: null,
    updatedAt: NOW,
  });

const run = (over: Partial<Run>): Run => ({
  id: "guido-2:1",
  agentId: "guido-2",
  repoId: REPO,
  seq: 1,
  startedAt: NOW - 1000,
  endedAt: null,
  status: "running",
  sessionId: "s",
  model: "haiku",
  branch: "feature/1-x",
  ticket: `${REPO}#1`,
  ticketTitle: "x",
  costUsd: null,
  tokens: null,
  transcriptPath: "",
  prs: [],
  summary: null,
  ...over,
});

/** Two runs of the seat set aside in review: it is at the default cap. */
const setAsideRuns = (agentId: string) => {
  const loop = {
    ...NEW_LOOP,
    phase: "review" as const,
    hold: { kind: null, reason: null, ended: false, worktree: "/w/x", wake: false },
  };
  store.upsertRun(run({ id: "r-a", agentId, ticket: `${REPO}#8`, loop }));
  store.upsertRun(run({ id: "r-b", agentId, ticket: `${REPO}#9`, startedAt: NOW + 1, loop }));
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-queue-"));
  store = new Store(join(dir, "mc.sqlite"));
  config = makeConfig();
  rules = RULES;
  started = [];
  startFails = () => null;
  onStart = null;
  noteCalls = 0;
  enabled = true;
  logs = [];
  transientTakes = new Map();
  readFails = false;
  clearBodyCache();
  bodyOf = () => "## Done when\n- x\n## Plan\n- y\n";
  heads = [];
  lsRemoteFails = false;
  lsRemoteError = null;
  takeNow = NOW;
  myLogin = ME;
  fresh = (issue) => {
    const c = store.board(REPO).find((x) => x.issueNumber === issue);
    return c === undefined ? null : c;
  };
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("plan sign-off hold", () => {
  const parts = { asks: "a", proposal: "p", sizeEstimate: "S", risks: "r", mockups: [] };
  const withSetting = (planSignoff: "every" | "larger" | "never"): RepoRules => ({
    ...RULES,
    planSignoff,
  });

  it.each([
    ["every", "no plan", null, [] as number[]],
    ["every", "awaiting sign-off", "wait", []],
    ["every", "signed off", "signed", [1]],
    ["larger", "marked, awaiting plan", "marked", []],
    ["larger", "unmarked", null, [1]],
    ["never", "awaiting sign-off", "wait", [1]],
  ] as const)("%s, %s: queued %j", async (setting, _name, plan, expected) => {
    store.replaceBoard(REPO, [card(1)]);
    rules = withSetting(setting);
    if (plan === "marked") store.plans.request(REPO, 1, NOW);
    if (plan === "wait") store.plans.file(REPO, 1, parts, false, NOW);
    if (plan === "signed") {
      store.plans.file(REPO, 1, parts, false, NOW);
      store.plans.approve(REPO, 1, NOW);
    }
    await refill();
    expect(issues(SERVER)).toEqual(expected);
  });

  it("a setting turned on after the card was queued stops the start", async () => {
    store.replaceBoard(REPO, [card(1)]);
    rules = withSetting("never");
    await refill();
    expect(issues(SERVER)).toEqual([1]);
    rules = withSetting("every");
    await take();
    expect(started).toEqual([]);
    expect(issues(SERVER)).toEqual([]);
  });

  it("a plan sent to the tab after the card was queued stops the start", async () => {
    store.replaceBoard(REPO, [card(1)]);
    rules = withSetting("larger");
    await refill();
    store.plans.request(REPO, 1, NOW);
    await take();
    expect(started).toEqual([]);
  });
});

describe("refillQueues", () => {
  it.each([false, true])(
    "away excludes an untyped ticket until off or expired (%s)",
    async (expired) => {
      store.replaceBoard(REPO, [card(1)]);
      store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
      await refill();
      await take();
      expect(started).toEqual([]);
      store.setSetting(
        AWAY_SETTING,
        JSON.stringify({ ...DEFAULT_AWAY, on: expired, until: expired ? "2026-10-20" : "" }),
      );
      await refill();
      await take();
      expect(started.map((r) => r.issue)).toEqual([1]);
    },
  );

  const setPace = (over: object = {}) =>
    store.setSetting(
      PACE_SETTING,
      JSON.stringify({
        on: true,
        until: NOW + DAY,
        since: NOW - 1,
        labels: ["bug"],
        maxStarts: 2,
        note: "weekend",
        ...over,
      }),
    );

  it("a slow pace starts only the tickets it names, and normal resumes at the end time", async () => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "bug"] }), card(2)]);
    setPace();
    await refill();
    await take();
    expect(started.map((r) => r.issue)).toEqual([1]);
    expect(issues(SERVER)).toEqual([]);
    takeNow = NOW + DAY;
    await refill();
    expect(issues(SERVER)).toContain(2);
  });

  it("a start refused by the pace after the check is retried without a ticket failure", async () => {
    store.replaceBoard(REPO, [card(1)]);
    await refill();
    startFails = () =>
      new SupervisorError(
        422,
        paceRefusal({ labels: [], startsLeft: 0, note: "weekend" }, "mc#1", []) ?? "",
      );
    await take();
    expect(started).toEqual([]);
    expect(store.notes()).toEqual([]);
    expect(issues(SERVER)).toEqual([1]);
  });

  it("seats starting at once do not go past the pace's starts", async () => {
    store.replaceBoard(REPO, [
      card(1, { labels: ["area:server", "bug"] }),
      card(2, { labels: ["area:web", "bug"] }),
    ]);
    setPace({ maxStarts: 1 });
    await refill();
    onStart = async (seatId, issue) => {
      await new Promise((r) => setTimeout(r, 5));
      store.upsertRun(
        run({ id: `${seatId}:1`, agentId: seatId, ticket: `${REPO}#${issue}`, startedAt: NOW + 1 }),
      );
    };
    await Promise.all([take(SERVER), take(WEB)]);
    expect(started).toHaveLength(1);
  });

  it("a start refused after away changes is retried without a permanent ticket failure", async () => {
    store.replaceBoard(REPO, [card(1)]);
    await refill();
    startFails = () => new SupervisorError(422, AWAY_START_REFUSED);
    await take();
    expect(started).toEqual([]);
    expect(store.notes()).toEqual([]);
    startFails = () => null;
    await take();
    expect(started.map((r) => r.issue)).toEqual([1]);
  });

  it("away picks mapped safe tickets only while pickUp is enabled", async () => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "docs"] })]);
    store.setSetting(
      AWAY_SETTING,
      JSON.stringify({ ...DEFAULT_AWAY, on: true, may: { ...DEFAULT_AWAY.may, pickUp: false } }),
    );
    await refill();
    expect(issues(SERVER)).toEqual([]);
    store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
    await refill();
    expect(issues(SERVER)).toEqual([1]);
    store.addUsage({
      accountId: "claude-main",
      window: "7d",
      at: NOW,
      pct: 70,
      resetAt: NOW + DAY,
      source: "test",
    });
    await take();
    expect(started).toEqual([]);
    store.setSetting(AWAY_SETTING, JSON.stringify(DEFAULT_AWAY));
    await take();
    expect(started.map((r) => r.issue)).toEqual([1]);
  });

  it("deals a complete planless Size M card, but not an incomplete or missing ticket", async () => {
    store.replaceBoard(REPO, [
      card(1, { size: "S" }),
      card(2, { size: "S" }),
      card(3, { size: "M" }),
      card(4, { size: "S" }),
      card(5, { size: "S" }),
    ]);
    bodyOf = (n) =>
      n === 2
        ? "no section"
        : n === 3
          ? "## Done when\n- x\n"
          : n === 5
            ? null
            : "## Done when\n- x\n";
    await refill();
    expect(issues(SERVER)).toEqual([1, 3, 4]);
  });

  it("deals Size M cards without a plan, whatever their profile", async () => {
    store.replaceBoard(REPO, [
      card(1, { size: "M", labels: ["area:server", "chore"] }),
      card(2, { size: "M" }),
    ]);
    bodyOf = () => "## Done when\n- x\n";
    await refill();
    expect(issues(SERVER)).toEqual([1, 2]);
  });

  it("deals nothing while the profiles file cannot be read, or the ticket's stored override is unknown", async () => {
    store.replaceBoard(REPO, [card(1), card(2)]);
    store.setProfileOverride(REPO, 2, { profile: "zzz", reason: "r", by: "FLIGHT" }, NOW);
    await refillWith(() => new ProfilesError("boom"));
    expect(issues(SERVER)).toEqual([]);
    await refillWith(() => DEFAULT_PROFILES);
    expect(issues(SERVER)).toEqual([1]);
  });

  it("reads a card's body once while the card is unchanged, and again once it changes", async () => {
    store.replaceBoard(REPO, [card(1)]);
    let reads = 0;
    const counting: QueueDeps["fetchTicket"] = async (_repo, n) => {
      reads++;
      return ticketWith(n, "## Done when\n- x\n## Plan\n- y\n");
    };
    await refill(undefined, counting);
    await refill(undefined, counting);
    expect(reads).toBe(1);
    store.replaceBoard(REPO, [card(1, { updatedAt: NOW + 1000 })]);
    await refill(undefined, counting);
    expect(reads).toBe(2);
  });

  it("does not cache a failed read", async () => {
    store.replaceBoard(REPO, [card(1)]);
    await refill(undefined, async () => {
      throw new Error("GitHub is down");
    });
    expect(issues(SERVER)).toEqual([]);
    await refill();
    expect(issues(SERVER)).toEqual([1]);
  });

  it("deals nothing when the body read fails", async () => {
    store.replaceBoard(REPO, [card(1, { size: "S" })]);
    await refill(undefined, async () => {
      throw new Error("GitHub is down");
    });
    expect(issues(SERVER)).toEqual([]);
  });

  it("leaves out a Ready card assigned to another login and keeps one assigned to the hub", async () => {
    store.replaceBoard(REPO, [
      card(1, { assignees: ["other"] }),
      card(2, { assignees: [ME] }),
      card(3, { assignees: [ME, "other"] }),
      card(4),
    ]);
    await refill();
    expect(issues(SERVER)).toEqual([2, 4]);
  });

  it("queues a Ready area:server card for the server seat only", async () => {
    store.replaceBoard(REPO, [card(1)]);
    await refill();
    expect(issues(SERVER)).toEqual([1]);
    expect(issues(WEB)).toEqual([]);
    expect(issues("retro")).toEqual([]);
  });

  it("queues each area's card for the seat whose area holds it", async () => {
    store.replaceBoard(REPO, [
      card(1),
      card(2, { labels: ["area:web"] }),
      card(3, { labels: ["area:core"] }),
    ]);
    await refill();
    expect(issues(SERVER)).toEqual([1, 3]);
    expect(issues(WEB)).toEqual([2]);
  });

  it("skips a card with no area label, a card that is not Ready and a closed one", async () => {
    store.replaceBoard(REPO, [
      card(1, { labels: [] }),
      card(2, { status: "In progress", state: "in progress" }),
      card(3, { status: "Blocked", state: "blocked" }),
      card(4, { closed: true }),
      card(5, { labels: ["bug"] }),
      card(6),
    ]);
    await refill();
    expect(issues(SERVER)).toEqual([6]);
  });

  it("deals no closed card left in Ready", async () => {
    store.replaceBoard(REPO, [card(1, { closed: true, status: "Ready", state: "planned" })]);
    await refill();
    expect(issues(SERVER)).toEqual([]);
  });

  it("queues no card with two area labels, and raises one question, cleared when it is relabelled", async () => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "area:web"] })]);
    await refill();
    await refill();
    expect(issues(SERVER)).toEqual([]);
    expect(issues(WEB)).toEqual([]);
    expect(store.notes().map((n) => [n.key, n.kind, n.text, n.repoId])).toEqual([
      [
        `question:two-areas:${REPO}#1`,
        "question",
        "mc#1 spans two areas (area:server, area:web); split it",
        REPO,
      ],
    ]);
    store.replaceBoard(REPO, [card(1)]);
    await refill();
    expect(store.notes()).toEqual([]);
    expect(issues(SERVER)).toEqual([1]);
  });

  it("clears the two-areas question when the card leaves Ready", async () => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "area:web"] })]);
    await refill();
    expect(store.notes()).toHaveLength(1);
    store.replaceBoard(REPO, [
      card(1, { labels: ["area:server", "area:web"], status: "In progress", state: "in progress" }),
    ]);
    await refill();
    expect(store.notes()).toEqual([]);
  });

  it("skips a research ticket", async () => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "research"] }), card(2)]);
    await refill();
    expect(issues(SERVER)).toEqual([2]);
  });

  it("starts only the hub's lane when it has one, and any card when it has none", async () => {
    store.replaceBoard(REPO, [
      card(1, { labels: ["area:server", "lane:home"] }),
      card(2, { labels: ["area:server", "lane:work"] }),
      card(3),
    ]);
    if (config.crew === undefined) throw new Error("no crew");
    config.crew.lane = "work";
    await refill();
    expect(issues(SERVER)).toEqual([2]);
    config.crew.laneDefault = true;
    await refill();
    expect(issues(SERVER)).toEqual([2, 3]);
    delete config.crew.lane;
    await refill();
    expect(issues(SERVER)).toEqual([1, 2, 3]);
  });

  it("queues no card whose area no writer seat holds", async () => {
    const seats = config.crew?.sessions[0]?.seats ?? [];
    seats.splice(
      seats.findIndex((s) => s.id === WEB),
      1,
    );
    store.replaceBoard(REPO, [card(1, { labels: ["area:web"] }), card(2)]);
    await refill();
    expect(issues(SERVER)).toEqual([2]);
    expect(issues(WEB)).toEqual([]);
  });

  it("leaves out a card with an open blocker", async () => {
    store.replaceBoard(REPO, [
      card(1, {
        blockedBy: [
          { ref: `${REPO}#8`, closed: false },
          { ref: `${REPO}#9`, closed: true },
        ],
      }),
      card(2),
    ]);
    await refill();
    expect(issues(SERVER)).toEqual([2]);
  });

  it("leaves out a card whose body says it depends on an open issue, until that closes", async () => {
    store.replaceBoard(REPO, [
      card(1, { after: { issues: [2], prs: [] } }),
      card(2, { status: "In progress", state: "in progress" }),
    ]);
    await refill();
    expect(issues(SERVER)).toEqual([]);
    store.replaceBoard(REPO, [
      card(1, { after: { issues: [2], prs: [] } }),
      card(2, { status: "Done", state: "done", closed: true }),
    ]);
    await refill();
    expect(issues(SERVER)).toEqual([1]);
  });

  describe("a body dependency with no board card", () => {
    const depends = (n: number) =>
      n === 1 ? "Depends on #99\n## Done when\n- x\n" : "## Done when\n- x\n";
    const fetchWith =
      (state: "open" | "closed"): QueueDeps["fetchTicket"] =>
      async (_repo, n) =>
        n === 99 ? { ...ticketWith(99, ""), state } : ticketWith(n, bodyOf(n) ?? "");

    it("deals the card when GitHub says the dependency is closed", async () => {
      clearDependencyStateCache();
      bodyOf = depends;
      store.replaceBoard(REPO, [card(1)]);
      await refill(async () => rules, fetchWith("closed"));
      expect(issues(SERVER)).toEqual([1]);
    });

    it("keeps the card out while GitHub says the dependency is open", async () => {
      clearDependencyStateCache();
      bodyOf = depends;
      store.replaceBoard(REPO, [card(1)]);
      await refill(async () => rules, fetchWith("open"));
      expect(issues(SERVER)).toEqual([]);
    });

    it("keeps the card out when the dependency cannot be read", async () => {
      clearDependencyStateCache();
      bodyOf = depends;
      store.replaceBoard(REPO, [card(1)]);
      await refill(
        async () => rules,
        async (_repo, n) => (n === 99 ? null : ticketWith(n, depends(n))),
      );
      expect(issues(SERVER)).toEqual([]);
    });
  });

  it("does not deal a card whose dependency closed without merging", async () => {
    store.replaceBoard(REPO, [
      card(1, { after: { issues: [2], prs: [] } }),
      card(2, { status: "Todo", state: "planned", closed: true }),
    ]);
    await refill();
    expect(issues(SERVER)).toEqual([]);
  });

  it("orders by Priority P0, P1, P2, unset, then by age", async () => {
    store.replaceBoard(REPO, [
      card(1, { priority: null, createdAt: NOW - 9 * DAY }),
      card(2, { priority: "P2", createdAt: NOW - 8 * DAY }),
      card(3, { priority: "P1", createdAt: NOW - 1 * DAY }),
      card(4, { priority: "P1", createdAt: NOW - 5 * DAY }),
      card(5, { priority: "P0", createdAt: NOW - 2 * DAY }),
    ]);
    await refill();
    expect(issues(SERVER)).toEqual([5, 4, 3]);
    expect(QUEUE_DEPTH).toBe(3);
    // the next three in the order, were the first ones gone
    store.replaceBoard(REPO, [
      card(1, { priority: null, createdAt: NOW - 9 * DAY }),
      card(2, { priority: "P2", createdAt: NOW - 8 * DAY }),
    ]);
    await refill();
    expect(issues(SERVER)).toEqual([2, 1]);
  });

  it("leaves out the ticket of an active run", async () => {
    store.upsertRun(run({ agentId: SERVER, ticket: `${REPO}#1` }));
    store.replaceBoard(REPO, [card(1), card(2)]);
    await refill();
    expect(issues(SERVER)).toEqual([2]);
    store.upsertRun(run({ agentId: SERVER, endedAt: NOW, status: "ok" }));
    await refill();
    expect(issues(SERVER)).toEqual([1, 2]);
  });

  it("does not leave out a ticket whose open run's agent is no longer configured", async () => {
    store.upsertRun(run({ agentId: "studio-builder", ticket: `${REPO}#1` }));
    store.replaceBoard(REPO, [card(1), card(2)]);
    await refill();
    expect(issues(SERVER)).toEqual([1, 2]);
  });

  it("keeps a taken row at the head and puts the rest after it", async () => {
    store.replaceBoard(REPO, [card(1), card(2)]);
    await refill();
    store.takeQueued(SERVER, NOW);
    store.replaceBoard(REPO, [card(1), card(2), card(3)]);
    await refill();
    expect(issues(SERVER)).toEqual([1, 2, 3]);
    expect(store.queue(SERVER)[0]?.takenAt).toBe(NOW);
  });

  it("queues a card for one seat only when two seats' areas hold it", async () => {
    config.crew?.sessions[0]?.seats.push({
      id: "guido-2",
      role: "GUIDO",
      accountId: "claude-main",
      model: "haiku",
      area: [],
    });
    store.replaceBoard(REPO, [card(1), card(2)]);
    await refill();
    await refill();
    const both = [...issues(SERVER), ...issues("guido-2")].sort();
    expect(both).toEqual([1, 2]);
  });

  describe("with a second seat in the same area", () => {
    beforeEach(() => {
      const first = config.crew?.sessions[0]?.seats[0];
      if (first === undefined) throw new Error("no seat");
      config.crew?.sessions[0]?.seats.push({ ...first, id: "guido-2" });
    });

    it("deals a shared area round-robin", async () => {
      store.replaceBoard(REPO, [card(1), card(2)]);
      await refill();
      expect(issues(SERVER)).toEqual([1]);
      expect(issues("guido-2")).toEqual([2]);
    });

    it("deals an idle seat before a busy one", async () => {
      store.upsertRun(run({ id: "r9", agentId: SERVER, ticket: `${REPO}#9` }));
      seatRow("running", "r9");
      store.replaceBoard(REPO, [card(1), card(2)]);
      await refill();
      expect(issues("guido-2")).toEqual([1]);
      expect(issues(SERVER)).toEqual([2]);
    });

    it("deals a seat below its cap before one at it", async () => {
      seatRow("idle");
      setAsideRuns(SERVER);
      store.replaceBoard(REPO, [card(1), card(2)]);
      await refill();
      expect(issues("guido-2")).toEqual([1]);
      expect(issues(SERVER)).toEqual([2]);
    });

    it("never deals one card to two seats, and leaves a taken card with its taker", async () => {
      store.replaceBoard(REPO, [card(1), card(2), card(3), card(4)]);
      await refill();
      expect(issues(SERVER)).toEqual([1, 3]);
      expect(issues("guido-2")).toEqual([2, 4]);
      store.takeQueued(SERVER, NOW);
      await refill();
      expect(issues(SERVER)).toEqual([1, 2, 4]);
      expect(store.queue(SERVER)[0]?.takenAt).toBe(NOW);
      expect(issues("guido-2")).toEqual([3]);
    });
  });

  describe("a free seat and a busy seat sharing an area, at take time", () => {
    beforeEach(() => {
      const first = config.crew?.sessions[0]?.seats[0];
      if (first === undefined) throw new Error("no seat");
      config.crew?.sessions[0]?.seats.push({ ...first, id: "guido-2" });
    });

    const busyServer = async (...cards: BoardItem[]) => {
      store.replaceBoard(REPO, cards);
      await refill();
      store.upsertRun(run({ id: "r9", agentId: SERVER, ticket: `${REPO}#9` }));
      seatRow("running", "r9");
    };

    it("takes the highest-Priority card even when it was dealt to the busy seat", async () => {
      // both free at refill: P1 (#1) lands on guido-1, P2 (#2) on guido-2
      store.replaceBoard(REPO, [card(1, { priority: "P1" }), card(2, { priority: "P2" })]);
      await refill();
      // guido-1 gets busy; guido-2 frees up
      store.upsertRun(run({ id: "r9", agentId: SERVER, ticket: `${REPO}#9` }));
      seatRow("running", "r9");
      expect(issues(SERVER)).toEqual([1]);
      await take("guido-2");
      expect(started).toEqual([{ seatId: "guido-2", issue: 1, loop: NEW_LOOP }]);
      expect(issues(SERVER)).toEqual([]);
    });

    it("takes the highest-Priority card dealt to a seat at its cap", async () => {
      store.replaceBoard(REPO, [card(1, { priority: "P1" }), card(2, { priority: "P2" })]);
      await refill();
      seatRow("idle");
      setAsideRuns(SERVER);
      expect(issues(SERVER)).toEqual([1]);
      await take("guido-2");
      expect(started).toEqual([{ seatId: "guido-2", issue: 1, loop: NEW_LOOP }]);
      expect(issues(SERVER)).toEqual([]);
    });

    it("leaves the deal alone when both seats are free", async () => {
      store.replaceBoard(REPO, [card(1, { priority: "P1" }), card(2, { priority: "P2" })]);
      await refill();
      await take("guido-2");
      expect(started).toEqual([{ seatId: "guido-2", issue: 2, loop: NEW_LOOP }]);
      expect(issues(SERVER)).toEqual([1]);
    });

    it("continues the seat's own ticket before a busy peer's higher-Priority Ready card", async () => {
      await busyServer(
        card(1, { priority: "P1" }),
        card(7, { priority: "P2", status: "Backlog", state: "planned" }),
      );
      store.replaceQueue(SERVER, [{ repoId: REPO, issue: 1 }]);
      store.replaceQueue("guido-2", []);
      await continueTicket(takeDeps(), "guido-2", REPO, 7);
      expect(started).toEqual([{ seatId: "guido-2", issue: 7, loop: NEW_LOOP }]);
      expect(issues(SERVER)).toEqual([1]);
    });

    it("never moves a card outside the free seat's area labels", async () => {
      await busyServer(
        card(1, { priority: "P1", labels: ["area:web"] }),
        card(2, { priority: "P2" }),
      );
      // the web card sits in a busy seat's queue, ahead of the card guido-2 may take
      store.replaceQueue(WEB, []);
      store.replaceQueue(SERVER, [
        { repoId: REPO, issue: 1 },
        { repoId: REPO, issue: 2 },
      ]);
      await take("guido-2");
      expect(started).toEqual([{ seatId: "guido-2", issue: 2, loop: NEW_LOOP }]);
      expect(issues(SERVER)).toEqual([1]);
    });

    it("takes the card queued on an idle seat that is at its account's quota stop", async () => {
      config.accounts.push({ id: "claude-alt", vendor: "claude", alertAt: 80, stopAt: 95 });
      const second = config.crew?.sessions[0]?.seats.find((s) => s.id === "guido-2");
      if (second === undefined) throw new Error("no seat");
      second.accountId = "claude-alt";
      store.addUsage({
        accountId: "claude-main",
        window: "5h",
        at: NOW - 1000,
        pct: 95,
        resetAt: NOW + DAY,
        source: "test",
      });
      store.replaceBoard(REPO, [card(1, { priority: "P1" }), card(2, { priority: "P2" })]);
      await refill();
      await take(SERVER);
      await take("guido-2");
      expect(started).toEqual([{ seatId: "guido-2", issue: 1, loop: NEW_LOOP }]);
    });

    it("leaves a card the busy seat holds taken", async () => {
      await busyServer(card(1, { priority: "P1" }), card(2, { priority: "P2" }));
      store.takeQueued(SERVER, NOW);
      await take("guido-2");
      expect(started.map((s) => s.issue)).toEqual([2]);
      expect(store.queue(SERVER).map((q) => q.takenAt)).toEqual([NOW]);
    });
  });

  it("dealQueues deals in turn, skips a seat without the label, and stops at the depth", () => {
    const hands = dealQueues(
      [
        { id: "a", labels: ["x"] },
        { id: "b", labels: ["x", "y"] },
      ],
      [
        { issue: 1, label: "x" },
        { issue: 2, label: "y" },
        { issue: 3, label: "x" },
        { issue: 4, label: "x" },
        { issue: 5, label: "x" },
      ],
      2,
    );
    expect(hands.get("a")).toEqual([1, 3]);
    expect(hands.get("b")).toEqual([2, 4]);
  });

  it("does nothing for a draft repo", async () => {
    config = makeConfig("draft");
    store.replaceBoard(REPO, [card(1), card(2, { labels: ["area:server", "area:web"] })]);
    await refill();
    expect(issues(SERVER)).toEqual([]);
    expect(store.notes()).toEqual([]);
  });

  it("builds no queue while the repo's rules cannot be read, and leaves what is queued", async () => {
    store.replaceBoard(REPO, [card(1)]);
    await refill();
    rules = new RepoRulesError("bad block");
    store.replaceBoard(REPO, [card(1), card(2)]);
    await refill();
    expect(issues(SERVER)).toEqual([1]);
  });
});

describe("takeNext", () => {
  const queued = async (...cards: BoardItem[]) => {
    store.replaceBoard(REPO, cards);
    await refill();
  };

  it("starts the next slice from an open ticket that is not in Ready", async () => {
    store.replaceBoard(REPO, [card(7, { status: "Backlog", state: "planned" })]);
    await continueTicket(takeDeps(), SERVER, REPO, 7);
    expect(started.map((run) => [run.seatId, run.issue])).toEqual([[SERVER, 7]]);
  });

  it("says why each Ready card was skipped for a free seat with nothing to take", async () => {
    store.replaceQueues([{ seatId: WEB, items: [{ repoId: REPO, issue: 3 }] }]);
    store.raiseNote({
      key: `${TAKE_FAILED_KEY_PREFIX}${REPO}#4`,
      kind: "question",
      runId: null,
      seatId: SERVER,
      repoId: REPO,
      text: "x",
      at: NOW + 1,
    });
    store.replaceBoard(REPO, [
      card(1, { labels: ["area:web"] }),
      card(2, { assignees: ["someone"] }),
      card(3),
      card(4),
    ]);
    expect(await skippedReady(takeDeps(), SERVER)).toEqual([
      `${REPO}#1 is in area:web, not GUIDO-1's area.`,
      `${REPO}#2 is assigned to someone; another hub or person has it.`,
      `${REPO}#3 is queued for INCO-1.`,
      `${REPO}#4 failed to start before; its note is open.`,
    ]);
  });

  it("names no skipped card when the seat could take one", async () => {
    await queued(card(1));
    expect(await skippedReady(takeDeps(), SERVER)).toEqual([]);
  });

  it("does not continue a ticket GitHub shows closed", async () => {
    store.replaceBoard(REPO, [card(7, { status: "Backlog", state: "planned" })]);
    fresh = () => ({ status: "Backlog", state: "planned", closed: true, assignees: [] });
    await continueTicket(takeDeps(), SERVER, REPO, 7);
    expect(started).toEqual([]);
  });

  it("does not deal another ticket after an excepted run ends while the crew pause holds", async () => {
    await queued(card(1));
    const grantedRun = run({ id: "granted-run", agentId: SERVER, ticket: `${REPO}#9` });
    store.upsertRun(grantedRun);
    seatRow("idle", grantedRun.id);
    const pause = { seats: [SERVER], reason: "Keep the queue paused", at: NOW, by: "operator" };
    writeCrewPause(
      store,
      pauseWithout(pause, SERVER, {
        runId: grantedRun.id,
        by: "FLIGHT",
        at: NOW + 1,
        reason: "Finish ticket 9 only",
      }),
      NOW + 1,
    );
    expect(pausedSeat(store, SERVER, grantedRun.id)).toBeNull();
    // Even before it ends, the grant is not permission to take unrelated work.
    expect(seatMayTake(store, SERVER)).toBe(false);
    store.upsertRun({ ...grantedRun, endedAt: NOW + 2, status: "ok" });
    expect(seatMayTake(store, SERVER)).toBe(false);
    await take();
    expect(started).toEqual([]);
    expect(store.queue(SERVER)[0]?.takenAt).toBeNull();
    writeCrewPause(store, null, NOW + 3);
    await take();
    expect(started).toHaveLength(1);
  });

  it.each(["watch", "on-call"] as const)(
    "no seat takes a Ready ticket outside crew mode (%s)",
    async (mode) => {
      await queued(card(1));
      store.setSetting(FLIGHT_MODE_SETTING, mode);
      expect(seatMayTake(store, SERVER)).toBe(false);
      await take();
      expect(started).toEqual([]);
      store.setSetting(FLIGHT_MODE_SETTING, "crew");
      await take();
      expect(started).toHaveLength(1);
    },
  );

  it("starts a queued ticket whose only open run is an unconfigured agent's", async () => {
    await queued(card(1));
    store.upsertRun(
      run({ id: "studio-builder:1", agentId: "studio-builder", ticket: `${REPO}#1` }),
    );
    await take();
    expect(started.map((r) => [r.seatId, r.issue])).toEqual([[SERVER, 1]]);
  });

  it("records a seat run start only when a Ready ticket's run actually starts", async () => {
    await queued(card(1));
    store.upsertRun(run({ id: "other", agentId: "retro", ticket: null }));
    expect(store.silenceEventLastSeen("seat-run-started")).toBeNull();
    enabled = false;
    await take();
    expect(started).toEqual([]);
    expect(store.silenceEventLastSeen("seat-run-started")).toBeNull();
    startFails = () => new Error("boom");
    enabled = true;
    await take();
    expect(store.silenceEventLastSeen("seat-run-started")).toBeNull();
    startFails = () => null;
    await take();
    expect(started).toHaveLength(1);
    expect(store.silenceEventLastSeen("seat-run-started")).toBe(NOW);
  });

  it("starts nothing when the fresh read finds the card In progress, and untakes the row", async () => {
    await queued(card(1));
    fresh = () => ({ status: "In progress", state: "in progress", closed: false, assignees: [] });
    await take();
    expect(started).toEqual([]);
    expect(store.queue(SERVER).map((q) => [q.issue, q.takenAt])).toEqual([[1, null]]);
  });

  it("starts nothing when the fresh read finds another login assigned", async () => {
    await queued(card(1));
    fresh = () => ({ status: "Ready", state: "planned", closed: false, assignees: ["other"] });
    await take();
    expect(started).toEqual([]);
    expect(store.queue(SERVER).map((q) => q.takenAt)).toEqual([null]);
  });

  it("starts nothing when the fresh read finds no card, or cannot be made", async () => {
    await queued(card(1));
    fresh = () => null;
    await take();
    expect(started).toEqual([]);
    readFails = true;
    await take();
    expect(started).toEqual([]);
    expect(store.queue(SERVER).map((q) => q.takenAt)).toEqual([null]);
  });

  it("starts a card the fresh read finds Ready and assigned to the hub", async () => {
    await queued(card(1));
    fresh = () => ({ status: "Ready", state: "planned", closed: false, assignees: [ME] });
    await take();
    expect(started).toHaveLength(1);
  });

  it("starts nothing and drops the row when origin has a branch for the ticket from no run of this hub", async () => {
    await queued(card(59));
    heads = ["feature/59-x"];
    await take();
    expect(started).toEqual([]);
    expect(issues(SERVER)).toEqual([]);
    expect(logs).toContain(
      `${SERVER}: ${REPO}#59 already has a branch on origin (feature/59-x); not started`,
    );
  });

  it("raises a take-failed note for a card with a foreign branch, so the next card starts", async () => {
    await queued(card(59), card(60));
    heads = ["feature/59-x"];
    await take();
    await refill();
    await take();
    expect(started.map((s) => s.issue)).toEqual([60]);
    expect(store.notes().map((n) => n.key)).toContain(`${TAKE_FAILED_KEY_PREFIX}${REPO}#59`);
  });

  it("starts a card origin has no branch for", async () => {
    await queued(card(59));
    await take();
    expect(started).toHaveLength(1);
  });

  it("starts a card whose branch on origin is from this hub's own earlier run", async () => {
    await queued(card(59));
    heads = ["feature/59-x"];
    store.upsertRun(
      run({
        id: "r-old",
        agentId: SERVER,
        ticket: `${REPO}#59`,
        branch: "feature/59-x",
        endedAt: NOW,
      }),
    );
    await take();
    expect(started).toHaveLength(1);
  });

  describe("a ticket FLIGHT ended with its PR open", () => {
    const openPr = (state: PullRequestView["state"] = "open"): PullRequestView => ({
      repoId: REPO,
      number: 70,
      title: "t",
      url: "u",
      branch: "feature/59-x",
      ticket: `${REPO}#59`,
      state,
      isDraft: true,
      review: null,
      ci: "pending",
      createdAt: NOW,
      updatedAt: NOW,
      mergedAt: null,
      headSha: "a".repeat(40),
      mergeable: "MERGEABLE",
    });
    const ended = () => {
      store.upsertRun(
        run({
          id: "r-old",
          agentId: SERVER,
          ticket: `${REPO}#59`,
          branch: "feature/59-x",
          endedAt: NOW,
          status: "ok",
          endedBy: "operator",
          loop: { ...NEW_LOOP, phase: "parked", prNumber: 70 },
        }),
      );
      heads = ["feature/59-x"];
      store.upsertPullRequests(REPO, [openPr()], NOW);
    };

    it("is neither dealt nor started while the PR is open, the card still Ready", async () => {
      ended();
      holdAfterFlightEnd(store, defined(store.run("r-old")), NOW);
      store.replaceBoard(REPO, [card(59)]);
      await refill();
      expect(issues(SERVER)).toEqual([]);
      // a row dealt before the end is dropped at take time
      store.replaceQueue(SERVER, [{ repoId: REPO, issue: 59 }]);
      await take();
      expect(started).toEqual([]);
      expect(issues(SERVER)).toEqual([]);
      expect(await skippedReady(takeDeps(), SERVER)).toEqual([
        `${REPO}#59 was ended by FLIGHT with its PR open; FLIGHT restarts it with start_seat.`,
      ]);
    });

    it("is dealt again once the PR is no longer open, and the hold is gone", async () => {
      ended();
      holdAfterFlightEnd(store, defined(store.run("r-old")), NOW);
      store.upsertPullRequests(REPO, [openPr("closed")], NOW);
      store.replaceBoard(REPO, [card(59)]);
      await refill();
      expect(issues(SERVER)).toEqual([59]);
      expect(flightEndHolds(store, REPO, 59)).toBe(false);
    });

    it("keeps the hold when the sweep evicts the open PR's row from the cache", async () => {
      ended();
      holdAfterFlightEnd(store, defined(store.run("r-old")), NOW);
      // an old PR outside the sweep's window: no row for 70 is left, though it is still open
      store.sweepPullRequests(REPO, [], NOW + 1);
      expect(store.pullRequests(REPO)).toEqual([]);
      store.replaceBoard(REPO, [card(59)]);
      await refill();
      expect(issues(SERVER)).toEqual([]);
      expect(flightEndHolds(store, REPO, 59)).toBe(true);
    });

    it("holds the ticket when the PR's row was already evicted before FLIGHT ended the run", () => {
      ended();
      store.sweepPullRequests(REPO, [], NOW + 1);
      expect(store.pullRequests(REPO)).toEqual([]);
      holdAfterFlightEnd(store, defined(store.run("r-old")), NOW);
      expect(flightEndHolds(store, REPO, 59)).toBe(true);
    });

    it("holds nothing for a run with no open PR", () => {
      ended();
      store.upsertPullRequests(REPO, [openPr("merged")], NOW);
      holdAfterFlightEnd(store, defined(store.run("r-old")), NOW);
      expect(flightEndHolds(store, REPO, 59)).toBe(false);
    });
  });

  it("untakes the row when origin's branches cannot be listed", async () => {
    await queued(card(59));
    lsRemoteFails = true;
    await take();
    expect(started).toEqual([]);
    expect(store.queue(SERVER).map((q) => [q.issue, q.takenAt])).toEqual([[59, null]]);
    expect(logs.some((l) => l.includes("could not list origin's branches"))).toBe(true);
  });

  it("leaves a broken clone to startRun, so the take-stuck note is raised", async () => {
    await queued(card(59));
    lsRemoteError = new CheckoutError("checkout", "x");
    startFails = () => new CheckoutError("checkout", "x");
    for (let i = 0; i < REFUSAL_TRIES; i++) await take();
    expect(started).toEqual([]);
    expect(store.notes().map((n) => n.key)).toEqual([`question:take-stuck:${SERVER}`]);
  });

  it("starts nothing when the hub does not know its own login", async () => {
    await queued(card(1));
    myLogin = null;
    await take();
    expect(started).toEqual([]);
  });

  it("starts the head of the queue as a looped run and drops the row", async () => {
    await queued(card(1), card(2));
    await take();
    expect(started).toEqual([{ seatId: SERVER, issue: 1, loop: NEW_LOOP }]);
    expect(issues(SERVER)).toEqual([2]);
  });

  it("does not start a queued run while a capacity sample is constrained", async () => {
    store.addMachineSample({
      at: NOW,
      cpuPct: null,
      cores: 8,
      memUsedBytes: 1,
      memTotalBytes: 2,
      diskFreeBytes: 14 * 1024 ** 3,
      diskTotalBytes: 100 * 1024 ** 3,
      agents: null,
    } satisfies MachineSample);
    await queued(card(1));
    await take();
    expect(started).toEqual([]);
    expect(issues(SERVER)).toEqual([1]);

    takeNow += 5 * 60_000 + 1;
    store.addMachineSample({
      at: takeNow,
      cpuPct: null,
      cores: 8,
      memUsedBytes: 1,
      memTotalBytes: 2,
      diskFreeBytes: 20 * 1024 ** 3,
      diskTotalBytes: 100 * 1024 ** 3,
      agents: null,
    } satisfies MachineSample);
    await take();
    expect(started).toEqual([{ seatId: SERVER, issue: 1, loop: NEW_LOOP }]);
  });

  it("counts a seat with no seat row as idle", async () => {
    expect(store.seatSession(SERVER)).toBeNull();
    await queued(card(1));
    await take();
    expect(started).toHaveLength(1);
  });

  it("takes for an idle seat whose last run has ended", async () => {
    store.upsertRun(run({ id: "r-old", agentId: SERVER, ticket: `${REPO}#9`, endedAt: NOW }));
    seatRow("idle", "r-old");
    await queued(card(1));
    await take();
    expect(started).toHaveLength(1);
  });

  it("rework first: an idle seat with a run waiting on rework takes nothing", async () => {
    const aside = (wake: boolean) => ({
      ...NEW_LOOP,
      hold: { kind: null, reason: null, ended: false, worktree: "/w/x", wake },
    });
    store.upsertRun(
      run({ id: "r-aside", agentId: SERVER, ticket: `${REPO}#9`, loop: aside(false) }),
    );
    seatRow("idle");
    await queued(card(1));
    // a run in review, nothing due: the seat is free
    expect(seatMayTake(store, SERVER)).toBe(true);
    store.setRunLoop("r-aside", aside(true));
    expect(seatMayTake(store, SERVER)).toBe(false);
    await take();
    expect(started).toEqual([]);
    expect(store.queue(SERVER)[0]?.takenAt).toBeNull();
    // another seat's rework does not hold this one
    store.upsertRun(run({ id: "r-other", agentId: WEB, ticket: `${REPO}#8`, loop: aside(true) }));
    store.setRunLoop("r-aside", aside(false));
    expect(seatMayTake(store, SERVER)).toBe(true);
  });

  it("rework first: a free seat with a rework due and Ready tickets takes the rework, not a ticket", async () => {
    const aside = (wake: boolean) => ({
      ...NEW_LOOP,
      hold: { kind: null, reason: null, ended: false, worktree: "/w/x", wake },
    });
    store.upsertRun(
      run({ id: "r-aside", agentId: SERVER, ticket: `${REPO}#9`, loop: aside(true) }),
    );
    seatRow("idle");
    await queued(card(1));
    await queued(card(2));
    await take();
    expect(started).toEqual([]);
    expect(wakeDueAsideRun(store, SERVER)?.id).toBe("r-aside");
  });

  it("a stale wake flag on the run the seat is on does not hold up the seat's next ticket", () => {
    // the hub restarted after waking the run and before it cleared its aside: the run is on its seat
    const aside = {
      ...NEW_LOOP,
      hold: { kind: null, reason: null, ended: false, worktree: "/w/x", wake: true },
    };
    store.upsertRun(run({ id: "r-on-seat", agentId: SERVER, ticket: `${REPO}#9`, loop: aside }));
    seatRow("running", "r-on-seat");
    expect(wakeDueAsideRun(store, SERVER)).toBeUndefined();
  });

  it("rework first: two reworks come back oldest first", () => {
    const aside = {
      ...NEW_LOOP,
      hold: { kind: null, reason: null, ended: false, worktree: "/w/x", wake: true },
    };
    const at = (n: number) => NOW - n * 60_000;
    for (const [id, n, started] of [
      ["r-younger", 8, at(10)],
      ["r-older", 9, at(20)],
    ] as const) {
      store.upsertRun(
        run({ id, agentId: SERVER, ticket: `${REPO}#${n}`, startedAt: started, loop: aside }),
      );
      store.setRunPush({ runId: id, sha: "a".repeat(40), at: NOW });
    }
    expect(wakeDueAsideRun(store, SERVER)?.id).toBe("r-older");
    store.setRunLoop("r-older", {
      ...aside,
      hold: { kind: null, reason: null, ended: false, worktree: "/w/x", wake: false },
    });
    expect(wakeDueAsideRun(store, SERVER)?.id).toBe("r-younger");
  });

  it("rework first: blocking findings on the sha the pushed head carries hold the seat", async () => {
    const S = "a".repeat(40);
    const P = "b".repeat(40);
    const loop = (carry: { from: string; to: string } | null) => ({
      ...NEW_LOOP,
      phase: "review" as const,
      hold: { kind: null, reason: null, ended: false, worktree: "/w/x", wake: false },
      carry,
    });
    store.upsertRun(
      run({ id: "r-aside", agentId: SERVER, ticket: `${REPO}#9`, loop: loop({ from: S, to: P }) }),
    );
    store.setRunPush({ runId: "r-aside", sha: P, at: NOW });
    const id = store.requestReview({
      authorRunId: "r-aside",
      repoId: REPO,
      seatId: "retro",
      prNumber: 1,
      sha: S,
      epoch: 0,
      attempt: 1,
      round: 1,
      at: NOW,
    });
    if (id === null) throw new Error("no review");
    store.setReviewState(id, ["queued"], "running", { at: NOW, runId: "rr" });
    store.recordFindings(id, "rr", {
      verdict: { spec: "pass", quality: "fail" },
      summary: "s",
      findings: [
        { severity: "Important", file: "a.ts", line: 1, summary: "s", scenario: "w", fix: "f" },
      ],
      at: NOW,
    });
    seatRow("idle");
    expect(seatMayTake(store, SERVER)).toBe(false);
    store.setRunLoop("r-aside", loop(null));
    expect(seatMayTake(store, SERVER)).toBe(true);
  });

  it("rework first: CI failing on a set-aside run in ci holds the seat before any engine pass", async () => {
    const SHA = "a".repeat(40);
    store.upsertRun(
      run({
        id: "r-ci",
        agentId: SERVER,
        ticket: `${REPO}#9`,
        loop: {
          ...NEW_LOOP,
          phase: "ci",
          prNumber: 12,
          hold: { kind: null, reason: null, ended: false, worktree: "/w/x", wake: false },
          rerun: { sha: SHA, at: NOW - 1, runs: [] },
        },
      }),
    );
    store.setRunPush({ runId: "r-ci", sha: SHA, at: NOW });
    seatRow("idle");
    await queued(card(1));
    const pr = (over: Partial<PullRequestView>): PullRequestView => ({
      repoId: REPO,
      number: 12,
      title: "t",
      url: "u",
      branch: "b",
      ticket: null,
      state: "open",
      isDraft: true,
      review: null,
      ci: "pending",
      createdAt: NOW,
      updatedAt: NOW,
      mergedAt: null,
      headSha: SHA,
      mergeable: "MERGEABLE",
      ...over,
    });
    store.upsertPullRequests(REPO, [pr({})], NOW);
    expect(seatMayTake(store, SERVER)).toBe(true);
    store.upsertPullRequests(REPO, [pr({ ci: "failing" })], NOW);
    expect(seatMayTake(store, SERVER)).toBe(false);
    await take();
    expect(started).toEqual([]);
    expect(store.queue(SERVER)[0]?.takenAt).toBeNull();
    store.upsertPullRequests(REPO, [pr({ ci: "failing", headSha: "b".repeat(40) })], NOW);
    expect(seatMayTake(store, SERVER)).toBe(true);
  });

  it("a parked run set aside is not due back: the seat's newer run with a CI fix due wakes", () => {
    const SHA = "a".repeat(40);
    const off = { kind: null, reason: null, ended: false, worktree: "/w/x", wake: false };
    // the older run parked at the review cap, its last review's blocking findings never sent
    store.upsertRun(
      run({
        id: "r-parked",
        agentId: SERVER,
        ticket: `${REPO}#9`,
        startedAt: NOW - 20 * 60_000,
        loop: {
          ...NEW_LOOP,
          phase: "parked",
          prNumber: 11,
          hold: { ...off, kind: "review", reason: "review cap" },
        },
      }),
    );
    store.setRunPush({ runId: "r-parked", sha: SHA, at: NOW });
    const id = store.requestReview({
      authorRunId: "r-parked",
      repoId: REPO,
      seatId: "retro",
      prNumber: 11,
      sha: SHA,
      epoch: 0,
      attempt: 1,
      round: 1,
      at: NOW,
    });
    if (id === null) throw new Error("no review");
    store.setReviewState(id, ["queued"], "running", { at: NOW, runId: "rr" });
    store.recordFindings(id, "rr", {
      verdict: { spec: "pass", quality: "fail" },
      summary: "s",
      findings: [
        { severity: "Important", file: "a.ts", line: 1, summary: "s", scenario: "w", fix: "f" },
      ],
      at: NOW,
    });
    // the newer run is in ci, failing on its pushed sha after its re-run
    store.upsertRun(
      run({
        id: "r-ci",
        agentId: SERVER,
        ticket: `${REPO}#8`,
        startedAt: NOW - 10 * 60_000,
        loop: { ...NEW_LOOP, phase: "ci", prNumber: 12, hold: off, ciFailedSha: SHA },
      }),
    );
    store.setRunPush({ runId: "r-ci", sha: SHA, at: NOW });
    store.upsertPullRequests(
      REPO,
      [
        {
          repoId: REPO,
          number: 12,
          title: "t",
          url: "u",
          branch: "b",
          ticket: null,
          state: "open",
          isDraft: true,
          review: null,
          ci: "failing",
          createdAt: NOW,
          updatedAt: NOW,
          mergedAt: null,
          headSha: SHA,
          mergeable: "MERGEABLE",
        },
      ],
      NOW,
    );
    seatRow("idle");
    expect(asideWakeDue(store, defined(store.run("r-parked")))).toBe(false);
    expect(wakeDueAsideRun(store, SERVER)?.id).toBe("r-ci");
  });

  it("the cap: a seat with two runs set aside takes no third", async () => {
    seatRow("idle");
    await queued(card(1));
    const loop = {
      ...NEW_LOOP,
      phase: "review" as const,
      hold: { kind: null, reason: null, ended: false, worktree: "/w/x", wake: false },
    };
    store.upsertRun(run({ id: "r-a", agentId: SERVER, ticket: `${REPO}#8`, loop }));
    expect(seatMayTake(store, SERVER)).toBe(true);
    store.upsertRun(
      run({ id: "r-b", agentId: SERVER, ticket: `${REPO}#9`, startedAt: NOW + 1, loop }),
    );
    expect(seatMayTake(store, SERVER)).toBe(false);
    await take();
    expect(started).toEqual([]);
    expect(seatMayTake(store, SERVER, 3)).toBe(true);
    // the other seat's run does not count
    store.upsertRun(
      run({ id: "r-b", agentId: WEB, ticket: `${REPO}#9`, startedAt: NOW + 1, loop }),
    );
    expect(seatMayTake(store, SERVER)).toBe(true);
    // nor does a finished one
    store.upsertRun(
      run({ id: "r-b", agentId: SERVER, ticket: `${REPO}#9`, startedAt: NOW + 1, loop }),
    );
    store.setRunLoop("r-b", { ...loop, phase: "done" });
    expect(seatMayTake(store, SERVER)).toBe(true);
    // the configured cap is read
    store.setRunLoop("r-b", loop);
    if (config.crew !== undefined) config.crew.maxOpenRunsPerSeat = 3;
    await take();
    expect(started).toHaveLength(1);
  });

  it.each(["stopped", "error", "starting", "running", "parked"] as const)(
    "never takes for a %s seat",
    async (state) => {
      await queued(card(1));
      seatRow(state);
      await take();
      expect(started).toEqual([]);
      expect(store.queue(SERVER)[0]?.takenAt).toBeNull();
    },
  );

  it("never takes for an idle seat that holds a live run", async () => {
    store.upsertRun(run({ id: "r-live", agentId: SERVER, ticket: `${REPO}#9` }));
    seatRow("idle", "r-live");
    await queued(card(1));
    await take();
    expect(started).toEqual([]);
  });

  it("a retiring seat is neither queued nor started", async () => {
    await queued(card(1));
    expect(issues(SERVER)).toEqual([1]);
    const seat = config.crew?.sessions[0]?.seats.find((s) => s.id === SERVER);
    if (seat) seat.retiring = true;
    await take();
    expect(started).toEqual([]);
    store.replaceQueues([{ seatId: SERVER, items: [] }]);
    await refill();
    expect(issues(SERVER)).toEqual([]);
  });

  it("takes nothing for a read-only seat or an unknown one", async () => {
    await queued(card(1));
    await take("retro");
    await take("nobody");
    expect(started).toEqual([]);
  });

  it("untakes and drops a ticket that has left Ready since the poll", async () => {
    await queued(card(1), card(2));
    store.replaceBoard(REPO, [card(1, { status: "Blocked", state: "blocked" }), card(2)]);
    await take();
    expect(started).toEqual([]);
    expect(issues(SERVER)).toEqual([2]);
    expect(store.queue(SERVER)[0]?.takenAt).toBeNull();
    // and a card that is gone from the board, or closed
    store.replaceBoard(REPO, [card(2, { closed: true })]);
    await take();
    expect(started).toEqual([]);
    expect(issues(SERVER)).toEqual([]);
  });

  it("gives the row back when the supervisor refuses the start", async () => {
    await queued(card(1));
    startFails = () => new SupervisorError(409, "GUIDO-1 already has a run");
    await take();
    expect(started).toEqual([]);
    expect(store.queue(SERVER).map((q) => [q.issue, q.takenAt])).toEqual([[1, null]]);
    expect(logs).toEqual(["guido-1: could not take mc#1: GUIDO-1 already has a run"]);
    startFails = () => null;
    await take();
    expect(started).toHaveLength(1);
  });

  it("does nothing for a draft repo", async () => {
    await queued(card(1));
    config = makeConfig("draft");
    await take();
    expect(started).toEqual([]);
    expect(store.queue(SERVER)[0]?.takenAt).toBeNull();
  });

  it("does nothing when disabled (a preview, or loop writes off)", async () => {
    await queued(card(1));
    enabled = false;
    await take();
    expect(started).toEqual([]);
  });

  it("does nothing when the account is at its quota stop in either window", async () => {
    await queued(card(1));
    for (const window of ["5h", "7d"] as const) {
      store.addUsage({
        accountId: "claude-main",
        window,
        at: NOW - 1000,
        pct: 95,
        resetAt: NOW + DAY,
        source: "test",
      });
      await take();
      expect(started).toEqual([]);
      store.addUsage({
        accountId: "claude-main",
        window,
        at: NOW - 500,
        pct: 40,
        resetAt: NOW + DAY,
        source: "test",
      });
    }
    await take();
    expect(started).toHaveLength(1);
  });

  it("ignores a quota sample whose window has reset", async () => {
    await queued(card(1));
    store.addUsage({
      accountId: "claude-main",
      window: "5h",
      at: NOW - DAY,
      pct: 99,
      resetAt: NOW - 1000,
      source: "test",
    });
    await take();
    expect(started).toHaveLength(1);
  });

  it("two seats, one card: one take", async () => {
    config.crew?.sessions[0]?.seats.push({
      id: "guido-2",
      role: "GUIDO",
      accountId: "claude-main",
      model: "haiku",
      area: [],
    });
    await queued(card(1));
    await Promise.all([take(SERVER), take("guido-2")]);
    expect(started.map((s) => s.issue)).toEqual([1]);
  });

  it("does not take twice while the first take is starting", async () => {
    await queued(card(1), card(2));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const deps = takeDeps();
    deps.supervisor = {
      async startRun(seatId, issue, opts) {
        started.push({ seatId, issue, loop: opts?.loop });
        await gate;
        return { runId: "r", branch: "b" };
      },
    };
    const first = takeNext(deps, SERVER);
    await takeNext(deps, SERVER);
    release();
    await first;
    expect(started.map((s) => s.issue)).toEqual([1]);
  });

  it("untakes and drops a head that is gone from the board", async () => {
    await queued(card(1), card(2));
    store.replaceBoard(REPO, [card(2)]);
    await take();
    expect(started).toEqual([]);
    expect(issues(SERVER)).toEqual([2]);
    expect(store.queue(SERVER)[0]?.takenAt).toBeNull();
  });

  it("counts an unknown run in an idle seat's row as live", async () => {
    seatRow("idle", "no-such-run");
    await queued(card(1));
    await take();
    expect(started).toEqual([]);
  });

  it("drops a ticket another seat was started on since the queue was built", async () => {
    await queued(card(1), card(2));
    // The operator hand-started another seat on it; the board has not been polled since
    store.upsertRun(run({ id: `${WEB}:1`, agentId: WEB, ticket: `${REPO}#1` }));
    await take();
    expect(started).toEqual([]);
    expect(issues(SERVER)).toEqual([2]);
    await take();
    expect(started.map((s) => s.issue)).toEqual([2]);
  });

  describe("a start that fails", () => {
    const worktreeClash = () =>
      new CheckoutError(
        "path",
        "the worktree path for guido-1-1 exists and is not this ticket's checkout",
        {
          detail: "/w/guido-1-1",
        },
      );

    it("drops a card that fails for its own sake, notes it, and takes the rest", async () => {
      await queued(card(1), card(2), card(3));
      startFails = (issue) => (issue === 1 ? worktreeClash() : null);
      await take();
      expect(started).toEqual([]);
      expect(issues(SERVER)).toEqual([2, 3]);
      expect(store.notes().map((n) => [n.key, n.kind, n.seatId, n.repoId, n.text])).toEqual([
        [
          "question:take-failed:mc#1",
          "question",
          SERVER,
          REPO,
          "GUIDO-1 could not start mc#1: the worktree path for guido-1-1 exists and is not this ticket's checkout. Fix that, then move the card out of Ready and back.",
        ],
      ]);
      expect(store.notes()[0]?.text).not.toContain("/w/");
      expect(logs).toEqual([
        `guido-1: dropped ${REPO}#1: the worktree path for guido-1-1 exists and is not this ticket's checkout (/w/guido-1-1)`,
      ]);
      expect(noteCalls).toBe(1);
      await take();
      expect(started.map((s) => s.issue)).toEqual([2]);
      await take();
      expect(started.map((s) => s.issue)).toEqual([2, 3]);
    });

    it("treats an unknown issue and a protected branch as the card's own", async () => {
      await queued(card(1), card(2));
      startFails = (issue) =>
        issue === 1
          ? new SupervisorError(404, "unknown issue")
          : new CheckoutError(
              "protected",
              "branch feature/2-x changes package.json; Mission Control won't install from it",
            );
      await take();
      await take();
      expect(issues(SERVER)).toEqual([]);
      expect(store.notes().map((n) => n.key)).toEqual([
        "question:take-failed:mc#1",
        "question:take-failed:mc#2",
      ]);
    });

    it("treats the supervisor's start-check refusal (422) as the card's own", async () => {
      for (const text of [startMissingNeedsText("mc#1", ["done_when"])]) {
        await queued(card(1));
        startFails = () => new SupervisorError(422, text);
        await take();
        expect(issues(SERVER)).toEqual([]);
        const note = store.notes().find((x) => x.key === "question:take-failed:mc#1");
        expect(note?.text).toBe(
          fillLoopText(TAKE_FAILED_TEXT, { call: "GUIDO-1", ref: "mc#1", reason: text }),
        );
        expect(store.notes().filter((x) => x.key.startsWith("question:take-failed:"))).toHaveLength(
          1,
        );
        store.clearNote("question:take-failed:mc#1", NOW);
      }
    });

    it("retries what is the machine's: a busy seat, GitHub, the fetch, the install, anything else", async () => {
      for (const err of [
        new SupervisorError(409, "busy"),
        new SupervisorError(502, "could not read o/mc#1 from GitHub"),
        new CheckoutError("fetch", "could not fetch"),
        new CheckoutError("checkout", "the crew checkout is missing"),
        new CheckoutError("install", "pnpm install failed for b (ERR_PNPM_META_FETCH_FAIL)"),
        new CheckoutError("install", "pnpm install failed for b (timed out)"),
        new CheckoutError("base", "could not read origin's default branch"),
        new CheckoutError("worktree", "git worktree add failed"),
        new Error("fatal: not a git repository"),
      ]) {
        transientTakes.clear();
        await queued(card(1));
        startFails = () => err;
        await take();
        expect(store.queue(SERVER).map((q) => [q.issue, q.takenAt])).toEqual([[1, null]]);
        expect(store.notes().filter((n) => n.key.startsWith("question:take-failed:"))).toEqual([]);
      }
    });

    it("keeps every card when the install always fails, and raises one note for the seat", async () => {
      store.replaceBoard(
        REPO,
        [1, 2, 3, 4, 5, 6].map((n) => card(n)),
      );
      startFails = () => new CheckoutError("install", "pnpm install failed for b (timed out)");
      for (let i = 0; i < 10; i++) {
        await refill();
        await take();
      }
      expect(started).toEqual([]);
      expect(issues(SERVER)).toEqual([1, 2, 3]);
      expect(store.notes().map((n) => n.key)).toEqual(["question:take-stuck:guido-1"]);
    });

    describe("a seat whose takes keep failing", () => {
      const checkoutMissing = () =>
        new CheckoutError("checkout", "the crew checkout is missing or has uncommitted changes");

      it("raises one note on the third failure in a row, and clears it on a success", async () => {
        await queued(card(1));
        startFails = () => checkoutMissing();
        await take();
        await take();
        expect(store.notes()).toEqual([]);
        await take();
        expect(store.notes().map((n) => n.text)).toEqual([
          "GUIDO-1 has failed to take a ticket 3 times in a row: the crew checkout is missing or has uncommitted changes. It keeps trying each tick; this clears when a take succeeds.",
        ]);
        expect(noteCalls).toBe(1);
        await take();
        expect(noteCalls).toBe(1);
        startFails = () => null;
        await take();
        expect(store.notes()).toEqual([]);
        expect(noteCalls).toBe(2);
      });

      it("counts neither a busy seat", async () => {
        await queued(card(1));
        startFails = () => new SupervisorError(409, "busy");
        for (let i = 0; i < 5; i++) await take();
        expect(store.notes()).toEqual([]);
      });

      it("nor a CLI that would not start, which the seat shows itself", async () => {
        await queued(card(1));
        startFails = () => new SupervisorError(500, "could not start the CLI");
        for (let i = 0; i < 4; i++) await take();
        expect(store.queue(SERVER).map((q) => [q.issue, q.takenAt])).toEqual([[1, null]]);
        expect(store.notes()).toEqual([]);
        expect(noteCalls).toBe(0);
      });

      it("keeps raw error text out of the note and puts it in the log", async () => {
        await queued(card(1));
        startFails = () => new Error("fatal: /Users/x/secret-path");
        for (let i = 0; i < 3; i++) await take();
        const text = store.notes()[0]?.text ?? "";
        expect(text).toContain("crew action failed (Error)");
        expect(text).not.toContain("/Users/x");
        expect(logs[0]).toBe(
          `guido-1: could not take ${REPO}#1: crew action failed (Error): fatal: /Users/x/secret-path`,
        );
      });

      it("clears when the repo is no longer taken by rule", async () => {
        await queued(card(1));
        startFails = () => checkoutMissing();
        for (let i = 0; i < 3; i++) await take();
        expect(store.notes()).toHaveLength(1);
        config = makeConfig("draft");
        await refill();
        expect(store.notes()).toEqual([]);
      });
    });

    it("deals a card again when it was moved out of Ready and back since its failure", async () => {
      await queued(card(1), card(2));
      startFails = (issue) => (issue === 1 ? worktreeClash() : null);
      await take();
      await refill();
      expect(issues(SERVER)).toEqual([2]);
      store.replaceBoard(REPO, [card(1, { updatedAt: NOW + 30_000 }), card(2)]);
      await refill();
      expect(store.notes()).toEqual([]);
      expect(issues(SERVER)).toEqual([1, 2]);
    });

    it("keeps the dropped card out of later refills until it leaves Ready, then clears the note", async () => {
      await queued(card(1), card(2));
      startFails = (issue) => (issue === 1 ? worktreeClash() : null);
      await take();
      await refill();
      expect(issues(SERVER)).toEqual([2]);
      expect(store.notes()).toHaveLength(1);
      store.replaceBoard(REPO, [card(1, { status: "In progress", state: "in progress" }), card(2)]);
      await refill();
      expect(store.notes()).toEqual([]);
      store.replaceBoard(REPO, [card(1), card(2)]);
      await refill();
      expect(issues(SERVER)).toEqual([1, 2]);
    });
  });
});

describe("refillQueues: notes and races", () => {
  it("queues nothing for a card with three area labels and names all three", async () => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "area:web", "area:core"] })]);
    await refill();
    expect(issues(SERVER)).toEqual([]);
    expect(store.notes().map((n) => n.text)).toEqual([
      "mc#1 spans two areas (area:server, area:web, area:core); split it",
    ]);
  });

  it("skips the type:research label the setup creates", async () => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "type:research"] }), card(2)]);
    await refill();
    expect(issues(SERVER)).toEqual([2]);
  });

  it("does not queue a ticket whose run began while the rules were being read", async () => {
    store.replaceBoard(REPO, [card(1), card(2)]);
    await refill(async () => {
      store.upsertRun(run({ agentId: SERVER, ticket: `${REPO}#1` }));
      return rules;
    });
    expect(issues(SERVER)).toEqual([2]);
  });

  it("calls onNotes when a note is raised or cleared, not on every pass while it stays", async () => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "area:web"] })]);
    await refill();
    expect(noteCalls).toBe(1);
    await refill();
    await refill();
    expect(noteCalls).toBe(1);
    store.replaceBoard(REPO, [card(1)]);
    await refill();
    expect(noteCalls).toBe(2);
    await refill();
    expect(noteCalls).toBe(2);
  });

  describe("the two-areas question when the repo is out of reach", () => {
    const raised = async () => {
      store.replaceBoard(REPO, [card(1, { labels: ["area:server", "area:web"] })]);
      await refill();
      expect(store.notes()).toHaveLength(1);
    };

    it("clears when the repo leaves merge", async () => {
      await raised();
      config = makeConfig("draft");
      await refill();
      expect(store.notes()).toEqual([]);
    });

    it("clears when no crew session covers the repo", async () => {
      await raised();
      config = {
        ...config,
        crew: { ...(config.crew as NonNullable<CcConfig["crew"]>), sessions: [] },
      };
      await refill();
      expect(store.notes()).toEqual([]);
    });

    it("keeps while the rules cannot be read, and decides when they can", async () => {
      await raised();
      rules = new RepoRulesError("bad block");
      await refill();
      expect(store.notes()).toHaveLength(1);
      rules = RULES;
      store.replaceBoard(REPO, [card(1)]);
      await refill();
      expect(store.notes()).toEqual([]);
    });
  });
});

describe("away start quota", () => {
  const accountId = "claude-main";
  const reading = (window: "5h" | "7d", resetAt = NOW + DAY, pct = 20) =>
    store.addUsage({ accountId, window, at: NOW, resetAt, pct, source: "test" });
  it("holds unknown accounts, missing windows and reset readings only while away", () => {
    expect(awayQuotaUnknown(config, store, "missing", NOW)).toBe(false);
    store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
    expect(awayQuotaUnknown(config, store, "missing", NOW)).toBe(true);
    expect(awayQuotaUnknown(config, store, accountId, NOW)).toBe(true);
    reading("5h");
    expect(awayQuotaUnknown(config, store, accountId, NOW)).toBe(true);
    reading("7d");
    expect(awayQuotaUnknown(config, store, accountId, NOW)).toBe(false);
    expect(awayQuotaUnknown(config, store, accountId, NOW + DAY)).toBe(true);
  });
  it.each(["5h", "7d"] as const)(
    "treats an old %s reading as unknown despite collector success",
    async (window) => {
      store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
      store.replaceBoard(REPO, [card(1, { labels: ["area:server", "docs"] })]);
      for (const w of ["5h", "7d"] as const) {
        store.addUsage({
          accountId,
          window: w,
          at: w === window ? NOW - USAGE_STALE_MAX_MS - 1 : NOW,
          resetAt: NOW + DAY,
          pct: 20,
          source: "test",
        });
      }
      store.setStatus(`usage:${accountId}`, true, "rate limited");
      expect(awayQuotaUnknown(config, store, accountId, NOW - 1)).toBe(false);
      expect(awayQuotaUnknown(config, store, accountId, NOW)).toBe(true);
      await refill();
      await take();
      expect(started).toEqual([]);
      expect(issues(SERVER)).toEqual([1]);
    },
  );
  it("ignores a stale weekly reading for the away reserve", () => {
    store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
    reading("7d", NOW + DAY, AWAY_WEEKLY_STOP_PCT);
    expect(awayQuotaReserve(config, store, accountId, NOW + USAGE_STALE_MAX_MS)).toBe(true);
    expect(awayQuotaReserve(config, store, accountId, NOW + USAGE_STALE_MAX_MS + 1)).toBe(false);
  });
  it.each(["5h", "7d"] as const)("holds a start when %s has reset", async (window) => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "docs"] })]);
    store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
    reading("5h", window === "5h" ? NOW : NOW + DAY);
    reading("7d", window === "7d" ? NOW : NOW + DAY);
    await refill();
    await take();
    expect(started).toEqual([]);
    expect(issues(SERVER)).toEqual([1]);
  });
  it("holds missing quota before taking a queued ticket", async () => {
    store.replaceBoard(REPO, [card(1, { labels: ["area:server", "docs"] })]);
    store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
    await refill();
    await take();
    expect(started).toEqual([]);
    reading("5h");
    reading("7d");
    await take();
    expect(started.map((r) => r.issue)).toEqual([1]);
  });
  it("the 70% reserve does not stop resumes, reviews or watch", () => {
    store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
    reading("5h");
    reading("7d", NOW + DAY, AWAY_WEEKLY_STOP_PCT);
    expect(awayQuotaReserve(config, store, accountId, NOW)).toBe(true);
    expect(accountAtStop(config, store, accountId, NOW)).toBe(false);
  });
});

describe("pace alone does not hold work", () => {
  const accountId = "claude-main";
  const HOUR = 60 * 60_000;
  /** Six hours of weekly readings; 40 -> 60 projects past 100% at the reset a day on. */
  const week = (from: number, to: number, at = NOW) => {
    for (const [t, pct] of [
      [at - 6 * HOUR, from],
      [at, to],
    ] as const)
      store.addUsage({ accountId, window: "7d", at: t, resetAt: NOW + DAY, pct, source: "test" });
  };
  it("deals the ticket while the projection passes 100%: only the real stop holds", async () => {
    store.replaceBoard(REPO, [card(1)]);
    await refill();
    week(40, 60);
    await take();
    expect(started.map((r) => r.issue)).toEqual([1]);
    expect(accountHoldsNewWork(config, store, accountId, NOW)).toBe(false);
  });
});

it("focus restricts labels, lanes and stable ticket refs without widening area or hub lane", async () => {
  const crew = config.crew;
  const seat = crew?.sessions[0]?.seats[0];
  if (!crew || !seat) throw new Error("Missing seat");
  crew.lane = "work";
  store.replaceBoard(REPO, [
    card(1, { labels: ["area:server", "lane:work", "catalog"] }),
    card(2, { labels: ["area:server", "lane:work"] }),
    card(3, { labels: ["area:web", "lane:work", "catalog"] }),
    card(4, { labels: ["area:server", "lane:home", "catalog"] }),
    card(5, { status: "Backlog", labels: ["area:server", "lane:work", "catalog"] }),
  ]);
  seat.focus = "label:catalog";
  await refill();
  expect(issues(SERVER)).toEqual([1]);
  seat.focus = "mc#2 mc#3 mc#4";
  await refill();
  expect(issues(SERVER)).toEqual([2]);
  seat.focus = "lane:home";
  await refill();
  expect(issues(SERVER)).toEqual([]);
});

it("a changed focus prevents taking an old queued card", async () => {
  store.replaceBoard(REPO, [card(1)]);
  await refill();
  const seat = config.crew?.sessions[0]?.seats[0];
  if (!seat) throw new Error("Missing seat");
  seat.focus = "mc#2";
  await takeNext(takeDeps(), SERVER);
  expect(started).toEqual([]);
});

it("rechecks focus labels from GitHub before starting", async () => {
  store.replaceBoard(REPO, [{ ...card(1), labels: [...card(1).labels, "catalog"] }]);
  const seat = config.crew?.sessions[0]?.seats[0];
  if (!seat) throw new Error("Missing seat");
  seat.focus = "label:catalog";
  await refill();
  const deps = takeDeps();
  deps.readCard = async () => ({ ...card(1), labels: card(1).labels });
  await takeNext(deps, SERVER);
  expect(started).toEqual([]);
});

it("checks the current seat focus if reload replaces the seat during a fresh read", async () => {
  store.replaceBoard(REPO, [card(1)]);
  await refill();
  const deps = takeDeps();
  const read = deps.readCard;
  deps.readCard = async (repoId, issue) => {
    const seats = config.crew?.sessions[0]?.seats;
    const seat = seats?.[0];
    if (!seats || !seat) throw new Error("Missing seat");
    seats[0] = { ...seat, focus: "mc#2" };
    return read(repoId, issue);
  };
  await takeNext(deps, SERVER);
  expect(started).toEqual([]);
});

it.each(["mc#2", null, undefined, "removed"])(
  "uses current focus %s if reload replaces or removes a captured queue seat during a fetch",
  async (focus) => {
    const session = defined(config.crew).sessions[0];
    const index = session.seats.findIndex((s) => s.id === SERVER);
    const original = session.seats[index];
    original.focus = "mc#1";
    store.instructions.syncFocus(original, NOW - 1);
    store.replaceBoard(REPO, [card(1), card(2)]);
    let changed = false;
    let expected = store.instructions.focus(SERVER);
    await refill(undefined, async (_repo, n) => {
      if (!changed) {
        changed = true;
        if (focus === "removed") session.seats.splice(index, 1);
        else {
          const { focus: _old, ...base } = original;
          const current = focus === undefined ? base : { ...base, focus };
          session.seats.splice(index, 1, current);
          store.instructions.syncFocus(current, NOW);
          expected = store.instructions.focus(SERVER);
        }
      }
      return ticketWith(n, bodyOf(n) ?? "");
    });
    expect(issues(SERVER)).toEqual(focus === "removed" ? [] : focus === "mc#2" ? [2] : [1, 2]);
    expect(store.instructions.focus(SERVER)).toEqual(expected);
  },
);

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FLIGHT_MESSAGE_UNDELIVERED_MS, type FlightState, NEW_LOOP, type Run } from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CcConfig } from "../src/config.ts";
import { flightSignals } from "../src/flight/signals.ts";
import { Store } from "../src/store.ts";

const NOW = Date.parse("2026-11-28T23:30:00Z");
const MIN = 60_000;
const RUN = "guido-1:r2";

let dir: string;
let store: Store;

const config = {
  operator: { id: "op", timezone: "Europe/London" },
  accounts: [{ id: "claude-main", vendor: "claude", alertAt: 80, stopAt: 95 }],
  repos: [],
  loops: [],
  poll: { usageMinutes: 30, githubSeconds: 60 },
  crew: {
    worktrees: "/w",
    maxSeats: 4,
    sessions: [
      {
        id: "s",
        repoId: "mc",
        checkout: "/c",
        seats: [
          { id: "flight-1", role: "FLIGHT", accountId: "claude-main", area: [] },
          { id: "guido-1", role: "GUIDO", accountId: "claude-main", area: ["apps/server/**"] },
        ],
      },
    ],
  },
} as unknown as CcConfig;
const session = config.crew?.sessions[0];
if (session === undefined) throw new Error("no session");
const seats = [
  { id: "guido-1", loop: "build", free: false, atStop: false, area: [] },
] as unknown as FlightState["seats"];

const run: Run = {
  id: RUN,
  agentId: "guido-1",
  repoId: "mc",
  seq: 2,
  startedAt: NOW - 30 * MIN,
  endedAt: null,
  status: "running",
  sessionId: "cli",
  model: "opus",
  branch: "feature/7-x",
  ticket: "mc#7",
  costUsd: null,
  tokens: null,
  transcriptPath: "/x",
  prs: [],
  summary: null,
};

const undelivered = () =>
  flightSignals({ config, store, session, seats, now: NOW }).signals.filter(
    (s) => s.kind === "message_undelivered",
  );

const seatRow = (state: "running" | "idle", runId: string | null = RUN) =>
  store.setSeatSession({
    seatId: "guido-1",
    runId,
    cliSessionId: "cli",
    state,
    reason: null,
    worktree: "/w/guido-1",
    updatedAt: NOW - 20 * MIN,
  });

const send = (ago: number, extra: { targetRunId?: string; to?: string } = {}) => {
  const m = store.addComms({
    at: NOW - ago,
    from: "flight-1",
    to: extra.to ?? "guido-1",
    ticket: null,
    text: "Your workspace was full. Run terminal_run again.",
    label: "none",
    mentions: [],
    ...(extra.targetRunId === undefined ? {} : { targetRunId: extra.targetRunId }),
  });
  if (!m) throw new Error("not stored");
  return m.id;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-msg-undelivered-"));
  store = new Store(join(dir, "mc.sqlite"));
  store.upsertRun(run);
  store.setRunLoop(RUN, { ...NEW_LOOP, phase: "working" }, NOW - 30 * MIN);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a message an idle seat never took (#2342)", () => {
  it("wakes FLIGHT once it has waited 5 minutes, naming the seat, run and message", () => {
    seatRow("idle");
    const id = send(FLIGHT_MESSAGE_UNDELIVERED_MS - MIN);
    expect(undelivered()).toEqual([]);
    const late = send(FLIGHT_MESSAGE_UNDELIVERED_MS);
    const [signal, ...more] = undelivered();
    expect(more).toEqual([]);
    expect(signal?.key).toBe(`${RUN}:${late}`);
    expect(signal?.evidence).toContain("guido-1");
    expect(signal?.evidence).toContain(RUN);
    expect(signal?.evidence).toContain(late);
    expect(signal?.evidence).not.toContain(id);
  });

  it("raises nothing once the message is delivered", () => {
    seatRow("idle");
    const id = send(10 * MIN);
    store.markCommsDelivered(id, NOW - 9 * MIN);
    expect(undelivered()).toEqual([]);
  });

  it("raises nothing while the seat is in a turn: the message waits for its turn end", () => {
    seatRow("running");
    send(10 * MIN);
    expect(undelivered()).toEqual([]);
  });

  it("raises nothing for a seat with no run, a message from before the run, or one for another run", () => {
    seatRow("idle", null);
    const free = send(10 * MIN);
    expect(undelivered()).toEqual([]);
    store.markCommsDelivered(free, NOW);
    seatRow("idle");
    send(40 * MIN);
    send(10 * MIN, { targetRunId: "guido-1:r1" });
    send(10 * MIN, { to: "flight-1" });
    expect(undelivered()).toEqual([]);
  });
});

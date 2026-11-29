import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FLIGHT_REWORK_UNSENT_MS, type FlightState, fixKey, NEW_LOOP, type Run } from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CcConfig } from "../src/config.ts";
import { flightSignals, markFlightSignalsShown } from "../src/flight/signals.ts";
import { urgentChange } from "../src/flight/state.ts";
import { Store } from "../src/store.ts";

const NOW = Date.parse("2026-11-29T08:30:00Z");
const MIN = 60_000;
const RUN = "guido-1:r1";
const SHA = "e".repeat(40);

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
  seq: 1,
  startedAt: NOW - 300 * MIN,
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

const signals = (now = NOW) => flightSignals({ config, store, session, seats, now }).signals;
const unsent = (now = NOW) => signals(now).filter((s) => s.kind === "rework_unsent");

/** RETRO's round-1 review of the pushed sha, reported `ago` before now with `blocking` findings. */
function reviewed(ago: number, blocking = 2): number {
  const at = NOW - ago;
  const id = store.requestReview({
    authorRunId: RUN,
    repoId: "mc",
    seatId: "retro-cx",
    prNumber: 12,
    sha: SHA,
    epoch: 0,
    attempt: 1,
    round: 1,
    at: at - MIN,
  });
  if (id === null) throw new Error("review not queued");
  store.setReviewState(id, ["queued"], "running", { runId: `retro-cx:${id}`, at: at - MIN });
  store.recordFindings(id, `retro-cx:${id}`, {
    verdict: { spec: blocking > 0 ? "fail" : "pass", quality: "pass" },
    summary: "Review",
    findings: Array.from({ length: blocking }, (_, i) => ({
      severity: "Important" as const,
      file: "src/a.ts",
      line: i + 1,
      summary: `Issue ${i}`,
      scenario: "Example",
      fix: "Repair",
    })),
    at,
  });
  return id;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-rework-unsent-"));
  store = new Store(join(dir, "mc.sqlite"));
  store.upsertRun(run);
  store.setRunPush({ runId: RUN, sha: SHA, at: NOW - 200 * MIN });
  store.setRunLoop(RUN, { ...NEW_LOOP, phase: "review", prNumber: 12 }, NOW - 200 * MIN);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a blocking review whose rework was never sent", () => {
  it(`wakes FLIGHT once, ${FLIGHT_REWORK_UNSENT_MS / MIN} minutes after the review, naming the run and the review`, () => {
    const id = reviewed(FLIGHT_REWORK_UNSENT_MS);
    const raised = unsent();
    expect(raised).toEqual([
      expect.objectContaining({
        key: `${RUN}:${id}`,
        since: NOW - FLIGHT_REWORK_UNSENT_MS,
        told: false,
        evidence: expect.stringMatching(
          new RegExp(`run ${RUN} \\(mc#7\\).*review ${id} .*eeeeeee.*2 blocking`),
        ),
      }),
    ]);
    // FLIGHT is shown it: the next look still lists it, but as told, so it wakes FLIGHT no more
    markFlightSignalsShown(
      store,
      { repo: "mc", signals: raised, triage: [] } as unknown as FlightState,
      NOW,
    );
    expect(unsent(NOW + 5 * MIN)).toEqual([expect.objectContaining({ told: true })]);
  });

  it("wakes FLIGHT at once, without waiting out the gap after another wake", () => {
    const facts = (signals: string[]) => JSON.stringify({ signals });
    expect(urgentChange(facts([]), facts([`rework_unsent:${RUN}:5`]))).toBe(true);
  });

  it("does not wake FLIGHT before then", () => {
    reviewed(FLIGHT_REWORK_UNSENT_MS - MIN);
    expect(unsent()).toEqual([]);
  });

  it("raises nothing once the fix line went to the seat", () => {
    const id = reviewed(30 * MIN);
    store.claimLine(fixKey(RUN, 0, id), {
      runId: RUN,
      seatId: "guido-1",
      origin: "engine",
      text: "fix",
      at: NOW - 29 * MIN,
    });
    expect(unsent()).toEqual([]);
  });

  it("raises nothing for a review with no blocking findings", () => {
    reviewed(30 * MIN, 0);
    expect(unsent()).toEqual([]);
  });

  it("raises nothing for a run that has left review", () => {
    reviewed(30 * MIN);
    store.setRunLoop(RUN, { ...NEW_LOOP, phase: "working", prNumber: 12 }, NOW);
    expect(unsent()).toEqual([]);
  });

  it("raises nothing for an ended run", () => {
    reviewed(30 * MIN);
    store.setRunEnded(RUN, NOW, "failed", "engine");
    expect(unsent()).toEqual([]);
  });
});

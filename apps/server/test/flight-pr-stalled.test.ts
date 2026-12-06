import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CI_PASSED_EVENT_PREFIX,
  FLIGHT_READY_STALL_MS,
  FLIGHT_REVIEW_STALL_MS,
  type FlightState,
  NEW_LOOP,
  type PullRequestView,
  type Run,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CcConfig } from "../src/config.ts";
import { flightSignals, markFlightSignalsShown } from "../src/flight/signals.ts";
import { Store } from "../src/store.ts";

const NOW = Date.parse("2026-12-06T09:00:00Z");
const MIN = 60_000;
const RUN = "guido-1:r1";
const SHA = "c".repeat(40);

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
  startedAt: NOW - 600 * MIN,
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
const pr = (over: Partial<PullRequestView> = {}): PullRequestView => ({
  repoId: "mc",
  number: 12,
  title: "t",
  url: "https://github.com/o/mc/pull/12",
  branch: "feature/7-x",
  ticket: "mc#7",
  state: "open",
  isDraft: true,
  review: null,
  ci: "passing",
  createdAt: NOW - 500 * MIN,
  updatedAt: NOW - 500 * MIN,
  mergedAt: null,
  headSha: SHA,
  mergeable: "MERGEABLE",
  isCrossRepository: false,
  checks: [],
  ...over,
});
const stalled = (now = NOW) =>
  flightSignals({ config, store, session, seats, now }).signals.filter(
    (s) => s.kind === "pr_stalled",
  );

/** The run entered review `ago` before now; the loop's last event, if any, is `eventAgo` before now. */
function inReview(ago: number, eventAgo?: number): void {
  store.setRunLoop(RUN, { ...NEW_LOOP, phase: "ci", prNumber: 12 }, NOW - ago - MIN);
  store.setRunLoop(RUN, { ...NEW_LOOP, phase: "review", prNumber: 12 }, NOW - ago);
  if (eventAgo !== undefined)
    store.addLoopEvent(`${RUN}:0:something`, RUN, "something moved", NOW - eventAgo);
}
const ciPassed = (ago: number) =>
  store.addLoopEvent(
    `${RUN}:0:passed`,
    RUN,
    `${CI_PASSED_EVENT_PREFIX}${SHA.slice(0, 7)}`,
    NOW - ago,
  );
/** A review of the pushed sha, in `state`, with `blocking` findings once reported. */
function review(state: "running" | "reported", blocking = 0, ago = 0): number {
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
  if (state === "reported")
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
  dir = mkdtempSync(join(tmpdir(), "mc-pr-stalled-"));
  store = new Store(join(dir, "mc.sqlite"));
  store.upsertRun(run);
  store.setRunPush({ runId: RUN, sha: SHA, at: NOW - 300 * MIN });
  store.upsertPullRequests("mc", [pr()], NOW - MIN);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a green draft the engine has not marked ready", () => {
  it(`wakes FLIGHT once, ${FLIGHT_READY_STALL_MS / MIN} minutes after CI passed, naming the PR and the step`, () => {
    inReview(50 * MIN);
    ciPassed(FLIGHT_READY_STALL_MS);
    const raised = stalled();
    expect(raised).toEqual([
      expect.objectContaining({
        key: `${RUN}:${SHA}`,
        since: NOW - FLIGHT_READY_STALL_MS,
        told: false,
        evidence: expect.stringMatching(/PR #12 \(mc#7\).*ccccccc.*not marked it ready/),
      }),
    ]);
    markFlightSignalsShown(
      store,
      { repo: "mc", signals: raised, triage: [] } as unknown as FlightState,
      NOW,
    );
    expect(stalled(NOW + 5 * MIN)).toEqual([expect.objectContaining({ told: true })]);
  });

  it("does not wake FLIGHT before then", () => {
    inReview(50 * MIN);
    ciPassed(FLIGHT_READY_STALL_MS - MIN);
    expect(stalled()).toEqual([]);
  });

  it("clears once the engine marks the PR ready", () => {
    inReview(50 * MIN);
    ciPassed(45 * MIN);
    expect(stalled()).toHaveLength(1);
    store.upsertPullRequests("mc", [pr({ isDraft: false })], NOW);
    expect(stalled()).toEqual([]);
  });

  it("clears when the run moves on to a new head", () => {
    inReview(50 * MIN);
    ciPassed(45 * MIN);
    expect(stalled()).toHaveLength(1);
    store.upsertPullRequests("mc", [pr({ headSha: "d".repeat(40), ci: "pending" })], NOW);
    expect(stalled()).toEqual([]);
  });

  it("raises nothing while a review of the head is running", () => {
    inReview(50 * MIN);
    ciPassed(45 * MIN);
    review("running");
    expect(stalled()).toEqual([]);
  });

  it("raises nothing while a blocking review waits on the author's rework", () => {
    inReview(50 * MIN);
    ciPassed(45 * MIN);
    review("reported", 2, 40 * MIN);
    expect(stalled()).toEqual([]);
  });

  it("counts from a clean review when it came after CI passed", () => {
    inReview(50 * MIN);
    ciPassed(50 * MIN);
    review("reported", 0, 10 * MIN);
    expect(stalled()).toEqual([]);
    expect(stalled(NOW + 25 * MIN)).toEqual([expect.objectContaining({ since: NOW - 10 * MIN })]);
  });

  it("counts an accepted re-run's pass from its own event, not from the old head sighting", () => {
    store.setRunLoop(
      RUN,
      { ...NEW_LOOP, phase: "review", prNumber: 12, headSeenSha: SHA, headSeenAt: NOW - 200 * MIN },
      NOW - 50 * MIN,
    );
    store.addLoopEvent(
      `${RUN}:0:ruling-rerun:${SHA}`,
      RUN,
      `${CI_PASSED_EVENT_PREFIX}the re-run of ${SHA.slice(0, 7)}; FLIGHT accepted the ruling`,
      NOW - 10 * MIN,
    );
    expect(stalled()).toEqual([]);
    expect(stalled(NOW + 20 * MIN)).toEqual([expect.objectContaining({ since: NOW - 10 * MIN })]);
  });

  it("raises nothing for an ended run", () => {
    inReview(50 * MIN);
    ciPassed(45 * MIN);
    store.setRunEnded(RUN, NOW, "failed", "engine");
    expect(stalled()).toEqual([]);
  });
});

describe("a run in review that has stopped moving", () => {
  it(`wakes FLIGHT once, ${FLIGHT_REVIEW_STALL_MS / MIN} minutes in, naming the PR and the step`, () => {
    store.upsertPullRequests("mc", [pr({ ci: "pending" })], NOW - MIN);
    inReview(FLIGHT_REVIEW_STALL_MS);
    const raised = stalled();
    expect(raised).toEqual([
      expect.objectContaining({
        key: `${RUN}:${SHA}`,
        since: NOW - FLIGHT_REVIEW_STALL_MS,
        told: false,
        evidence: expect.stringMatching(/PR #12 \(mc#7\).*ccccccc.*no review/),
      }),
    ]);
    markFlightSignalsShown(
      store,
      { repo: "mc", signals: raised, triage: [] } as unknown as FlightState,
      NOW,
    );
    expect(stalled(NOW + 5 * MIN)).toEqual([expect.objectContaining({ told: true })]);
  });

  it("does not wake FLIGHT before then", () => {
    inReview(FLIGHT_REVIEW_STALL_MS - MIN);
    expect(stalled()).toEqual([]);
  });

  it("raises nothing when the loop had an event inside the hour", () => {
    inReview(2 * FLIGHT_REVIEW_STALL_MS, FLIGHT_REVIEW_STALL_MS - MIN);
    expect(stalled()).toEqual([]);
  });

  it("clears when a review of the head starts running", () => {
    inReview(2 * FLIGHT_REVIEW_STALL_MS);
    expect(stalled()).toHaveLength(1);
    review("running");
    expect(stalled()).toEqual([]);
  });

  it("clears when the run leaves review", () => {
    inReview(2 * FLIGHT_REVIEW_STALL_MS);
    expect(stalled()).toHaveLength(1);
    store.setRunLoop(RUN, { ...NEW_LOOP, phase: "working", prNumber: 12 }, NOW);
    expect(stalled()).toEqual([]);
  });
});

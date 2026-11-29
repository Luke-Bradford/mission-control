import { describe, expect, it } from "vitest";
import type { LoopAction, LoopSnapshot } from "../src/loop.ts";
import {
  CI_STUCK_MIN_MS,
  ciStuckKey,
  ciStuckLimitMs,
  ciStuckNoteKey,
  ciStuckText,
  MESSAGE_WAITING_TEXT,
  messageLineKey,
  NEW_LOOP,
  reconcile,
} from "../src/loop.ts";
import type { RunLoop } from "../src/types.ts";

const SHA = "aaaaaaa1111";
const REF = "owner/repo#7";
const MIN = 60_000;
const NOW = 1000 * MIN;
const WT = "/w/r1";

/**
 * In ci on its seat, idle: pushed `pushedAgo` ago, PR 12 open on the sha with `build` pending,
 * and pending since the push.
 */
function inCi(pushedAgo: number, over: Partial<LoopSnapshot> = {}, loop: Partial<RunLoop> = {}) {
  const s: LoopSnapshot = {
    runId: "r1",
    runStartedAt: 1000,
    loop: {
      ...NEW_LOOP,
      phase: "ci",
      reportedEvidenceId: 1,
      pushStartedAt: NOW - pushedAgo,
      cardFor: "ci:0",
      ciPending: { sha: SHA, at: NOW - pushedAgo },
      ...loop,
    },
    ticket: { ref: REF, title: "T", issue: 7 },
    now: NOW,
    tz: "UTC",
    hubStartedAt: 5000,
    seat: {
      call: "SULU",
      state: "idle",
      inTurn: false,
      lastTurnEndedAt: NOW - pushedAgo,
      resumedAt: null,
      quietTurns: 0,
      rateLimitedUntil: null,
      openQuestion: false,
      holdsRun: true,
    },
    evidence: { id: 1, at: 2000, ruling: false },
    evidenceCount: 1,
    headCommit: SHA,
    pushed: { sha: SHA, at: NOW - pushedAgo },
    pr: {
      number: 12,
      state: "open",
      headSha: SHA,
      ci: "pending",
      mergeable: "MERGEABLE",
      polledAt: NOW,
      checks: { failing: [], pending: ["build"], missing: [] },
      reviewStatus: "passing",
    },
    card: null,
    claimed: {},
    openNotes: [],
    lastEngineLineAt: null,
    tokens: 0,
    budget: 1000,
    ended: null,
    asideOk: false,
    ...over,
  };
  return s;
}

/** The same run off its seat: the seat holds another run, so the snapshot is not current. */
const aside = (s: LoopSnapshot): LoopSnapshot => ({
  ...s,
  loop: { ...s.loop, hold: { kind: null, reason: null, ended: false, worktree: WT, wake: false } },
  asideOk: true,
  seat: { ...s.seat, state: "stopped", inTurn: true, holdsRun: false },
});

const stuckLines = (a: LoopAction[]) => a.filter((x) => x.kind === "ci-stuck");

describe("CI pending past the repo's limit", () => {
  it("the limit is twice the repo's median CI time, never under 30 minutes", () => {
    expect(CI_STUCK_MIN_MS).toBe(30 * MIN);
    expect(ciStuckLimitMs(null)).toBe(30 * MIN);
    expect(ciStuckLimitMs(10 * MIN)).toBe(30 * MIN);
    expect(ciStuckLimitMs(25 * MIN)).toBe(50 * MIN);
  });

  it("waits quietly up to the limit", () => {
    const r = reconcile(inCi(30 * MIN, { ciMedianMs: 10 * MIN }));
    expect(stuckLines(r.actions)).toEqual([]);
    expect(r.actions.filter((x) => x.kind === "note")).toEqual([]);
  });

  it("past the limit wakes the author once, naming the stuck check, and tells FLIGHT", () => {
    const s = inCi(40 * MIN, { ciMedianMs: 10 * MIN });
    const r = reconcile(s);
    expect(r.loop.phase).toBe("ci");
    expect(stuckLines(r.actions)).toEqual([
      {
        kind: "ci-stuck",
        key: ciStuckKey("r1", SHA),
        sha: SHA,
        checks: ["build"],
        waitedMin: 40,
        limitMin: 30,
      },
    ]);
    const note = r.actions.find((x) => x.kind === "note");
    expect(note).toMatchObject({ key: ciStuckNoteKey("r1", SHA), noteKind: "flag" });
    expect(note?.kind === "note" ? note.text : "").toContain("build");
    // the line went: it is not sent again, and the flag stays while CI hangs
    const later = reconcile({
      ...s,
      now: NOW + 10 * MIN,
      loop: r.loop,
      claimed: { [ciStuckKey("r1", SHA)]: NOW },
      openNotes: [ciStuckNoteKey("r1", SHA)],
    });
    expect(stuckLines(later.actions)).toEqual([]);
    expect(later.actions.filter((x) => x.kind === "clear-note")).toEqual([]);
  });

  it("counts from when CI was first seen pending, not from the push", () => {
    // pushed an hour ago, but CI shows up pending only now (PR or checks were slow to start)
    const first = reconcile(inCi(60 * MIN, {}, { ciPending: null }));
    expect(stuckLines(first.actions)).toEqual([]);
    expect(first.loop.ciPending).toEqual({ sha: SHA, at: NOW });
    // just short of the limit from that first sighting: still quiet
    const before = reconcile({ ...inCi(60 * MIN), now: NOW + 30 * MIN, loop: first.loop });
    expect(stuckLines(before.actions)).toEqual([]);
    expect(before.loop.ciPending).toEqual({ sha: SHA, at: NOW });
    // past it: the author is woken, with the wait counted from the first sighting
    const after = reconcile({ ...inCi(60 * MIN), now: NOW + 31 * MIN, loop: before.loop });
    expect(stuckLines(after.actions)).toMatchObject([{ waitedMin: 31, limitMin: 30 }]);
  });

  it("drops the pending mark once CI finishes, and a new push starts it afresh", () => {
    const pending = inCi(10 * MIN);
    if (pending.pr === null) throw new Error("no PR");
    const done = reconcile({ ...pending, pr: { ...pending.pr, ci: "passing" } });
    expect(done.loop.ciPending ?? null).toBeNull();
    const NEW = "bbbbbbb2222";
    const moved = reconcile({
      ...pending,
      headCommit: NEW,
      pushed: { sha: NEW, at: NOW },
      pr: { ...pending.pr, headSha: NEW },
    });
    expect(moved.loop.ciPending).toEqual({ sha: NEW, at: NOW });
  });

  it("clears the flag once CI finishes", () => {
    const pending = inCi(40 * MIN, {
      openNotes: [ciStuckNoteKey("r1", SHA)],
      claimed: { [ciStuckKey("r1", SHA)]: NOW },
    });
    if (pending.pr === null) throw new Error("no PR");
    const s: LoopSnapshot = {
      ...pending,
      pr: { ...pending.pr, ci: "passing", checks: { failing: [], pending: [], missing: [] } },
    };
    const r = reconcile(s);
    expect(r.actions).toContainEqual({ kind: "clear-note", key: ciStuckNoteKey("r1", SHA) });
  });

  it("a run freed at CI is woken first, then gets the line, and is not set aside before it", () => {
    const off = aside(inCi(40 * MIN));
    const woke = reconcile(off);
    expect(woke.loop.hold).toMatchObject({ worktree: WT, wake: true });
    expect(woke.actions.map((x) => x.kind)).toContain("wake");
    expect(stuckLines(woke.actions)).toEqual([]);
    // back on its seat, idle: the line goes before the run leaves its seat again
    const back = inCi(40 * MIN, { asideOk: true }, { ...woke.loop, hold: null });
    const kinds = reconcile(back).actions.map((x) => x.kind);
    expect(kinds).toContain("ci-stuck");
    expect(kinds).not.toContain("set-aside");
  });

  it("the text names each stuck job and step", () => {
    const text = ciStuckText(
      SHA,
      40,
      30,
      [
        { job: "lint", step: "Fast-tier pytest" },
        { job: "e2e", step: null },
      ],
      ["lint", "e2e"],
    );
    expect(text).toContain("aaaaaaa");
    expect(text).toContain('lint at step "Fast-tier pytest"');
    expect(text).toContain("e2e");
    expect(text).toContain("40 minutes");
    expect(ciStuckText(SHA, 40, 30, [], ["build"])).toContain("build");
  });
});

describe("a message to a run freed at CI", () => {
  it("wakes it", () => {
    const off = aside(inCi(5 * MIN));
    expect(reconcile(off).loop.hold).toMatchObject({ wake: false });
    const r = reconcile({ ...off, waitingMessage: "comms:9" });
    expect(r.loop.hold).toMatchObject({ worktree: WT, wake: true });
    expect(r.actions.map((x) => x.kind)).toContain("wake");
    // back on its seat, idle: it is told to read the message before it can leave again
    const back = inCi(
      5 * MIN,
      { asideOk: true, waitingMessage: "comms:9" },
      { ...r.loop, hold: null },
    );
    const a = reconcile(back).actions;
    expect(a).toContainEqual({
      kind: "send",
      key: messageLineKey("r1", "comms:9"),
      text: MESSAGE_WAITING_TEXT,
    });
    expect(a.map((x) => x.kind)).not.toContain("set-aside");
    // the line went: the run may leave its seat again
    const sent = reconcile({ ...back, claimed: { [messageLineKey("r1", "comms:9")]: NOW } });
    expect(sent.actions.map((x) => x.kind)).toContain("set-aside");
  });
});

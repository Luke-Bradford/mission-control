// Register the shared mocks before importing the modules under test.
import "./supervisor-harness.ts";

import { describe, expect, it, vi } from "vitest";
import { type CheckRecorder, createCheckRecorder } from "../src/guard/check-runs.ts";
import { TestLock } from "../src/guard/lock.ts";
import { codexSupervisor } from "./codex-supervisor-harness.ts";
import { blockedHere, skipTestsIf } from "./sandbox-gaps.ts";
import { make, refusal, seatState, store, until } from "./supervisor-harness.ts";

skipTestsIf(await blockedHere("crew-run"));

const spy = () => {
  const calls: unknown[][] = [];
  const checks: CheckRecorder = {
    begin: async (k, c) => void calls.push(["begin", k, c]),
    end: async (k, ok) => void calls.push(["end", k, ok]),
    lockedBy: () => null,
    dropRun: (runId) => void calls.push(["drop", runId]),
    lost: () => false,
    drops: () => [],
    pending: () => [],
  };
  return { calls, checks };
};

describe("a Codex seat's check records", () => {
  it.each([
    [0, true],
    [1, false],
  ])(
    "starts a record at the command's approval and ends it with exit %s (ok = %s)",
    async (exitCode, ok) => {
      const { calls, checks } = spy();
      const { sup } = codexSupervisor({ command: "pnpm -s lint", exitCode }, { checks });
      sup.start();
      const { runId } = await sup.startRun("guido-1", 42);
      await until(() => expect(calls.some((c) => c[0] === "end")).toBe(true));
      const [begin, end] = calls.filter((c) => c[0] !== "drop");
      // the same call: the end names the id the begin did
      const key = begin?.[1];
      expect(key).toEqual({ runId, toolUseId: expect.any(String) });
      expect(begin).toEqual(["begin", key, "pnpm -s lint"]);
      expect(end).toEqual(["end", key, ok]);
      await until(() => expect(seatState("guido-1")).toBe("idle"));
      // the turn's end forgets any call that never reported
      expect(calls).toContainEqual(["drop", runId]);
      await sup.endRunByEngine(runId);
    },
  );
});

describe("a Codex seat's test-lock outcome (#1411)", () => {
  it.each([
    ["pnpm -s test", 0, "pass"],
    ["pnpm -s test", 1, "fail"],
    // tail's status, not the suite's: never pass
    ["pnpm -s test | tail -5", 0, "done"],
    ["pnpm -s test | tail -5", 1, "fail"],
  ])("ends the lock row for `%s` with exit %s as %s", async (command, exitCode, outcome) => {
    const lock = new TestLock({ holds: store });
    const { sup } = codexSupervisor({ command, exitCode }, { lock });
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42);
    await until(() => expect(store.lockRuns(0)[0]?.outcome).toBe(outcome));
    await sup.endRunByEngine(runId);
  });
});

describe("a seat interrupt and the run's check reservation (#2600)", () => {
  const HELD = "pnpm -s test:related";
  const NEXT = "pnpm -s vitest run a.test.ts";

  /** A run in a long turn with a check begun, whose process stays alive whatever the turn does. */
  async function midCheck(mode: string) {
    const checks = createCheckRecorder({
      store,
      checks: async () => [HELD],
      state: async () => ({ head: "abc", clean: true }),
      worktree: async () => "/work/trees/guido-1-42",
      processAlive: async () => true,
      pollMs: 5,
    });
    const interrupted = vi.spyOn(checks, "interrupted");
    const { sup } = make({ checks });
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42);
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    await sup.message("guido-1", `${mode} SLOW`.trim(), { interrupt: false });
    await until(() => expect(seatState("guido-1")).toBe("running"));
    const admit = (toolUseId: string, command: string) =>
      checks.admit?.({ runId, toolUseId }, command);
    expect(await admit("t1", HELD)).toBeNull();
    await checks.begin({ runId, toolUseId: "t1" }, HELD);
    expect(await admit("t2", NEXT)).toBe(HELD);
    return { sup, runId, checks, interrupted, admit };
  }

  it("admits the run's next test straight after an accepted interrupt", async () => {
    const { sup, runId, checks, interrupted, admit } = await midCheck("");
    await sup.interrupt("guido-1");
    expect(interrupted).toHaveBeenCalledWith(runId);
    expect(checks.pending(runId)).toEqual([]);
    expect(await admit("t3", NEXT)).toBeNull();
    await sup.endRunByEngine(runId);
  });

  it.each([
    ["REFUSEINT", 409],
    ["NOCONTROL", 504],
  ] as const)("keeps the reservation after a %s interrupt", async (mode, status) => {
    const { sup, runId, checks, interrupted, admit } = await midCheck(mode);
    expect((await refusal(sup.interrupt("guido-1"))).status).toBe(status);
    expect(interrupted).not.toHaveBeenCalled();
    expect(checks.pending(runId)).toEqual([HELD]);
    expect(await admit("t3", NEXT)).toBe(HELD);
    await sup.endRunByEngine(runId);
  });
});

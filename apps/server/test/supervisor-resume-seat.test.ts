// Register the shared mocks before importing the modules under test.
import "./supervisor-harness.ts";

import { join } from "node:path";
import { leaveSeat, NEW_LOOP } from "@mc/core";
import { describe, expect, it } from "vitest";
import { createFlightTools, type FlightToolsDeps } from "../src/flight/tools.ts";
import { blockedHere, skipTestsIf } from "./sandbox-gaps.ts";
import { bus, make, root, seatState, store, until } from "./supervisor-harness.ts";

skipTestsIf(await blockedHere("crew-run"));

describe("resume_seat on a working run whose process ended and left it off its seat (#2521)", () => {
  it("puts the same run back on its seat in its own worktree", async () => {
    const { sup, cfg } = make();
    cfg.crew?.sessions[0]?.seats.push({
      id: "flight-1",
      role: "FLIGHT",
      accountId: "claude-main",
      model: "haiku",
      area: [],
    });
    const repo = cfg.repos[0];
    if (repo) repo.flightPowers = "superuser";
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42, { loop: NEW_LOOP });
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    const worktree = join(root, "mc-crew", "guido-1-42");

    // the engine's shape: the run leaves its seat flagged to wake, then its process goes
    store.setRunLoop(runId, { ...NEW_LOOP, hold: leaveSeat(null, worktree, true) });
    expect(await sup.setAside(runId)).toEqual({ worktree });
    expect(store.seatSession("guido-1")?.runId).toBeNull();
    expect(store.run(runId)).toMatchObject({ endedAt: null, loop: { phase: "working" } });

    store.upsertRun({
      id: "flight-1:r",
      agentId: "flight-1",
      repoId: "mc",
      seq: 1,
      startedAt: Date.now(),
      endedAt: null,
      status: "running",
      sessionId: "cli",
      model: "haiku",
      branch: null,
      ticket: null,
      costUsd: null,
      tokens: null,
      transcriptPath: "/x",
      prs: [],
      summary: null,
    });
    store.setSeatSession({
      seatId: "flight-1",
      runId: "flight-1:r",
      cliSessionId: "cli",
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: Date.now(),
    });
    const tools = createFlightTools({
      config: cfg,
      store,
      bus,
      supervisor: sup,
      engine: { status: () => ({ on: true, note: null }) },
      now: () => Date.now(),
      log: () => {},
    } as unknown as FlightToolsDeps);
    const resume = tools.find((t) => t.name === "resume_seat");

    const result = await resume?.call(
      { seatId: "flight-1", runId: "flight-1:r" },
      { seat: "guido-1", basis: "its process ended mid-build" },
    );

    expect(result).toMatchObject({ text: expect.stringContaining("waking") });
    expect(result?.isError).toBeFalsy();
    expect(store.seatSession("guido-1")).toMatchObject({ runId, worktree });
    expect(store.run(runId)?.endedAt).toBeNull();
  });
});

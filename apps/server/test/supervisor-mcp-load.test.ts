// Register the shared mocks before importing the modules under test.
import "./supervisor-harness.ts";

import { FLIGHT_SIGNALS_SETTING, MC_TOOLS_NOT_LOADED } from "@mc/core";
import { describe, expect, it, vi } from "vitest";
import * as sessionDriver from "../src/runtime/session.ts";
import { blockedHere, skipTestsIf } from "./sandbox-gaps.ts";
import { make, seatState, store, until } from "./supervisor-harness.ts";

skipTestsIf(await blockedHere("crew-run"));

type Listener = (event: sessionDriver.SessionEvent) => void;

/** Every session the hub starts, with the listeners it attached. */
function fakeSessions() {
  const all: { listeners: Set<Listener> }[] = [];
  const launch = vi.spyOn(sessionDriver, "startSession").mockImplementation(() => {
    const listeners = new Set<Listener>();
    let alive = true;
    all.push({ listeners });
    const session: sessionDriver.CrewSession = {
      send: () => {},
      control: async () => ({}),
      close: async () => {
        alive = false;
        for (const l of [...listeners]) l({ kind: "exit", code: 0, signal: null });
        return 0;
      },
      detach: () => {},
      on: (l) => {
        listeners.add(l);
        return () => {
          listeners.delete(l);
        };
      },
      pid: undefined,
      get alive() {
        return alive;
      },
      ready: Promise.resolve(),
      lines: 0,
      closeSent: Promise.resolve(),
    };
    return session;
  });
  const pend = (n: number) => {
    for (const l of [...(all[n]?.listeners ?? [])]) l({ kind: "mcp-load-pending" });
  };
  const fail = (n: number) => {
    for (const l of [...(all[n]?.listeners ?? [])]) l({ kind: "mcp-load-failed", servers: ["mc"] });
  };
  return { all, launch, fail, pend };
}

const calls = () =>
  Object.values(
    JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").signals ?? {},
  ) as { kind: string; evidence: string }[];

describe("a seat run whose mc tools did not load", () => {
  it("is ended with the named reason and started again once", async () => {
    const s = fakeSessions();
    const { sup } = make();
    sup.start();
    try {
      const { runId } = await sup.startRun("guido-1", 42);
      s.fail(0);
      await until(() => expect(s.all).toHaveLength(2));
      expect(store.run(runId)).toMatchObject({ endedBy: "engine" });
      expect(store.run(runId)?.noReport?.error).toBe(MC_TOOLS_NOT_LOADED);
      expect(["starting", "running"]).toContain(seatState("guido-1"));
      expect(store.seatSession("guido-1")?.runId).not.toBe(runId);
      expect(calls()).toHaveLength(0);
    } finally {
      await sup.stopAll();
      s.launch.mockRestore();
    }
  });

  it("wakes FLIGHT and stays down after a second failure", async () => {
    const s = fakeSessions();
    const { sup } = make();
    sup.start();
    try {
      await sup.startRun("guido-1", 42);
      s.fail(0);
      await until(() => expect(s.all).toHaveLength(2));
      const second = store.seatSession("guido-1")?.runId;
      s.fail(1);
      await until(() => expect(calls()).toHaveLength(1));
      expect(calls()[0]).toMatchObject({ kind: "seat_call" });
      expect(calls()[0]?.evidence).toContain(MC_TOOLS_NOT_LOADED);
      expect(s.all).toHaveLength(2);
      expect(store.run(second ?? "")?.noReport?.error).toBe(MC_TOOLS_NOT_LOADED);
      expect(seatState("guido-1")).toBe("error");
      expect(store.seatSession("guido-1")?.reason).toContain(MC_TOOLS_NOT_LOADED);
    } finally {
      await sup.stopAll();
      s.launch.mockRestore();
    }
  });

  it("treats an mc still pending after the window as failed and starts again", async () => {
    const s = fakeSessions();
    const { sup } = make({ mcpPendingMs: 100 });
    sup.start();
    try {
      const { runId } = await sup.startRun("guido-1", 42);
      s.pend(0);
      await until(() => expect(s.all).toHaveLength(2));
      expect(store.run(runId)?.noReport?.error).toBe(MC_TOOLS_NOT_LOADED);
    } finally {
      await sup.stopAll();
      s.launch.mockRestore();
    }
  });

  it("leaves a pending mc alone once its tools are listed", async () => {
    const s = fakeSessions();
    const { sup } = make({ mcpPendingMs: 300 });
    sup.start();
    try {
      const { runId } = await sup.startRun("guido-1", 42);
      s.pend(0);
      sup.mcpToolsListed?.(runId);
      await new Promise((r) => setTimeout(r, 600));
      expect(s.all).toHaveLength(1);
      expect(store.run(runId)?.endedAt).toBeNull();
    } finally {
      await sup.stopAll();
      s.launch.mockRestore();
    }
  });

  it("leaves a run alone when its tools were listed before the init that says mc is pending", async () => {
    const s = fakeSessions();
    const { sup } = make({ mcpPendingMs: 100 });
    sup.start();
    try {
      const { runId } = await sup.startRun("guido-1", 42);
      sup.mcpToolsListed?.(runId);
      s.pend(0);
      await new Promise((r) => setTimeout(r, 500));
      expect(s.all).toHaveLength(1);
      expect(store.run(runId)?.endedAt).toBeNull();
    } finally {
      await sup.stopAll();
      s.launch.mockRestore();
    }
  });

  it("does not end or restart a run that is no fresh ticket run: the seat errors and FLIGHT is called", async () => {
    const s = fakeSessions();
    const { sup } = make();
    sup.start();
    try {
      const { runId } = await sup.startRun("guido-1", 42);
      // a run that is no fresh ticket run (a review, a resume, a watch) keeps what it holds: only a
      // fresh ticket run starts over
      (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db
        .prepare("UPDATE runs SET ticket = NULL WHERE id = ?")
        .run(runId);
      s.fail(0);
      await until(() => expect(calls()).toHaveLength(1));
      expect(s.all).toHaveLength(1);
      expect(store.run(runId)?.endedAt).toBeNull();
      expect(seatState("guido-1")).toBe("error");
    } finally {
      await sup.stopAll();
      s.launch.mockRestore();
    }
  });
});

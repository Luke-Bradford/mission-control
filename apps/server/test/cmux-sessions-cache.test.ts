import { describe, expect, it } from "vitest";
import { type CmuxAgent, createCmuxSessionsCache, parseCmuxEvent } from "../src/runtime/cmux.ts";

/** A `cmux sessions` stand-in that counts its calls and settles when told. */
function counted() {
  let calls = 0;
  const pending: Array<{ resolve: (a: CmuxAgent[]) => void; reject: (e: Error) => void }> = [];
  return {
    get calls() {
      return calls;
    },
    fetch: () => {
      calls++;
      return new Promise<CmuxAgent[]>((resolve, reject) => pending.push({ resolve, reject }));
    },
    settle: () => {
      for (const p of pending.splice(0)) p.resolve([]);
    },
    fail: () => {
      for (const p of pending.splice(0)) p.reject(new Error("cmux sessions failed"));
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the hub's shared cmux sessions reading", () => {
  it("starts at most 12 cmux sessions calls in 60 s with 11 seats polling every second", async () => {
    let now = 0;
    const cache = createCmuxSessionsCache({ now: () => now });
    const cmux = counted();
    for (; now < 60_000; now += 1000) {
      // every seat's driver and a second cmux client ask in the same second
      const reads = Array.from({ length: 12 }, () => cache.read(cmux.fetch));
      cmux.settle();
      await Promise.all(reads);
    }
    expect(cmux.calls).toBeLessThanOrEqual(12);
    expect(cmux.calls).toBeGreaterThanOrEqual(11);
  });

  it("makes callers wait for the call in flight rather than start another", async () => {
    let now = 0;
    const cache = createCmuxSessionsCache({ now: () => now });
    const cmux = counted();
    const first = cache.read(cmux.fetch);
    now = 6000;
    const second = cache.read(cmux.fetch);
    expect(cmux.calls).toBe(1);
    cmux.settle();
    expect(await first).toEqual([]);
    expect(await second).toEqual([]);
  });

  it("refreshes a second after cmux reports a session change, inside the per-minute cap", async () => {
    let now = 0;
    const cache = createCmuxSessionsCache({ now: () => now });
    const cmux = counted();
    const read = async () => {
      const r = cache.read(cmux.fetch);
      cmux.settle();
      await r;
    };
    await read();
    now = 500;
    cache.changed();
    await read();
    expect(cmux.calls).toBe(1);
    now = 1000;
    await read();
    expect(cmux.calls).toBe(2);
    // a stream of changes still keeps to 12 calls a minute
    for (now = 2000; now < 60_000; now += 1000) {
      cache.changed();
      await read();
    }
    expect(cmux.calls).toBe(12);
  });

  it("tries a failed call again after a second, not on every ask", async () => {
    let now = 0;
    const cache = createCmuxSessionsCache({ now: () => now });
    const cmux = counted();
    const failed = cache.read(cmux.fetch);
    cmux.fail();
    await expect(failed).rejects.toThrow("cmux sessions failed");
    await tick();
    now = 500;
    await expect(cache.read(cmux.fetch)).rejects.toThrow("cmux sessions failed");
    expect(cmux.calls).toBe(1);
    now = 1000;
    const again = cache.read(cmux.fetch);
    cmux.settle();
    expect(await again).toEqual([]);
    expect(cmux.calls).toBe(2);
  });
});

describe("cmux session events", () => {
  it("reads a Claude lifecycle hook as a session change and ignores tool hooks", () => {
    expect(
      parseCmuxEvent('{"category":"agent","name":"agent.hook.Stop","workspace_id":"one"}'),
    ).toEqual({ kind: "session", workspaceId: "one" });
    expect(parseCmuxEvent('{"category":"agent","name":"agent.hook.UserPromptSubmit"}')).toEqual({
      kind: "session",
      workspaceId: null,
    });
    expect(parseCmuxEvent('{"category":"agent","name":"agent.hook.PreToolUse"}')).toBeNull();
  });
});

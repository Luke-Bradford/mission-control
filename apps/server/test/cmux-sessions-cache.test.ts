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

/** Start times that break the hub's limits: two less than 5 s apart, or 13 in a 60 s window. */
function overLimit(starts: number[]): string[] {
  const out: string[] = [];
  starts.forEach((t, n) => {
    const prev = starts[n - 1];
    if (prev !== undefined && t - prev < 5000) out.push(`${prev} and ${t} under 5 s apart`);
    if (starts.filter((s) => s > t - 60_000 && s <= t).length > 12) out.push(`13 by ${t}`);
  });
  return out;
}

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
  });

  it("makes callers wait for the call in flight rather than start another", async () => {
    let now = 0;
    const cache = createCmuxSessionsCache({ now: () => now });
    const cmux = counted();
    const first = cache.read(cmux.fetch);
    now = 10_000;
    const second = cache.read(cmux.fetch);
    expect(cmux.calls).toBe(1);
    cmux.settle();
    expect(await first).toEqual([]);
    expect(await second).toEqual([]);
  });

  it("reads a change within 10 s with no event, and within 5 s of one", async () => {
    let now = 0;
    const cache = createCmuxSessionsCache({ now: () => now });
    const cmux = counted();
    const starts: number[] = [];
    const fetch = () => {
      starts.push(now);
      return cmux.fetch();
    };
    const read = async () => {
      const r = cache.read(fetch);
      cmux.settle();
      await r;
    };
    await read();
    for (now = 1000; now <= 10_000; now += 1000) await read();
    expect(starts.at(-1)).toBeLessThanOrEqual(10_000);
    expect(starts.at(-1)).toBeGreaterThan(0);
    const before = starts.length;
    const changedAt = now;
    cache.changed();
    for (; now <= changedAt + 5000; now += 1000) await read();
    expect(starts.length).toBe(before + 1);
    expect(overLimit(starts)).toEqual([]);
  });

  it("keeps to the limits under a stream of session events, and still reads a late change within 10 s", async () => {
    let now = 0;
    const cache = createCmuxSessionsCache({ now: () => now });
    const cmux = counted();
    const starts: number[] = [];
    const fetch = () => {
      starts.push(now);
      return cmux.fetch();
    };
    // 11 seats each send a lifecycle event and poll every second for two minutes
    for (; now < 120_000; now += 1000) {
      const reads = Array.from({ length: 11 }, () => {
        cache.changed();
        return cache.read(fetch);
      });
      cmux.settle();
      await Promise.all(reads);
    }
    expect(overLimit(starts)).toEqual([]);
    // the budget is spent; a session changes now and is read within 10 s
    const changedAt = now;
    cache.changed();
    for (; now <= changedAt + 10_000; now += 1000) {
      const r = cache.read(fetch);
      cmux.settle();
      await r;
    }
    expect(starts.filter((t) => t > changedAt && t <= changedAt + 10_000).length).toBeGreaterThan(
      0,
    );
    expect(overLimit(starts)).toEqual([]);
  });

  it("tries a failed call again 5 s on, not on every ask", async () => {
    let now = 0;
    const cache = createCmuxSessionsCache({ now: () => now });
    const cmux = counted();
    const failed = cache.read(cmux.fetch);
    cmux.fail();
    await expect(failed).rejects.toThrow("cmux sessions failed");
    await tick();
    now = 4000;
    await expect(cache.read(cmux.fetch)).rejects.toThrow("cmux sessions failed");
    expect(cmux.calls).toBe(1);
    now = 5000;
    const again = cache.read(cmux.fetch);
    cmux.settle();
    expect(await again).toEqual([]);
    expect(cmux.calls).toBe(2);
  });

  it("caches a scoped batch, including workspaces without an agent", async () => {
    let now = 0;
    const cache = createCmuxSessionsCache({ now: () => now });
    const global = counted();
    const scoped = counted();
    const scopedStarts: number[] = [];
    const read = async () => {
      const initial = cache.read(global.fetch);
      global.settle();
      await initial;
      const missing = cache.readScoped(() => {
        scopedStarts.push(now);
        return scoped.fetch();
      });
      scoped.settle();
      await missing;
    };

    // A plain shell has no agent, so every page poll asks for the same missing workspace.
    for (; now < 10_000; now += 1000) await read();

    expect(scopedStarts).toEqual([0, 9000]);
    expect(overLimit(scopedStarts)).toEqual([]);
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

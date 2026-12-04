import { describe, expect, it, vi } from "vitest";
import { type Cmux, CmuxError, readOnlyCmux } from "../src/runtime/cmux.ts";

const WRITES = [
  "ensureWorkspaceGroup",
  "addToWorkspaceGroup",
  "focus",
  "agentMessage",
  "openBrowser",
  "newWorkspace",
  "newPane",
  "closePane",
  "sendPane",
  "send",
  "sendKey",
  "close",
  "setStatus",
  "clearStatus",
  "linkPr",
  "clearPr",
  "notify",
] as const;
const READS = [
  "ping",
  "workspaces",
  "workspaceGroups",
  "statuses",
  "inbox",
  "paneAlive",
  "readPane",
  "agents",
  "readScreen",
] as const;

function recording(): { inner: Cmux; calls: string[] } {
  const calls: string[] = [];
  const inner = new Proxy(
    {},
    {
      get: (_t, name: string) =>
        vi.fn(async () => {
          calls.push(name);
          return "read";
        }),
    },
  ) as Cmux;
  return { inner, calls };
}

describe("readOnlyCmux", () => {
  it.each(WRITES)("refuses %s and never reaches cmux", async (name) => {
    const { inner, calls } = recording();
    const cmux = readOnlyCmux(inner);
    await expect(
      (cmux[name] as (...a: unknown[]) => Promise<unknown>)("a", "b", "c"),
    ).rejects.toBeInstanceOf(CmuxError);
    expect(calls).toEqual([]);
  });

  it.each(READS)("passes %s through", async (name) => {
    const { inner, calls } = recording();
    await (readOnlyCmux(inner)[name] as (...a: unknown[]) => Promise<unknown>)("a", 1);
    expect(calls).toEqual([name]);
  });
});

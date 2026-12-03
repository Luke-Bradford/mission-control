import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endCodexCmuxView, startCodexCmuxView } from "../src/runtime/codex-cmux-view.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("Codex cmux view", () => {
  it("renders the hub transcript in the seat panel and leaves an idle note", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-codex-cmux-view-"));
    const sendPane = vi.fn(async () => {});
    const cmux = {
      panels: vi.fn(async () => [{ id: "seat-panel", type: "terminal", url: null }]),
      sendPane,
    };
    const transcript = join(dir, "run.jsonl");
    const state = join(dir, "view-state");

    await startCodexCmuxView({ cmux, workspace: "seat", transcript, state });
    expect(sendPane).toHaveBeenCalledWith("seat-panel", expect.stringContaining("tail -n 80"));
    expect(readFileSync(state, "utf8")).toBe("running\n");

    endCodexCmuxView(state, new Date("2026-12-03T14:00:00.000Z"));
    expect(readFileSync(state, "utf8")).toBe("idle since 2026-12-03T14:00:00.000Z\n");
  });
});

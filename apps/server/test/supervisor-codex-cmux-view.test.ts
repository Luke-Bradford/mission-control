// Register the shared mocks before importing the modules under test.
import "./supervisor-harness.ts";

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cmuxSeatWorkspaceKey } from "../src/runtime/cmux-seat-workspaces.ts";
import { codexCmuxViewKey } from "../src/runtime/codex-cmux-view.ts";
import { codexSupervisor } from "./codex-supervisor-harness.ts";
import { blockedHere, skipTestsIf } from "./sandbox-gaps.ts";
import { clone, dir, store, until } from "./supervisor-harness.ts";

skipTestsIf(await blockedHere("crew-run"));

describe("a Codex seat's cmux view", () => {
  it("starts a read-only view and leaves its idle note when the run ends", async () => {
    const cmuxState = join(dir, "codex-cmux-view.json");
    writeFileSync(
      cmuxState,
      JSON.stringify({
        workspaces: [
          { id: "seat", ref: "workspace:2", name: "guido-1 · mc", cwd: clone, command: "zsh" },
        ],
        panels: [{ id: "seat-panel", workspace_id: "seat", type: "terminal" }],
      }),
    );
    store.setSetting("cmux.seat-workspaces", JSON.stringify({ "guido-1": "seat" }));
    store.setSetting(cmuxSeatWorkspaceKey("guido-1"), "seat");
    const { sup } = codexSupervisor({ holdTurn: true }, { cmuxState });
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42);
    await until(() => expect(store.getSetting(codexCmuxViewKey(runId))).not.toBeNull());
    const state = store.getSetting(codexCmuxViewKey(runId)) as string;
    await until(() =>
      expect(readFileSync(cmuxState, "utf8")).toContain("--experimental-strip-types"),
    );
    await sup.endRunByEngine(runId);
    await until(() => expect(readFileSync(state, "utf8")).toMatch(/^idle since /));
    expect(store.getSetting(codexCmuxViewKey(runId))).toBeNull();
  });
});

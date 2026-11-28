import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentIds, type CcConfig } from "../src/config.ts";
import { endUnconfiguredRuns, UNCONFIGURED_RUN_REASON } from "../src/runtime/unconfigured-runs.ts";
import { Store } from "../src/store.ts";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const DAY = 24 * 60 * 60_000;

let dir: string;
let store: Store;
let config: CcConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-unconfigured-"));
  store = new Store(join(dir, "mc.sqlite"));
  config = {
    operator: { id: "operator", timezone: "Europe/London" },
    accounts: [{ id: "claude-main", vendor: "claude", alertAt: 85, stopAt: 95 }],
    repos: [{ id: "shop-app", github: "o/shop-app", project: 2, statusMap: {}, autonomy: "draft" }],
    loops: [
      {
        id: "shop-app-ta",
        repoId: "shop-app",
        kind: "ta-loop",
        accountId: "claude-main",
        stateDir: join(dir, "ta"),
        worktree: join(dir, "wt"),
        launchdLabel: "x",
      },
    ],
    poll: { usageMinutes: 30, githubSeconds: 60 },
  };
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function seed(id: string, agentId: string, over: Partial<Run> = {}): Run {
  const r: Run = {
    id,
    agentId,
    repoId: "shop-app",
    seq: 1,
    startedAt: NOW - 20 * DAY,
    endedAt: null,
    status: "running",
    sessionId: null,
    model: null,
    branch: null,
    ticket: null,
    costUsd: null,
    tokens: null,
    transcriptPath: join(dir, `${id}.log`),
    prs: [],
    summary: null,
    reviewId: null,
    ...over,
  };
  store.upsertRun(r);
  return r;
}

describe("endUnconfiguredRuns", () => {
  it("ends a removed loop's open run, so its ticket no longer counts as having a run", () => {
    seed("studio-builder:20261107-231150", "studio-builder", { ticket: "shop-app#1573" });
    seed("shop-app-ta:1", "shop-app-ta", { ticket: "shop-app#7" });
    expect(store.activeTickets().has("shop-app#1573")).toBe(true);

    const ended = endUnconfiguredRuns({ agents: new Set(agentIds(config)), store, at: NOW });

    expect(ended).toEqual(["studio-builder:20261107-231150"]);
    const gone = store.run("studio-builder:20261107-231150");
    expect(gone?.endedAt).toBe(NOW);
    expect(gone?.endedBy).toBe("hub");
    expect(store.run("shop-app-ta:1")?.endedAt).toBeNull();
    expect(store.activeTickets().has("shop-app#1573")).toBe(false);
    expect(store.activeTickets().has("shop-app#7")).toBe(true);
    expect(store.hubEvents(0).map((e) => e.text)).toEqual([
      `Ended run studio-builder:20261107-231150 (shop-app#1573): ${UNCONFIGURED_RUN_REASON}.`,
    ]);
  });

  const aside = (id: string, agentId: string) =>
    seed(id, agentId, {
      ticket: "shop-app#9",
      loop: {
        phase: "review",
        hold: { kind: null, reason: null, ended: false, worktree: "/w", wake: false },
      },
    } as Partial<Run>);

  it("ends a removed seat's set-aside run through the supervisor's path, endedBy hub", () => {
    aside("guido-9:1", "guido-9");
    const asked: string[] = [];
    const ended = endUnconfiguredRuns({
      agents: new Set(agentIds(config)),
      store,
      at: NOW,
      endAside: (id) => {
        asked.push(id);
        store.setRunEnded(id, NOW, "ok", "hub");
        return true;
      },
    });
    expect(ended).toEqual(["guido-9:1"]);
    expect(asked).toEqual(["guido-9:1"]);
    expect(store.run("guido-9:1")).toMatchObject({ endedAt: NOW, endedBy: "hub", status: "ok" });
    expect(store.hubEvents(0).map((e) => e.text)).toEqual([
      `Ended run guido-9:1 (shop-app#9): ${UNCONFIGURED_RUN_REASON}.`,
    ]);
  });

  it("leaves a set-aside run the supervisor does not end, and a busy agent's run", () => {
    aside("guido-9:1", "guido-9");
    seed("guido-8:1", "guido-8", { ticket: "shop-app#8" });
    const agents = new Set(agentIds(config));
    expect(endUnconfiguredRuns({ agents, store, at: NOW, busy: () => true })).toEqual([]);
    expect(endUnconfiguredRuns({ agents, store, at: NOW, busy: (id) => id === "guido-8" })).toEqual(
      [],
    );
    expect(
      endUnconfiguredRuns({ agents, store, at: NOW, endAside: () => false, busy: () => true }),
    ).toEqual([]);
    expect(store.run("guido-9:1")?.endedAt).toBeNull();
    expect(store.run("guido-8:1")?.endedAt).toBeNull();
    expect(store.hubEvents(0)).toEqual([]);
  });
});

describe("activeTickets for configured agents", () => {
  it("ignores the open runs of agents that are not configured", () => {
    seed("studio-builder:1", "studio-builder", { ticket: "shop-app#1573" });
    seed("shop-app-ta:1", "shop-app-ta", { ticket: "shop-app#7" });
    const configured = store.activeTickets(["shop-app-ta"]);
    expect(configured.has("shop-app#1573")).toBe(false);
    expect(configured.has("shop-app#7")).toBe(true);
  });
});

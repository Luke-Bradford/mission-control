import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cmuxSeatWorkspaceKey,
  reconcileCmuxSeatWorkspaces,
} from "../src/runtime/cmux-seat-workspaces.ts";
import { CREW_TERMINAL_STATE_SETTING } from "../src/sessions/terminal.ts";
import { Store } from "../src/store.ts";
import { fakeCmux } from "./fake-cmux-harness.ts";

const refOf = (state: ReturnType<ReturnType<typeof fakeCmux>["state"]>, id: string | null) =>
  state.workspaces?.find((workspace) => workspace.id === id)?.ref;

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("durable cmux seat workspaces", () => {
  it("keeps one owned workspace per configured seat and leaves operator workspaces alone", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    const fake = fakeCmux(dir, { workspaces: [{ id: "operator", name: "Notes" }] });
    const seats = [
      { id: "flight-1", repo: "mission-control", cwd: dir },
      { id: "guido-1", repo: "mission-control", cwd: dir },
    ];
    await reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" });
    await reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" });
    const state = fake.state();
    expect(state.workspaces?.filter((workspace) => workspace.name !== "Notes")).toHaveLength(3);
    expect(state.workspaces?.find((workspace) => workspace.id === "operator")?.name).toBe("Notes");
    expect(state.groups?.[0]).toMatchObject({ external_id: "mission-control" });
    expect(state.groups?.[0]?.member_workspace_refs).toEqual([
      state.groups?.[0]?.anchor_workspace_ref,
      refOf(state, store.getSetting(cmuxSeatWorkspaceKey("flight-1"))),
      refOf(state, store.getSetting(cmuxSeatWorkspaceKey("guido-1"))),
    ]);
    expect(state.groups?.[0]?.member_workspace_refs).not.toContain("operator");
    expect(state.panes).toContainEqual({
      ws: state.workspaces?.find(
        (workspace) => workspace.ref === state.groups?.[0]?.anchor_workspace_ref,
      )?.id,
      type: "browser",
      url: "http://hub.test",
    });
    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [seats[0] as (typeof seats)[number]],
      hubUrl: "http://hub.test",
    });
    expect(fake.state().closed).toContain(store.getSetting(cmuxSeatWorkspaceKey("guido-1")));
    store.close();
  });

  it("serializes overlapping reconciliation", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    const fake = fakeCmux(dir, { workspaces: [{ id: "operator", name: "Notes" }] });
    const seats = [
      { id: "flight-1", repo: "mission-control", cwd: dir },
      { id: "guido-1", repo: "mission-control", cwd: dir },
    ];
    await Promise.all([
      reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" }),
      reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" }),
    ]);
    const state = fake.state();
    expect(state.groups).toHaveLength(1);
    expect(state.workspaces?.filter((workspace) => workspace.name !== "Notes")).toHaveLength(3);
    expect(state.groups?.[0]?.member_workspace_refs).toEqual([
      state.groups?.[0]?.anchor_workspace_ref,
      refOf(state, store.getSetting(cmuxSeatWorkspaceKey("flight-1"))),
      refOf(state, store.getSetting(cmuxSeatWorkspaceKey("guido-1"))),
    ]);
    expect(state.groups?.[0]?.member_workspace_refs).not.toContain("operator");
    store.close();
  });

  it("replaces only the stored legacy anchor with cmux's group anchor", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    store.setSetting("cmux.mission-control-anchor", "legacy-anchor");
    const fake = fakeCmux(dir, {
      workspaces: [
        { id: "operator", ref: "workspace:1", name: "Notes" },
        { id: "group-anchor", ref: "workspace:2", name: "Mission Control" },
        { id: "legacy-anchor", ref: "workspace:3", name: "Mission Control" },
      ],
      groups: [
        {
          ref: "workspace_group:1",
          external_id: "mission-control",
          name: "Mission Control",
          anchor_workspace_ref: "workspace:2",
          member_workspace_refs: ["workspace:2", "workspace:3"],
        },
      ],
    });
    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [{ id: "flight-1", repo: "mission-control", cwd: dir }],
      hubUrl: "http://hub.test",
    });
    const state = fake.state();
    expect(state.closed).toEqual(["legacy-anchor"]);
    expect(state.workspaces?.some((workspace) => workspace.id === "operator")).toBe(true);
    expect(state.groups?.[0]?.member_workspace_refs).toEqual([
      "workspace:2",
      refOf(state, store.getSetting(cmuxSeatWorkspaceKey("flight-1"))),
    ]);
    expect(state.panes).toContainEqual({
      ws: "group-anchor",
      type: "browser",
      url: "http://hub.test",
    });
    store.close();
  });

  it("reuses a newly created workspace after its first group add fails", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    const fake = fakeCmux(dir, { failGroupAddOnce: true });
    const seats = [{ id: "guido-1", repo: "mission-control", cwd: dir }];
    await expect(
      reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" }),
    ).rejects.toThrow(/workspace-group add/);
    const workspace = store.getSetting(cmuxSeatWorkspaceKey("guido-1"));
    expect(workspace).not.toBeNull();
    await reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" });
    const state = fake.state();
    expect(
      state.workspaces?.filter((item) => item.name === "guido-1 · mission-control"),
    ).toHaveLength(1);
    expect(state.groups?.[0]?.member_workspace_refs).toContain(refOf(state, workspace));
    store.close();
  });

  it("retries browser setup after its first open fails", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    const fake = fakeCmux(dir, { failBrowserOnce: true });
    const seats = [{ id: "guido-1", repo: "mission-control", cwd: dir }];
    await expect(
      reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" }),
    ).rejects.toThrow(/new-pane/);
    await reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" });
    const state = fake.state();
    expect(state.panes).toContainEqual({
      ws: state.workspaces?.find(
        (workspace) => workspace.ref === state.groups?.[0]?.anchor_workspace_ref,
      )?.id,
      type: "browser",
      url: "http://hub.test",
    });
    store.close();
  });

  it("restores idle status and the last ticket when it replaces a missing workspace", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    const fake = fakeCmux(dir, {});
    const seats = [{ id: "guido-1", repo: "mission-control", cwd: dir }];
    await reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" });
    const first = store.getSetting(cmuxSeatWorkspaceKey("guido-1"));
    store.setSetting("cmux.seat-ticket:guido-1", "mc#2278");
    await fake.cmux.close(first as string);
    await reconcileCmuxSeatWorkspaces({ cmux: fake.cmux, store, seats, hubUrl: "http://hub.test" });
    const replacement = store.getSetting(cmuxSeatWorkspaceKey("guido-1"));
    expect(replacement).not.toBe(first);
    expect(fake.state().statuses?.[replacement as string]?.["mc-seat"]).toBe("Idle · mc#2278");
    store.close();
  });

  it("keeps a live seat's Running status through reconciliation", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    const fake = fakeCmux(dir, {
      workspaces: [{ id: "seat", ref: "workspace:1", name: "guido-1 · mission-control" }],
      statuses: { seat: { "mc-seat": "Running · mc#2278" } },
    });
    store.setSetting("cmux.seat-workspaces", JSON.stringify({ "guido-1": "seat" }));
    store.setSetting(cmuxSeatWorkspaceKey("guido-1"), "seat");
    store.setSetting("cmux.seat-ticket:guido-1", "mc#2278");
    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [{ id: "guido-1", repo: "mission-control", cwd: dir }],
      hubUrl: "http://hub.test",
    });
    expect(fake.state().statuses?.seat?.["mc-seat"]).toBe("Running · mc#2278");
    store.close();
  });

  it("removes restored extra and stale app panels while keeping the seat panel", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    const fake = fakeCmux(dir, {
      workspaces: [
        { id: "seat", ref: "workspace:1", name: "guido-1 · mission-control" },
        { id: "operator", ref: "workspace:2", name: "Notes" },
      ],
      panels: [
        { id: "restored-session", workspace_id: "seat", type: "terminal" },
        { id: "restored-extra", workspace_id: "seat", type: "terminal" },
        { id: "restored-stale-app", workspace_id: "seat", type: "terminal" },
        { id: "operator-panel", workspace_id: "operator", type: "terminal" },
      ],
    });
    store.setSetting("cmux.seat-workspaces", JSON.stringify({ "guido-1": "seat" }));
    store.setSetting(cmuxSeatWorkspaceKey("guido-1"), "seat");

    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [{ id: "guido-1", repo: "mission-control", cwd: dir }],
      hubUrl: "http://hub.test",
    });

    expect(fake.state().closedSurfaces).toEqual(["restored-extra", "restored-stale-app"]);
    expect(fake.state().closedSurfaces).not.toContain("restored-session");
    expect(fake.state().closedSurfaces).not.toContain("operator-panel");
    store.close();
  });

  it("keeps the seat's recorded terminal pane and closes only an unknown panel", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    const fake = fakeCmux(dir, {
      workspaces: [{ id: "seat", ref: "workspace:1", name: "guido-1 · mission-control" }],
      panels: [
        { id: "session", workspace_id: "seat", type: "terminal" },
        { id: "terminal-pane", workspace_id: "seat", type: "terminal" },
        { id: "unknown", workspace_id: "seat", type: "terminal" },
      ],
    });
    store.setSetting("cmux.seat-workspaces", JSON.stringify({ "guido-1": "seat" }));
    store.setSetting(cmuxSeatWorkspaceKey("guido-1"), "seat");
    store.setSetting(
      CREW_TERMINAL_STATE_SETTING,
      JSON.stringify([
        { seat: "guido-1", surface: "terminal-pane", worktree: dir, workspace: "seat" },
      ]),
    );

    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [{ id: "guido-1", repo: "mission-control", cwd: dir }],
      hubUrl: "http://hub.test",
    });

    expect(fake.state().closedSurfaces).toEqual(["unknown"]);
    store.close();
  });

  it("keeps only the live hub page in the owned anchor workspace", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    store.setSetting("cmux.mission-control-anchor", "anchor");
    store.setSetting("cmux.mission-control-browser-anchor", "anchor");
    const fake = fakeCmux(dir, {
      workspaces: [{ id: "anchor", ref: "workspace:1", name: "Mission Control" }],
      groups: [
        {
          ref: "workspace_group:1",
          external_id: "mission-control",
          name: "Mission Control",
          anchor_workspace_ref: "workspace:1",
          member_workspace_refs: ["workspace:1"],
        },
      ],
      panels: [
        { id: "hub", workspace_id: "anchor", type: "browser", url: "http://hub.test" },
        { id: "stray", workspace_id: "anchor", type: "browser", url: "http://stray.test" },
      ],
    });

    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [],
      hubUrl: "http://hub.test",
    });

    expect(fake.state().closedSurfaces).toEqual(["stray"]);
    store.close();
  });

  it("keeps a hub sub-route and recreates a missing anchor browser", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    store.setSetting("cmux.mission-control-anchor", "anchor");
    store.setSetting("cmux.mission-control-browser-anchor", "anchor");
    const fake = fakeCmux(dir, {
      workspaces: [{ id: "anchor", ref: "workspace:1", name: "Mission Control" }],
      groups: [
        {
          ref: "workspace_group:1",
          external_id: "mission-control",
          name: "Mission Control",
          anchor_workspace_ref: "workspace:1",
          member_workspace_refs: ["workspace:1"],
        },
      ],
      panels: [
        { id: "hub", workspace_id: "anchor", type: "browser", url: "http://hub.test/tickets/1/" },
      ],
    });
    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [],
      hubUrl: "http://hub.test",
    });
    expect(fake.state().closedSurfaces ?? []).toEqual([]);
    fake.patch((state) => {
      state.panels = [];
    });
    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [],
      hubUrl: "http://hub.test",
    });
    expect(fake.state().panes).toContainEqual({
      ws: "anchor",
      type: "browser",
      url: "http://hub.test",
    });
    store.close();
  });

  it("opens the hub page before closing an anchor's only terminal", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    store.setSetting("cmux.mission-control-anchor", "anchor");
    const fake = fakeCmux(dir, {
      workspaces: [{ id: "anchor", ref: "workspace:1", name: "Mission Control" }],
      groups: [
        {
          ref: "workspace_group:1",
          external_id: "mission-control",
          name: "Mission Control",
          anchor_workspace_ref: "workspace:1",
          member_workspace_refs: ["workspace:1"],
        },
      ],
      panels: [{ id: "t1", workspace_id: "anchor", type: "terminal" }],
    });
    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [],
      hubUrl: "http://hub.test",
    });
    const calls = fake.log().map((argv) => argv.join(" "));
    expect(calls.findIndex((call) => call.includes("new-pane"))).toBeLessThan(
      calls.findIndex((call) => call.includes("close-surface")),
    );
    expect(fake.state().panes).toContainEqual({
      ws: "anchor",
      type: "browser",
      url: "http://hub.test",
    });
    store.close();
  });

  it("keeps live app panes and one browser tab at the app address", async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-seat-group-"));
    const store = new Store(join(dir, "mc.sqlite"));
    const fake = fakeCmux(dir, {
      workspaces: [{ id: "seat", ref: "workspace:1", name: "guido-1 · mission-control" }],
      panels: [
        { id: "session", workspace_id: "seat", type: "terminal" },
        { id: "live-app", workspace_id: "seat", type: "terminal" },
        {
          id: "app-browser",
          workspace_id: "seat",
          type: "browser",
          url: "http://127.0.0.1:3000/page",
        },
        {
          id: "extra-browser",
          workspace_id: "seat",
          type: "browser",
          url: "http://127.0.0.1:3000/other",
        },
      ],
    });
    store.setSetting("cmux.seat-workspaces", JSON.stringify({ "guido-1": "seat" }));
    store.setSetting(cmuxSeatWorkspaceKey("guido-1"), "seat");
    await reconcileCmuxSeatWorkspaces({
      cmux: fake.cmux,
      store,
      seats: [{ id: "guido-1", repo: "mission-control", cwd: dir }],
      hubUrl: "http://hub.test",
      appLayout: () => ({ "guido-1": { panes: ["live-app"], urls: ["http://127.0.0.1:3000"] } }),
    });
    expect(fake.state().closedSurfaces).toEqual(["extra-browser"]);
    store.close();
  });
});

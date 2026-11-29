import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cmuxSeatWorkspaceKey,
  reconcileCmuxSeatWorkspaces,
} from "../src/runtime/cmux-seat-workspaces.ts";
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
});

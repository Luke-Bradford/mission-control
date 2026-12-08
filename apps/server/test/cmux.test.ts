import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createCmux,
  parseAgents,
  parseCmuxEvent,
  parseHookSessions,
  parseInbox,
  parsePanels,
  parsePanes,
  parseStatuses,
  parseWindows,
  parseWorkspaceGroups,
  parseWorkspaces,
} from "../src/runtime/cmux.ts";
import { commandOf, fakeCmux } from "./fake-cmux-harness.ts";

describe("cmux parsers", () => {
  it("reads workspace lifecycle events and rejects unrelated lines", () => {
    expect(
      parseCmuxEvent(
        '{"type":"event","name":"workspace.created","workspace_id":"one","id":"event-one"}',
      ),
    ).toEqual({
      kind: "created",
      workspaceId: "one",
    });
    expect(
      parseCmuxEvent(
        '{"type":"event","name":"workspace.closed","workspace_id":"two","id":"event-two"}',
      ),
    ).toEqual({
      kind: "closed",
      workspaceId: "two",
    });
    expect(parseCmuxEvent('{"type":"sidebar.metadata.updated"}')).toBeNull();
    expect(parseCmuxEvent("not json")).toBeNull();
  });
  it("reads a workspace's folder under any of its names", () => {
    expect(
      parseWorkspaces(
        JSON.stringify({
          workspaces: [
            { id: "a", title: "pricing", cwd: "/w/a" },
            { id: "b", title: "shop", current_directory: "/w/b" },
            { id: "c", title: "bare" },
            { title: "no id" },
          ],
        }),
      ),
    ).toEqual([
      { id: "a", name: "pricing", cwd: "/w/a" },
      { id: "b", name: "shop", cwd: "/w/b" },
      { id: "c", name: "bare", cwd: null },
    ]);
  });

  it("reads an agent's folder", () => {
    const [agent] = parseAgents(
      JSON.stringify({
        sessions: [
          { session_id: "s", agent_lifecycle: "needsInput", workspace_id: "w", cwd: "/w" },
        ],
      }),
    );
    expect(agent).toMatchObject({ lifecycle: "needsInput", cwd: "/w", pid: null });
  });

  it("reads statuses as JSON or as lines", () => {
    expect(parseStatuses("app=http://localhost:5173\ntask: migrating\nnote\tok\n")).toEqual({
      app: "http://localhost:5173",
      task: "migrating",
      note: "ok",
    });
    expect(parseStatuses(JSON.stringify([{ key: "app", value: "http://x" }]))).toEqual({
      app: "http://x",
    });
    expect(parseStatuses(JSON.stringify({ statuses: { task: { value: "busy" } } }))).toEqual({
      task: "busy",
    });
    expect(parseStatuses("")).toEqual({});
    expect(parseStatuses("No status entries")).toEqual({});
  });

  it("reads inbox messages with their workspace and whether they are read", () => {
    expect(
      parseInbox(
        JSON.stringify({
          messages: [
            { workspace_id: "w", text: "hi", state: "delivered" },
            { to: { workspaceId: "v" }, body: "old", state: "read" },
            { text: "nowhere" },
          ],
        }),
      ),
    ).toEqual([
      { workspaceId: "w", text: "hi", read: false },
      { workspaceId: "v", text: "old", read: true },
    ]);
  });

  it("reads real cmux's inbox rows, which name the workspace as the recipient", () => {
    expect(
      parseInbox(
        JSON.stringify({
          messages: [
            {
              id: "m1",
              recipient_workspace_id: "w",
              body: "hi",
              state: "delivered",
              read_at: null,
            },
            { id: "m2", recipientWorkspaceId: "v", body: "old", read_at: "2026-11-25T10:00:00Z" },
          ],
        }),
      ),
    ).toEqual([
      { workspaceId: "w", text: "hi", read: false },
      { workspaceId: "v", text: "old", read: true },
    ]);
  });

  it("reads list-panels' surfaces by ref, not by their uuid, with no url", () => {
    const text = JSON.stringify({
      surfaces: [
        { id: "8a1b2c3d-0000-4000-8000-000000000001", ref: "surface:3", type: "terminal" },
        { id: "9c2d3e4f-0000-4000-8000-000000000002", ref: "surface:4", type: "browser" },
      ],
    });
    expect(parsePanels(text)).toEqual([
      { id: "surface:3", type: "terminal", url: null },
      { id: "surface:4", type: "browser", url: null },
    ]);
  });

  it("still reads the older panels shape, with its url", () => {
    expect(
      parsePanels(JSON.stringify({ panels: [{ id: "p1", type: "browser", url: "http://x" }] })),
    ).toEqual([{ id: "p1", type: "browser", url: "http://x" }]);
  });

  it("reads the windows cmux has open", () => {
    expect(
      parseWindows(
        JSON.stringify({ windows: [{ id: "w1", index: 0 }, { window_id: "w2" }, { index: 2 }] }),
      ),
    ).toEqual(["w1", "w2"]);
    expect(parseWindows(JSON.stringify([{ uuid: "w3" }]))).toEqual(["w3"]);
    expect(parseWindows("not json")).toEqual([]);
  });

  it("reads groups and their stable workspace membership", () => {
    expect(
      parseWorkspaceGroups(
        JSON.stringify({
          groups: [
            {
              id: "mission-control",
              external_id: "mission-control",
              name: "Mission Control",
              workspace_ids: ["anchor", "guido"],
            },
          ],
        }),
      ),
    ).toEqual([
      {
        id: "mission-control",
        externalId: "mission-control",
        name: "Mission Control",
        anchorWorkspaceId: "anchor",
        workspaceIds: ["anchor", "guido"],
      },
    ]);
  });

  it("reads cmux 0.65.2 group refs against workspace UUIDs", () => {
    expect(
      parseWorkspaceGroups(
        JSON.stringify({
          groups: [
            {
              ref: "workspace_group:7",
              external_id: "mission-control",
              name: "Mission Control",
              anchor_workspace_ref: "workspace:10",
              member_workspace_refs: ["workspace:10", "workspace:11"],
              anchor_workspace_is_generated: true,
            },
          ],
        }),
        new Map([
          ["workspace:10", "anchor-uuid"],
          ["workspace:11", "seat-uuid"],
        ]),
      ),
    ).toEqual([
      {
        id: "workspace_group:7",
        externalId: "mission-control",
        name: "Mission Control",
        anchorWorkspaceId: "anchor-uuid",
        workspaceIds: ["anchor-uuid", "seat-uuid"],
      },
    ]);
  });
});

describe("cmux agent sessions", () => {
  it("rejects a hook-session file from an unknown format version", () => {
    expect(
      parseHookSessions(
        JSON.stringify({
          version: 2,
          sessions: [{ sessionId: "current", agentLifecycle: "running", workspaceId: "workspace" }],
        }),
      ),
    ).toBeNull();
  });

  it("rejects hook-session rows when none are valid cmux agents", () => {
    expect(
      parseHookSessions(JSON.stringify({ version: 1, sessions: [{ unknown: "row" }] })),
    ).toBeNull();
  });

  it("rejects hook-session rows when any row is not a valid cmux agent", () => {
    expect(
      parseHookSessions(
        JSON.stringify({
          version: 1,
          sessions: [
            { sessionId: "current", agentLifecycle: "running", workspaceId: "workspace" },
            { unknown: "row" },
          ],
        }),
      ),
    ).toBeNull();
  });

  it("skips background-work-pending hook rows as cmux sessions does, keeping the file", () => {
    // the live file holds rows cmux saved after a Stop with background work still running;
    // `cmux sessions` lists them too and parseAgents has always left them out
    expect(
      parseHookSessions(
        JSON.stringify({
          version: 1,
          sessions: {
            current: { sessionId: "current", agentLifecycle: "running", workspaceId: "workspace" },
            waiting: {
              sessionId: "waiting",
              agentLifecycle: "backgroundWorkPending",
              workspaceId: "workspace",
            },
          },
        }),
      ),
    ).toEqual([
      {
        sessionId: "current",
        lifecycle: "running",
        workspaceId: "workspace",
        pid: null,
        transcriptPath: null,
        cwd: null,
      },
    ]);
  });

  it("reads hook session records without starting cmux sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-cmux-hook-sessions-"));
    try {
      const hookSessions = join(dir, "claude-hook-sessions.json");
      writeFileSync(
        hookSessions,
        JSON.stringify({
          version: 1,
          sessions: {
            current: {
              sessionId: "current",
              agentLifecycle: "running",
              pid: 42,
              workspaceId: "operator-workspace",
              transcriptPath: "/operator/transcript.jsonl",
              cwd: "/operator",
            },
          },
        }),
      );
      const fake = fakeCmux(dir, { sessions: [] }, undefined, { hookSessionsFile: hookSessions });

      await expect(fake.cmux.agents()).resolves.toEqual([
        {
          sessionId: "current",
          lifecycle: "running",
          pid: 42,
          workspaceId: "operator-workspace",
          transcriptPath: "/operator/transcript.jsonl",
          cwd: "/operator",
        },
      ]);
      expect(fake.log().filter((args) => commandOf(args) === "sessions")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to cmux sessions when the hook state is unreadable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-cmux-hook-sessions-fallback-"));
    try {
      const fake = fakeCmux(
        dir,
        {
          sessions: [
            {
              session_id: "fallback",
              lifecycle: "idle",
              pid: 8,
              workspace_id: "workspace",
              transcript_path: null,
            },
          ],
        },
        undefined,
        { hookSessionsFile: join(dir, "missing.json") },
      );

      await expect(fake.cmux.agents()).resolves.toMatchObject([
        { sessionId: "fallback", workspaceId: "workspace" },
      ]);
      expect(fake.log().filter((args) => commandOf(args) === "sessions")).toEqual([
        ["sessions", "--agent", "claude", "--json", "--limit", "1000"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to cmux sessions when the hook state cannot be parsed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-cmux-hook-sessions-invalid-"));
    try {
      const hookSessions = join(dir, "claude-hook-sessions.json");
      writeFileSync(hookSessions, "not JSON");
      const fake = fakeCmux(
        dir,
        {
          sessions: [
            {
              session_id: "fallback",
              lifecycle: "idle",
              pid: 8,
              workspace_id: "workspace",
              transcript_path: null,
            },
          ],
        },
        undefined,
        { hookSessionsFile: hookSessions },
      );

      await expect(fake.cmux.agents()).resolves.toMatchObject([
        { sessionId: "fallback", workspaceId: "workspace" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("workspace groups", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-group-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("uses cmux 0.65.2's group styling command forms", async () => {
    const fake = fakeCmux(dir, {});
    await fake.cmux.ensureWorkspaceGroup({
      name: "Mission Control",
      externalId: "mission-control",
      color: "#3b82f6",
      icon: "satellite",
    });
    expect(fake.log()).toEqual(
      expect.arrayContaining([
        ["workspace-group", "pin", "workspace_group:1"],
        ["workspace-group", "set-color", "workspace_group:1", "--hex", "#3b82f6"],
        ["workspace-group", "set-icon", "workspace_group:1", "--symbol", "satellite"],
      ]),
    );
  });

  it("reads panes from cmux", () => {
    expect(
      parsePanes(JSON.stringify({ panes: [{ id: "pane:1" }, { pane_id: "pane:2" }] })),
    ).toEqual(["pane:1", "pane:2"]);
  });
});

describe("workspace groups", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-group-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("uses cmux 0.65.2's group styling command forms", async () => {
    const fake = fakeCmux(dir, {});
    await fake.cmux.ensureWorkspaceGroup({
      name: "Mission Control",
      externalId: "mission-control",
      color: "#3b82f6",
      icon: "satellite",
    });
    expect(fake.log()).toEqual(
      expect.arrayContaining([
        ["workspace-group", "pin", "workspace_group:1"],
        ["workspace-group", "set-color", "workspace_group:1", "--hex", "#3b82f6"],
        ["workspace-group", "set-icon", "workspace_group:1", "--symbol", "satellite"],
      ]),
    );
  });
});

describe("closing a workspace", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-close-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const open = (linger: number, closeWaitMs: number) =>
    fakeCmux(
      dir,
      { linger, workspaces: [{ id: "old", ref: "workspace:1", name: "flight-1 · FLIGHT" }] },
      undefined,
      { closeWaitMs },
    );

  it("answers only once cmux stops listing it", async () => {
    const f = open(600, 5000);
    const t0 = Date.now();
    await f.cmux.close("old");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(500);
    expect((await f.cmux.workspaces()).map((w) => w.id)).not.toContain("old");
    // a start after it never meets the old workspace of the same name
    await f.cmux.newWorkspace({ name: "flight-1 · FLIGHT", cwd: dir, command: "true" });
    expect(f.state().sameName ?? []).toEqual([]);
  });

  it("fails while cmux still lists it after the wait", async () => {
    const f = open(60_000, 300);
    await expect(f.cmux.close("old")).rejects.toThrow(/still lists workspace old/);
  });
});

describe("send", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-send-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("passes --force before the text only when asked, and answers busy over a draft without it (#2526)", async () => {
    const f = fakeCmux(dir, { draft: true });
    await expect(f.cmux.send("ws-1", "hello")).resolves.toBe("busy");
    await expect(f.cmux.send("ws-1", "hello", true)).resolves.toBe("sent");
    const sends = f.log().filter((argv) => commandOf(argv) === "send");
    const tails = sends.map((argv) => argv.slice(argv.indexOf("send")));
    expect(tails).toEqual([
      ["send", "--paste", "--workspace", "ws-1", "--", "hello"],
      ["send", "--paste", "--workspace", "ws-1", "--force", "--", "hello"],
    ]);
  });
});

describe("terminal panes", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mc-cmux-pane-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("opens, types into, reads and closes one surface with the flags cmux takes", async () => {
    const f = fakeCmux(dir, { screens: { "surface:9": "one\ntwo\nthree" } });
    const surface = await f.cmux.newPane("ws-1", "/crew/it's", "pnpm dev");
    expect(surface).toBe("surface:9");
    await f.cmux.sendPane(surface, "bash /tmp/run.sh");
    await expect(f.cmux.readPane(surface, 2)).resolves.toBe("two\nthree");
    await f.cmux.closePane("ws-1", surface);
    const calls = f.log().map((argv) => argv.slice(argv.indexOf(commandOf(argv))));
    expect(calls).toContainEqual([
      "new-pane",
      "--type",
      "terminal",
      "--workspace",
      "ws-1",
      "--focus",
      "false",
      "--command",
      "cd '/crew/it'\\''s' && pnpm dev",
    ]);
    expect(calls).toContainEqual([
      "send",
      "--paste",
      "--surface",
      "surface:9",
      "--",
      "bash /tmp/run.sh",
    ]);
    expect(calls).toContainEqual(["send-key", "--surface", "surface:9", "--", "enter"]);
    expect(calls).toContainEqual(["read-screen", "--surface", "surface:9", "--lines", "2"]);
    expect(calls).toContainEqual([
      "close-surface",
      "--workspace",
      "ws-1",
      "--surface",
      "surface:9",
      "--force",
    ]);
  });

  it("fails when cmux names no surface for a new pane", async () => {
    const f = fakeCmux(dir, { paneSays: "OK" });
    await expect(f.cmux.newPane("ws-1", dir, "true")).rejects.toThrow(/named no surface/);
  });

  it("opens a terminal tab when the workspace has no split space", async () => {
    const f = fakeCmux(dir, { noSpace: true, paneIds: ["pane:4"] });
    await expect(f.cmux.newPane("ws-1", dir, "pnpm dev")).resolves.toBe("surface:10");
    const calls = f.log().map((argv) => argv.slice(argv.indexOf(commandOf(argv))));
    expect(calls).toContainEqual(["list-panes", "--workspace", "ws-1"]);
    expect(calls).toContainEqual([
      "new-surface",
      "--type",
      "terminal",
      "--pane",
      "pane:4",
      "--workspace",
      "ws-1",
      "--working-directory",
      dir,
      "--focus",
      "false",
      "--command",
      "pnpm dev",
    ]);
  });

  it("reports an exited shell as an unusable terminal pane", async () => {
    const f = fakeCmux(dir, { surfaceHealth: "surface:9 [shell_exited]" });
    await expect(f.cmux.paneAlive("ws-1", "surface:9")).resolves.toBe(false);
    expect(f.log().map(commandOf)).toContain("surface-health");
  });

  it("does not confuse a surface ID with a longer exited surface ID", async () => {
    const f = fakeCmux(dir, { surfaceHealth: "surface:1 [healthy]\nsurface:10 [shell_exited]" });
    await expect(f.cmux.paneAlive("ws-1", "surface:1")).resolves.toBe(true);
  });
});

describe("linking a pull request", () => {
  it("runs cmux pr and cmux pr clear from the workspace's checkout (#2343)", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "mc-cmux-pr-")));
    const out = join(dir, "calls");
    try {
      // `cmux pr` takes the repository from its working directory: the fake records it
      const cmux = createCmux(["/bin/sh", "-c", `echo "$(pwd) $*" >> "${out}"`, "cmux"]);
      await cmux.linkPr("ws", "https://example.test/pull/1", dir);
      await cmux.clearPr("ws", dir);
      expect(readFileSync(out, "utf8").trim().split("\n")).toEqual([
        `${dir} pr https://example.test/pull/1 --workspace ws`,
        `${dir} pr clear --workspace ws`,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

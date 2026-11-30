import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SIDEBAR_KEYS } from "@mc/core";
import { describe, expect, it, vi } from "vitest";
import { ChangeBus } from "../src/bus.ts";
import type { Cmux } from "../src/runtime/cmux.ts";
import { applyCmuxSessionEvent, startCmuxEvents } from "../src/sessions/events.ts";
import { createSessions } from "../src/sessions/sessions.ts";
import { createSessionSidebar } from "../src/sessions/sidebar.ts";
import { Store } from "../src/store.ts";

const row = (over: Record<string, unknown> = {}) => ({
  id: "workspace",
  name: "operator",
  owner: "operator" as const,
  folder: null,
  repo: null,
  repoKey: null,
  state: "working" as const,
  since: 0,
  lastLine: null,
  status: null,
  app: null,
  inbox: { unread: 0, newest: null },
  check: null,
  branch: "feature/2262-cmux-sidebar",
  ticket: { number: 2262, repoId: "mc" },
  pr: {
    number: 1,
    url: "https://example.test/pull/1",
    isDraft: false,
    ci: "pending" as const,
    review: null,
  },
  ...over,
});

describe("cmux sidebar", () => {
  it("refreshes sessions from lifecycle events and restarts a stopped stream", async () => {
    vi.useFakeTimers();
    try {
      let resolveEnd!: () => void;
      let firstLine: ((line: string) => void) | undefined;
      const starts = vi.fn((_cursor: string, onLine: (line: string) => void) => {
        firstLine = onLine;
        return {
          stop: vi.fn(),
          ended: new Promise<void>((resolve) => {
            resolveEnd = resolve;
          }),
        };
      });
      const changed = vi.fn();
      const events = startCmuxEvents({
        cmux: { events: starts },
        cursorFile: "/tmp/cursor",
        onChange: changed,
      });
      expect(starts).toHaveBeenCalledTimes(1);
      if (firstLine === undefined) throw new Error("cmux events callback was not registered");
      firstLine(
        '{"type":"event","name":"workspace.created","workspace_id":"new","id":"event-new"}',
      );
      expect(changed).toHaveBeenCalledWith({ kind: "created", workspaceId: "new" });
      resolveEnd();
      await vi.advanceTimersByTimeAsync(5000);
      expect(starts).toHaveBeenCalledTimes(2);
      events.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes an opened and closed workspace reach a fresh page view within two seconds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-cmux-events-"));
    const old = "11111111-1111-4111-8111-111111111111";
    const added = "22222222-2222-4222-8222-222222222222";
    let workspaces = [{ id: old, name: "old", cwd: null }];
    let stall = false;
    let stallAgents = false;
    const cmux = {
      ping: async () => "up" as const,
      workspaces: async () => workspaces,
      agents: async () => (stallAgents ? await new Promise<never>(() => {}) : []),
      inbox: async () => [],
      statuses: async () => (stall ? await new Promise<never>(() => {}) : {}),
      readScreen: async () => (stall ? await new Promise<never>(() => {}) : ""),
    } as unknown as Cmux;
    const sessions = createSessions({
      cmux,
      store: new Store(join(dir, "mc.sqlite")),
      seatIds: () => [],
      projectsDir: join(dir, "projects"),
      alive: () => true,
    });
    const initial = await sessions.view();
    expect(initial.ok && initial.sessions.map((r) => r.id)).toEqual([old]);
    stall = true;
    stallAgents = true;
    const bus = new ChangeBus();
    const sidebar = { tick: vi.fn(async () => {}) };
    const waitForTopic = () =>
      new Promise<string[]>((resolve) => {
        bus.subscribe((topic) => {
          if (topic !== "sessions") return;
          void sessions
            .view()
            .then((view) => resolve(view.ok ? view.sessions.map((r) => r.id) : []));
        });
      });
    const withinTwoSeconds = (event: Promise<string[]>) =>
      Promise.race([
        event,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("sessions did not refresh")), 2000),
        ),
      ]);
    try {
      workspaces = [...workspaces, { id: added, name: "added", cwd: null }];
      const opened = waitForTopic();
      applyCmuxSessionEvent({ sessions, bus, sidebar });
      expect((await withinTwoSeconds(opened)).sort()).toEqual([old, added].sort());

      workspaces = workspaces.filter((workspace) => workspace.id !== added);
      const closed = waitForTopic();
      applyCmuxSessionEvent({ sessions, bus, sidebar });
      expect(await withinTwoSeconds(closed)).toEqual([old]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes a pull request and only changed CI state", async () => {
    const current = [row()];
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sidebar = createSessionSidebar({
      sessions: { view: async () => ({ ok: true as const, at: 0, sessions: current, repos: [] }) },
      cmux,
      store: { getSetting: () => null },
    });
    await sidebar.tick();
    expect(cmux.linkPr).toHaveBeenCalledWith("workspace", "https://example.test/pull/1", null);
    expect(cmux.setStatus).toHaveBeenCalledWith("workspace", "mc-ci", "CI running");
    cmux.setStatus.mockClear();
    await sidebar.tick();
    expect(cmux.setStatus).not.toHaveBeenCalled();
  });

  it("sets a crew seat's waiting line, and clears it once the seat is at work (#2318)", async () => {
    const crewRow = row({ id: "seat-ws", name: "guido-1 · mc#7", owner: "crew", pr: null });
    let waiting: string | null = "waiting on FLIGHT: Asked FLIGHT to reset my branch.";
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const seatWaiting = vi.fn((r: { owner: string }) => (r.owner === "crew" ? waiting : null));
    const sidebar = createSessionSidebar({
      sessions: {
        view: async () => ({ ok: true as const, at: 0, sessions: [crewRow, row()], repos: [] }),
      },
      cmux,
      store: { getSetting: () => null },
      seatWaiting,
    });
    await sidebar.tick();
    expect(cmux.setStatus).toHaveBeenCalledWith(
      "seat-ws",
      SIDEBAR_KEYS.seat,
      "waiting on FLIGHT: Asked FLIGHT to reset my branch.",
    );
    expect(cmux.setStatus).not.toHaveBeenCalledWith(
      "workspace",
      SIDEBAR_KEYS.seat,
      expect.anything(),
    );
    waiting = null;
    await sidebar.tick();
    expect(cmux.clearStatus).toHaveBeenCalledWith("seat-ws", SIDEBAR_KEYS.seat);
  });

  it("makes no writes when the operator turns them off", async () => {
    const cmux = {
      statuses: vi.fn(),
      setStatus: vi.fn(),
      clearStatus: vi.fn(),
      linkPr: vi.fn(),
      clearPr: vi.fn(),
      notify: vi.fn(),
    };
    const sidebar = createSessionSidebar({
      sessions: { view: async () => ({ ok: true as const, at: 0, sessions: [row()], repos: [] }) },
      cmux,
      store: { getSetting: () => "off" },
    });
    await sidebar.tick();
    expect(cmux.setStatus).not.toHaveBeenCalled();
    expect(cmux.linkPr).not.toHaveBeenCalled();
  });

  it("stops a pending tick when writes turn off", async () => {
    let resolveView!: () => void;
    let on = true;
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sidebar = createSessionSidebar({
      sessions: {
        view: () =>
          new Promise((resolve) => {
            resolveView = () => resolve({ ok: true, at: 0, sessions: [row()], repos: [] });
          }),
      },
      cmux,
      store: { getSetting: () => (on ? null : "off") },
    });
    const tick = sidebar.tick();
    await Promise.resolve();
    on = false;
    resolveView();
    await tick;
    expect(cmux.setStatus).not.toHaveBeenCalled();
    expect(cmux.linkPr).not.toHaveBeenCalled();
    expect(cmux.notify).not.toHaveBeenCalled();
  });

  it("serializes overlapping ticks", async () => {
    let release!: () => void;
    const cmux = {
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      ),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sidebar = createSessionSidebar({
      sessions: { view: async () => ({ ok: true as const, at: 0, sessions: [row()], repos: [] }) },
      cmux,
      store: { getSetting: () => null },
    });
    const one = sidebar.tick();
    const two = sidebar.tick();
    await vi.waitFor(() => expect(cmux.linkPr).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([one, two]);
    expect(cmux.linkPr).toHaveBeenCalledTimes(1);
    expect(cmux.setStatus).toHaveBeenCalledTimes(1);
  });

  it("clears a sidebar key that this hub wrote", async () => {
    const current = [row()];
    const cmux = {
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sidebar = createSessionSidebar({
      sessions: {
        view: async () => ({ ok: true as const, at: 0, sessions: current, repos: [] }),
      },
      cmux,
      store: { getSetting: () => null },
    });
    await sidebar.tick();
    current[0] = row({ pr: null });
    await sidebar.tick();
    expect(cmux.clearStatus).toHaveBeenCalledWith("workspace", "mc-ci");
  });

  it("clears a stale hub-owned key after a sidebar restart", async () => {
    const cmux = {
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sessions = {
      view: async () => ({ ok: true as const, at: 0, sessions: [row({ pr: null })], repos: [] }),
    };
    await createSessionSidebar({ sessions, cmux, store: { getSetting: () => null } }).tick();
    expect(cmux.clearStatus).toHaveBeenCalledWith("workspace", "mc-ci");
  });

  it("does not write or notify from a preview hub", async () => {
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sidebar = createSessionSidebar({
      sessions: {
        view: async () => ({
          ok: true as const,
          at: 0,
          sessions: [row({ state: "waiting" })],
          repos: [],
        }),
      },
      cmux,
      store: { getSetting: () => null },
      writes: false,
    });
    await sidebar.tick();
    await sidebar.notify("workspace", "waiting", "question");
    expect(cmux.setStatus).not.toHaveBeenCalled();
    expect(cmux.linkPr).not.toHaveBeenCalled();
    expect(cmux.notify).not.toHaveBeenCalled();
  });

  it("writes cost and failed checks, then notifies one operator transition", async () => {
    const current = [row({ state: "idle" })];
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sidebar = createSessionSidebar({
      sessions: { view: async () => ({ ok: true as const, at: 0, sessions: current, repos: [] }) },
      cmux,
      store: { getSetting: () => null },
      costToday: () => 1.24,
      lastCheck: () => ({ ok: false, command: "pnpm -s lint", at: 0 }),
    });
    await sidebar.tick();
    expect(cmux.setStatus).toHaveBeenCalledWith("workspace", "mc-cost", "~$1.24 today");
    expect(cmux.setStatus).toHaveBeenCalledWith(
      "workspace",
      "mc-check",
      "Checks failed: pnpm -s lint",
    );
    current[0] = row({ state: "waiting" });
    await sidebar.tick();
    expect(cmux.notify).toHaveBeenCalledWith("workspace", "Waiting on you", expect.any(String));
    cmux.notify.mockClear();
    await sidebar.tick();
    expect(cmux.notify).not.toHaveBeenCalled();
  });

  it("notifies both a finish and an app stop in one transition", async () => {
    const current = [row({ state: "working", app: { url: "http://app.test", answers: true } })];
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sidebar = createSessionSidebar({
      sessions: { view: async () => ({ ok: true as const, at: 0, sessions: current, repos: [] }) },
      cmux,
      store: { getSetting: () => null },
    });
    await sidebar.tick();
    current[0] = row({ state: "idle", app: { url: "http://app.test", answers: false } });
    await sidebar.tick();
    expect(cmux.notify).toHaveBeenCalledWith("workspace", "Finished", expect.any(String));
    expect(cmux.notify).toHaveBeenCalledWith("workspace", "App stopped", expect.any(String));
    cmux.notify.mockClear();
    await sidebar.tick();
    expect(cmux.notify).not.toHaveBeenCalled();
  });

  it("clears only a PR link it created when a branch has no PR", async () => {
    const current = [row()];
    let on = true;
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sidebar = createSessionSidebar({
      sessions: { view: async () => ({ ok: true as const, at: 0, sessions: current, repos: [] }) },
      cmux,
      store: { getSetting: () => (on ? null : "off") },
    });
    await sidebar.tick();
    current[0] = row({ pr: { ...row().pr, url: "https://example.test/pull/2" } });
    await sidebar.tick();
    expect(cmux.linkPr).toHaveBeenLastCalledWith("workspace", "https://example.test/pull/2", null);
    current[0] = row({ pr: null });
    await sidebar.tick();
    expect(cmux.clearPr).toHaveBeenCalledWith("workspace", null);
    cmux.clearPr.mockClear();
    await sidebar.tick();
    expect(cmux.clearPr).not.toHaveBeenCalled();
    on = false;
    current[0] = row();
    await sidebar.tick();
    expect(cmux.linkPr).toHaveBeenCalledTimes(2);
  });

  it("runs cmux pr from the seat's worktree (#2343)", async () => {
    const current = [row({ folder: "/crew/ebull" })];
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {}),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const sidebar = createSessionSidebar({
      sessions: { view: async () => ({ ok: true as const, at: 0, sessions: current, repos: [] }) },
      cmux,
      store: { getSetting: () => null },
    });
    await sidebar.tick();
    expect(cmux.linkPr).toHaveBeenCalledWith(
      "workspace",
      "https://example.test/pull/1",
      "/crew/ebull",
    );
    current[0] = row({ folder: "/crew/ebull", pr: null });
    await sidebar.tick();
    expect(cmux.clearPr).toHaveBeenCalledWith("workspace", "/crew/ebull");
  });

  it("writes the other lines when the PR link fails, and logs that failure once (#2343)", async () => {
    const current = [row({ owner: "crew", name: "guido-eb · eBull#1" })];
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {
        throw new Error(
          "cmux pr failed: the pull request does not belong to the detected repository",
        );
      }),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const log = vi.fn();
    const sidebar = createSessionSidebar({
      sessions: { view: async () => ({ ok: true as const, at: 0, sessions: current, repos: [] }) },
      cmux,
      store: { getSetting: () => null },
      costToday: () => 1.5,
      lastCheck: () => ({ ok: true, command: "pnpm -s lint", at: 0 }),
      seatWaiting: () => "waiting on FLIGHT",
      log,
    });
    current[0] = row({
      owner: "crew",
      name: "guido-eb · eBull#1",
      pr: { ...row().pr, review: "approved" as const },
    });
    await sidebar.tick();
    const keys = cmux.setStatus.mock.calls.map((call) => (call as unknown[])[1]);
    expect(keys).toEqual(
      expect.arrayContaining([
        SIDEBAR_KEYS.ci,
        SIDEBAR_KEYS.review,
        SIDEBAR_KEYS.cost,
        SIDEBAR_KEYS.check,
        SIDEBAR_KEYS.seat,
      ]),
    );
    await sidebar.tick();
    await sidebar.tick();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain("does not belong");
  });

  it("logs a PR link failure once per workspace, URL and cause, even after another cause (#2343)", async () => {
    const current = [row({ owner: "crew", name: "guido-eb · eBull#1" })];
    const causes = ["cause A", "cause B", "cause A", "cause B"];
    const cmux = {
      statuses: vi.fn(async () => ({})),
      setStatus: vi.fn(async () => {}),
      clearStatus: vi.fn(async () => {}),
      linkPr: vi.fn(async () => {
        throw new Error(causes.shift() ?? "cause A");
      }),
      clearPr: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
    };
    const log = vi.fn();
    const sidebar = createSessionSidebar({
      sessions: { view: async () => ({ ok: true as const, at: 0, sessions: current, repos: [] }) },
      cmux,
      store: { getSetting: () => null },
      log,
    });
    for (let tick = 0; tick < 4; tick += 1) await sidebar.tick();
    expect(cmux.linkPr).toHaveBeenCalledTimes(4);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]?.[0]).toContain("cause A");
    expect(log.mock.calls[1]?.[0]).toContain("cause B");
  });
});

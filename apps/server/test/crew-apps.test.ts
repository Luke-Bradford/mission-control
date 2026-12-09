import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  APP_RESTART_MS,
  appCommand,
  CREW_APP_DEFAULTS,
  createCrewApps,
  liveCmuxAppLayout,
} from "../src/sessions/apps.ts";
import { createSeatTerminal } from "../src/sessions/terminal.ts";

const seat = {
  id: "guido-eb",
  runId: "run-eb",
  repoId: "ebull",
  worktree: "/crew/ebull",
  workspace: "ws",
};
const cmux = () => ({
  workspaces: vi.fn().mockResolvedValue([{ id: "ws", name: "guido-eb · #1", cwd: "/crew/ebull" }]),
  newPane: vi.fn().mockResolvedValue("pane"),
  closePane: vi.fn().mockResolvedValue(undefined),
  setStatus: vi.fn(),
  clearStatus: vi.fn(),
  readPane: vi.fn().mockResolvedValue("ready"),
});
describe("crew apps", () => {
  it("keeps only app panes still owned by a live run and worktree", () => {
    const layout = liveCmuxAppLayout(
      [{ seatId: "guido-eb", runId: "run-now", worktree: "/crew/now" }],
      [
        {
          seatId: "guido-eb",
          runId: "run-now",
          workspace: "ws",
          worktree: "/crew/now",
          panes: ["live-pane"],
          urls: ["http://127.0.0.1:5173"],
        },
        {
          seatId: "guido-old",
          runId: "old-run",
          workspace: "old",
          worktree: "/crew/old",
          panes: ["stale-pane"],
          urls: ["http://127.0.0.1:5174"],
        },
        {
          seatId: "guido-eb",
          runId: "run-now",
          workspace: "ws",
          worktree: "/crew/old",
          panes: ["wrong-worktree"],
          urls: ["http://127.0.0.1:5175"],
        },
      ],
    );
    expect(layout).toEqual({
      "guido-eb": { panes: ["live-pane"], urls: ["http://127.0.0.1:5173"] },
    });
  });

  it("executes an app command with its assigned eBull environment", () => {
    const cwd = mkdtempSync(join(tmpdir(), "mc-crew-app-command-"));
    mkdirSync(join(cwd, "frontend"));
    try {
      const output = execFileSync(
        "sh",
        [
          "-lc",
          appCommand(
            "ebull",
            'cd frontend && printf "%s|%s|%s" "$PORT" "$BACKEND_PORT" "$VITE_API_PROXY_TARGET"',
            5174,
            5173,
          ),
        ],
        { cwd, encoding: "utf8" },
      );
      expect(output).toBe("5174|5173|http://127.0.0.1:5173");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("points an app command at the crew's shared pnpm store", () => {
    const output = appCommand(
      "ebull",
      'printf "%s" "$pnpm_config_store_dir"',
      5174,
      5173,
      "/crew/.stores/shared",
    );
    expect(output).toContain("pnpm_config_store_dir=/crew/.stores/shared");
    expect(execFileSync("sh", ["-lc", output], { encoding: "utf8" })).toBe("/crew/.stores/shared");
    expect(appCommand("ebull", "true", 5174, 5173)).not.toContain("pnpm_config_store_dir");
  });
  it("starts the shared store and a single install across autonomy-engine's two panes", async () => {
    const ae = {
      id: "guido-ae",
      runId: "run-ae",
      repoId: "autonomy-engine",
      worktree: "/crew/ae",
      workspace: "ae",
    };
    const pane = cmux();
    pane.workspaces.mockResolvedValue([{ id: "ae", name: "guido-ae · #2", cwd: ae.worktree }]);
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [
        { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
      ],
      seats: () => [ae],
      pnpmStoreDir: "/crew/.stores/shared",
    });
    await apps.start(ae.id);
    const [web, server] = pane.newPane.mock.calls.map((call) => call[2] as string);
    for (const command of [web, server])
      expect(command).toContain("pnpm_config_store_dir=/crew/.stores/shared");
    // the web pane never installs: it waits for the server pane's install, then skips pnpm's own check
    expect(web).toContain("pnpm_config_verify_deps_before_run=false");
    expect(web).toContain("until ");
    expect(web).not.toContain("pnpm install");
  });
  it("keeps the web pane waiting on a restart until that restart's install finishes", async () => {
    const ae = {
      id: "guido-ae",
      runId: "run-ae",
      repoId: "autonomy-engine",
      worktree: "/crew/ae",
      workspace: "ae",
    };
    const pane = cmux();
    pane.workspaces.mockResolvedValue([{ id: "ae", name: "guido-ae · #2", cwd: ae.worktree }]);
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [
        { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
      ],
      seats: () => [ae],
    });
    await apps.start(ae.id);
    await apps.restart(ae.id);
    const [first, second] = [pane.newPane.mock.calls[0], pane.newPane.mock.calls[2]].map(
      (call) => call?.[2] as string,
    );
    const idOf = (command: string) => /MC_APP_START=(\S+)/.exec(command)?.[1] ?? "";
    expect(idOf(first ?? "")).not.toBe("");
    expect(idOf(second ?? "")).not.toBe(idOf(first ?? ""));
    // the first start's install finished long ago: its marker is still on disk
    const cwd = mkdtempSync(join(tmpdir(), "mc-crew-app-wait-"));
    mkdirSync(join(cwd, "studio/node_modules"), { recursive: true });
    mkdirSync(join(cwd, "bin"));
    writeFileSync(join(cwd, "bin/pnpm"), "#!/bin/sh\necho vite-started\n", { mode: 0o755 });
    writeFileSync(join(cwd, "studio/node_modules", `.mc-installed-${idOf(first ?? "")}`), "");
    const run = () =>
      // not a login shell: it would reset PATH and bypass the pnpm stub
      execFileSync("sh", ["-c", (second ?? "").replace(" sh -lc ", " sh -c ")], {
        cwd,
        encoding: "utf8",
        timeout: 1500,
        env: { ...process.env, PATH: `${join(cwd, "bin")}:${process.env.PATH}` },
      });
    try {
      expect(run).toThrow();
      writeFileSync(join(cwd, "studio/node_modules", `.mc-installed-${idOf(second ?? "")}`), "");
      expect(run()).toContain("vite-started");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it("runs one install when the same seat is started twice at once", async () => {
    const ae = {
      id: "guido-ae",
      runId: "run-ae",
      repoId: "autonomy-engine",
      worktree: "/crew/ae",
      workspace: "ae",
    };
    const pane = cmux();
    pane.workspaces.mockResolvedValue([{ id: "ae", name: "guido-ae · #2", cwd: ae.worktree }]);
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [
        { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
      ],
      seats: () => [ae],
    });
    await Promise.all([apps.start(ae.id), apps.start(ae.id)]);
    const commands = pane.newPane.mock.calls.map((call) => call[2] as string);
    expect(commands).toHaveLength(2);
    expect(commands.filter((command) => command.includes("pnpm install"))).toHaveLength(1);
  });
  it("adds eBull panes to its seat workspace on distinct ports without jobs", async () => {
    const pane = cmux();
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
    });
    await apps.start(seat.id);
    expect(pane.newPane).toHaveBeenCalledTimes(2);
    // the web app first, on the seat's first port: it is the address the hub shows
    const [frontend, backend] = pane.newPane.mock.calls.map((call) => call[2] as string);
    expect(frontend).toContain(
      "PORT=5173 BACKEND_PORT=5182 VITE_API_PROXY_TARGET=http://127.0.0.1:5182",
    );
    expect(frontend).toContain("pnpm exec vite --host 127.0.0.1 --port 5173 --strictPort");
    expect(frontend).not.toContain("pnpm dev");
    expect(backend).toContain("uvicorn app.main:app");
    expect(backend).toContain("--host 127.0.0.1 --port 5182");
    expect(pane.setStatus).toHaveBeenCalledWith("ws", "app", "http://127.0.0.1:5173");
    expect(pane.setStatus).toHaveBeenCalledWith(
      "ws",
      "app-health",
      "http://127.0.0.1:5173 starting · http://127.0.0.1:5182 starting",
    );
  });
  it("keeps a pane in the layout while its app start is still running", async () => {
    const pane = cmux();
    let finishSecond!: (pane: string) => void;
    pane.newPane.mockResolvedValueOnce("first-pane").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSecond = resolve;
        }),
    );
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
    });
    const starting = apps.start(seat.id);
    await vi.waitFor(() => expect(pane.newPane).toHaveBeenCalledTimes(2));
    expect(apps.layout()).toMatchObject([{ seatId: seat.id, panes: ["first-pane"] }]);
    finishSecond("second-pane");
    await starting;
  });
  it("closes panes only when their worktree is removed", async () => {
    const pane = cmux();
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
    });
    await apps.start(seat.id);
    pane.closePane.mockClear();

    await apps.stopWorktree("/crew/other");
    expect(pane.closePane).not.toHaveBeenCalled();
    expect(apps.view()[0]?.running).toBe(true);

    await apps.stopWorktree(seat.worktree);
    expect(pane.closePane).toHaveBeenCalledTimes(2);
    expect(apps.view()[0]?.running).toBe(false);
  });
  it("keeps failed worktree panes tracked so cleanup can retry", async () => {
    const pane = cmux();
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
    });
    await apps.start(seat.id);
    pane.closePane.mockRejectedValue(new Error("cmux close failed"));

    await expect(apps.stopWorktree(seat.worktree)).rejects.toThrow("cmux close failed");
    expect(apps.view()[0]?.running).toBe(true);
  });
  it("uses the stored seat workspace instead of a same-named operator workspace", async () => {
    const pane = cmux();
    pane.workspaces.mockResolvedValue([
      { id: "operator", name: "guido-eb · old", cwd: "/operator" },
      { id: "ws", name: "guido-eb · o/ebull", cwd: seat.worktree },
    ]);
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
    });
    await apps.start(seat.id);
    expect(pane.newPane).toHaveBeenCalledWith("ws", seat.worktree, expect.any(String));
    expect(pane.newPane).not.toHaveBeenCalledWith("operator", expect.anything(), expect.anything());
  });
  it("splits autonomy-engine's studio into a web pane on the hub address and a server on the backend port", async () => {
    const ae = {
      id: "guido-ae",
      runId: "run-ae",
      repoId: "autonomy-engine",
      worktree: "/crew/ae",
      workspace: "ae",
    };
    const pane = cmux();
    pane.workspaces.mockResolvedValue([{ id: "ae", name: "guido-ae · #2", cwd: ae.worktree }]);
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [
        { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
      ],
      seats: () => [ae],
    });
    await apps.start(ae.id);
    const [web, server] = pane.newPane.mock.calls.map((call) => call[2] as string);
    expect(web).toContain(
      "SERVER_PORT=5182 pnpm --filter @autonomy-studio/web exec vite --host 127.0.0.1 --port 5173 --strictPort",
    );
    expect(server).toContain("pnpm install --frozen-lockfile");
    expect(server).toContain("pnpm --filter @autonomy-studio/shared build");
    expect(server).toContain("PORT=5182 pnpm --filter @autonomy-studio/server dev");
    expect(web).not.toContain("pnpm install");
    expect(pane.setStatus).toHaveBeenCalledWith("ae", "app", "http://127.0.0.1:5173");
    expect(apps.view()[0]?.apps.map((app) => app.url)).toEqual([
      "http://127.0.0.1:5173",
      "http://127.0.0.1:5182/health",
    ]);
  });
  it("keeps autonomy-engine and eBull in their own live seat workspaces", async () => {
    const eb = { ...seat, workspace: "eb" };
    const ae = {
      id: "guido-ae",
      runId: "run-ae",
      repoId: "autonomy-engine",
      worktree: "/crew/autonomy",
      workspace: "ae",
    };
    const pane = cmux();
    pane.workspaces.mockResolvedValue([
      { id: "ae", name: "guido-ae · #2", cwd: ae.worktree },
      { id: "eb", name: "guido-eb · #1", cwd: seat.worktree },
    ]);
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [
        { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
        { id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] },
      ],
      seats: () => [ae, eb],
    });
    await apps.start(ae.id);
    await apps.start(eb.id);
    expect(pane.newPane).toHaveBeenCalledWith(
      "ae",
      ae.worktree,
      expect.stringContaining("PORT=5173"),
    );
    expect(pane.newPane).toHaveBeenCalledWith(
      "eb",
      seat.worktree,
      expect.stringContaining("PORT=5183"),
    );
  });
  it("keeps a running seat's port block when live seats churn", async () => {
    const eb = { ...seat, workspace: "eb" };
    const first = {
      id: "guido-aa",
      runId: "run-aa",
      repoId: "autonomy-engine",
      worktree: "/crew/aa",
      workspace: "aa",
    };
    const later = {
      id: "guido-zz",
      runId: "run-zz",
      repoId: "autonomy-engine",
      worktree: "/crew/zz",
      workspace: "zz",
    };
    let seats = [first, eb];
    const pane = cmux();
    pane.workspaces.mockResolvedValue([
      { id: "aa", name: "guido-aa · #1", cwd: first.worktree },
      { id: "eb", name: "guido-eb · #1", cwd: seat.worktree },
      { id: "zz", name: "guido-zz · #1", cwd: later.worktree },
    ]);
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [
        { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
        { id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] },
      ],
      seats: () => seats,
    });
    await apps.start(first.id);
    await apps.start(eb.id);
    seats = [eb, later];
    await apps.tick();
    await apps.start(later.id);
    expect(apps.view().find((app) => app.id === seat.id)?.apps[0]?.url).toBe(
      "http://127.0.0.1:5183",
    );
    expect(apps.view().find((app) => app.id === later.id)?.apps[0]?.url).toBe(
      "http://127.0.0.1:5173",
    );
  });
  it("reads each retained app pane rather than the selected workspace surface", async () => {
    const pane = cmux();
    pane.newPane.mockResolvedValueOnce("frontend-pane").mockResolvedValueOnce("backend-pane");
    pane.readPane.mockImplementation(async (surface: string) => `${surface} lines`);
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
    });
    await apps.start(seat.id);
    await expect(apps.status(seat.id)).resolves.toBe(
      "App 1 (http://127.0.0.1:5173):\nfrontend-pane lines\n\nApp 2 (http://127.0.0.1:5182):\nbackend-pane lines",
    );
    expect(pane.readPane).toHaveBeenCalledWith("backend-pane", 40);
    expect(pane.readPane).toHaveBeenCalledWith("frontend-pane", 40);
  });
  it("keeps an alive but non-answering app pane running and clears both app statuses on stop", async () => {
    let seats = [seat];
    const pane = cmux();
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => seats,
      probe: vi.fn().mockResolvedValue(false),
    });
    await apps.start(seat.id);
    await apps.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(2);
    expect(pane.setStatus).toHaveBeenCalledWith(
      "ws",
      "app-health",
      "http://127.0.0.1:5173 not answering · http://127.0.0.1:5182 not answering",
    );
    pane.closePane.mockClear();
    seats = [];
    await apps.tick();
    expect(pane.closePane).toHaveBeenCalledTimes(2);
    expect(pane.clearStatus).toHaveBeenCalledWith("ws", "app");
    expect(pane.clearStatus).toHaveBeenCalledWith("ws", "app-health");
    expect(pane.setStatus).not.toHaveBeenCalledWith("ws", expect.anything(), "");
  });
  it("restarts a stopped pane once in five minutes and logs the restart", async () => {
    let at = 0;
    const pane = cmux();
    const log = vi.fn();
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
      now: () => at,
      probe: vi.fn().mockResolvedValue(false),
      log,
    });
    await apps.start(seat.id);
    pane.readPane.mockRejectedValue(new Error("pane is gone"));
    await apps.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(4);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Restarting guido-eb's ebull app panes"),
    );
    at = APP_RESTART_MS - 1;
    await apps.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(4);
  });
  it("keeps the five-minute throttle when the restart attempt itself fails", async () => {
    let at = 0;
    const pane = cmux();
    const log = vi.fn();
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
      now: () => at,
      probe: vi.fn().mockResolvedValue(false),
      log,
    });
    await apps.start(seat.id);
    pane.readPane.mockRejectedValue(new Error("pane is gone"));
    pane.newPane.mockRejectedValueOnce(new Error("cmux is busy"));
    await apps.tick();
    // the next tick starts the panes again; they die once more inside the window
    at = 1000;
    pane.readPane.mockResolvedValue("");
    await apps.tick();
    const opened = pane.newPane.mock.calls.length;
    pane.readPane.mockRejectedValue(new Error("pane is gone"));
    at = 2000;
    await apps.tick();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("an app stopped again right after"));
    expect(pane.newPane).toHaveBeenCalledTimes(opened);
  });
  it("adopts persisted panes after the hub restarts instead of opening duplicate ports", async () => {
    const pane = cmux();
    const state = {
      value: null as string | null,
      get: () => state.value,
      set: (value: string) => {
        state.value = value;
      },
    };
    const deps = {
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
      state,
    };
    const beforeRestart = createCrewApps(deps);
    await beforeRestart.start(seat.id);
    expect(pane.newPane).toHaveBeenCalledTimes(2);

    const afterRestart = createCrewApps(deps);
    await afterRestart.tick();
    expect(afterRestart.view()[0]?.running).toBe(true);
    expect(pane.newPane).toHaveBeenCalledTimes(2);
  });
  /** A seat's real terminal beside its app panes, in one cmux that reuses a dead pane's id. */
  const sharedCmux = (terminalSurface: string) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "mc-apps-terminal-")));
    const worktree = join(dir, "worktree");
    mkdirSync(worktree);
    const procs = new Map<string, ChildProcess>();
    const pane = cmux();
    let made = 0;
    pane.newPane.mockImplementation(async () => `surface:${++made}`);
    // closing a pane ends the command in it, so it writes no exit file
    pane.closePane.mockImplementation(async (_ws: string, surface: string) => {
      procs.get(surface)?.kill("SIGKILL");
    });
    const terminal = createSeatTerminal({
      cmux: {
        workspaces: pane.workspaces,
        newPane: vi.fn(async () => terminalSurface),
        closePane: pane.closePane,
        paneAlive: vi.fn(async () => true),
        sendPane: vi.fn(async (surface: string, text: string) => {
          procs.set(surface, spawn("sh", ["-c", text], { cwd: worktree, stdio: "ignore" }));
        }),
      },
      workspace: () => "ws",
      dir: join(dir, "hub"),
      pollMs: 20,
      paneShell: () => "sh",
    });
    const run = () =>
      terminal.run({
        seatId: seat.id,
        runId: seat.runId,
        worktree,
        command: "sleep 1",
        timeoutMs: 20_000,
      });
    return { dir, pane, run };
  };
  it("restarts dead app panes while a terminal command runs on that pane's reused id", async () => {
    const { dir, pane, run } = sharedCmux("surface:1");
    try {
      const apps = createCrewApps({
        cmux: pane,
        repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
        seats: () => [seat],
        now: () => APP_RESTART_MS,
        probe: vi.fn().mockResolvedValue(false),
      });
      await apps.start(seat.id);
      pane.readPane.mockImplementation(async (surface: string) => {
        if (surface === "surface:1") throw new Error("pane is gone");
        return "ready";
      });
      const running = run();
      await new Promise((r) => setTimeout(r, 300));
      await apps.tick();
      expect(pane.closePane).not.toHaveBeenCalledWith("ws", "surface:1");
      expect(pane.closePane).toHaveBeenCalledWith("ws", "surface:2");
      expect(await running).toMatchObject({ exitCode: 0, timedOut: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("stops an app that died twice without closing a terminal command's reused id", async () => {
    const { dir, pane, run } = sharedCmux("surface:3");
    try {
      let at = 0;
      const apps = createCrewApps({
        cmux: pane,
        repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
        seats: () => [seat],
        now: () => at,
        probe: vi.fn().mockResolvedValue(false),
      });
      await apps.start(seat.id);
      pane.readPane.mockRejectedValue(new Error("pane is gone"));
      await apps.tick();
      expect(pane.newPane).toHaveBeenCalledTimes(4);
      // the restart made surface:3 and surface:4; surface:3 dies again and the terminal takes its id
      pane.readPane.mockImplementation(async (surface: string) => {
        if (surface === "surface:3") throw new Error("pane is gone");
        return "ready";
      });
      const running = run();
      await new Promise((r) => setTimeout(r, 300));
      at = 60_000;
      await apps.tick();
      expect(pane.closePane).not.toHaveBeenCalledWith("ws", "surface:3");
      expect(pane.closePane).toHaveBeenCalledWith("ws", "surface:4");
      expect(await running).toMatchObject({ exitCode: 0, timedOut: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("stops restarting an app that exits again inside the restart window and logs why once", async () => {
    let at = 0;
    const pane = cmux();
    const log = vi.fn();
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
      now: () => at,
      probe: vi.fn().mockResolvedValue(false),
      log,
    });
    await apps.start(seat.id);
    pane.readPane.mockRejectedValue(new Error("pane is gone"));
    await apps.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(4);
    at = 60_000;
    await apps.tick();
    at = APP_RESTART_MS * 3;
    await apps.tick();
    await apps.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(4);
    const why = log.mock.calls.filter(([m]) => /not restarting/i.test(String(m)));
    expect(why).toHaveLength(1);
    expect(why[0]?.[0]).toContain("guido-eb");
    // an operator start brings it back
    pane.readPane.mockResolvedValue("ready");
    await apps.start(seat.id);
    expect(pane.newPane).toHaveBeenCalledTimes(6);
  });
  it("keeps the five-minute restart throttle across a hub restart", async () => {
    let at = 0;
    const pane = cmux();
    const state = {
      value: null as string | null,
      get: () => state.value,
      set: (value: string) => {
        state.value = value;
      },
    };
    const deps = {
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
      now: () => at,
      probe: vi.fn().mockResolvedValue(false),
      state,
    };
    const beforeRestart = createCrewApps(deps);
    await beforeRestart.start(seat.id);
    pane.readPane.mockRejectedValue(new Error("pane is gone"));
    at = 1_000;
    await beforeRestart.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(4);

    at = APP_RESTART_MS;
    const afterRestart = createCrewApps(deps);
    await afterRestart.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(4);
  });
  it("keeps a manual stop across ticks and a hub restart until the next start", async () => {
    const pane = cmux();
    const state = {
      value: null as string | null,
      get: () => state.value,
      set: (value: string) => {
        state.value = value;
      },
    };
    const deps = {
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [seat],
      probe: vi.fn().mockResolvedValue(true),
      state,
    };
    const apps = createCrewApps(deps);
    await apps.start(seat.id);
    await apps.stop(seat.id);
    await apps.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(2);
    expect(apps.view()[0]?.running).toBe(false);

    const afterRestart = createCrewApps(deps);
    await afterRestart.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(2);

    await afterRestart.start(seat.id);
    expect(pane.newPane).toHaveBeenCalledTimes(4);
    await afterRestart.tick();
    expect(afterRestart.view()[0]?.running).toBe(true);
  });
  it("closes the panes it opened and frees the ports when a later pane fails, and other seats keep ticking", async () => {
    const eb = { ...seat, workspace: "eb" };
    const ae = {
      id: "guido-ae",
      runId: "run-ae",
      repoId: "autonomy-engine",
      worktree: "/crew/autonomy",
      workspace: "ae",
    };
    const pane = cmux();
    pane.workspaces.mockResolvedValue([
      { id: "eb", name: "guido-eb · #1", cwd: seat.worktree },
      { id: "ae", name: "guido-ae · #2", cwd: ae.worktree },
    ]);
    pane.newPane.mockImplementation(async (workspace: string, _cwd: string, command: string) => {
      if (workspace === "eb" && command.includes("uvicorn"))
        throw new Error("cmux new-pane failed");
      return `${workspace}-pane`;
    });
    const log = vi.fn();
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [
        { id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] },
        { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
      ],
      seats: () => [eb, ae],
      probe: vi.fn().mockResolvedValue(false),
      log,
    });
    await expect(apps.start(seat.id)).rejects.toThrow("cmux new-pane failed");
    expect(pane.closePane).toHaveBeenCalledWith("eb", "eb-pane");
    expect(apps.view().find((app) => app.id === seat.id)?.running).toBe(false);

    await apps.tick();
    expect(apps.view().find((app) => app.id === ae.id)).toMatchObject({
      running: true,
      apps: [
        { url: "http://127.0.0.1:5173", answers: false },
        { url: "http://127.0.0.1:5182/health", answers: false },
      ],
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("cmux new-pane failed"));
  });
  for (const failing of ["app", "app-health"]) {
    it(`closes every opened pane, clears statuses and frees the ports when the ${failing} status write fails`, async () => {
      const pane = cmux();
      pane.newPane.mockResolvedValueOnce("backend-pane").mockResolvedValueOnce("frontend-pane");
      let fail = true;
      pane.setStatus.mockImplementation(async (ws: string, key: string, value: string) => {
        if (fail && ws === "ws" && key === failing && value !== "")
          throw new Error("cmux set-status failed");
      });
      const other = {
        id: "guido-ae",
        runId: "run-ae",
        repoId: "autonomy-engine",
        worktree: "/crew/ae",
        workspace: "ae",
      };
      pane.workspaces.mockResolvedValue([
        { id: "ws", name: "guido-eb · #1", cwd: seat.worktree },
        { id: "ae", name: "guido-ae · #2", cwd: other.worktree },
      ]);
      let seats = [seat];
      const apps = createCrewApps({
        cmux: pane,
        repos: () => [
          { id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] },
          { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
        ],
        seats: () => seats,
        probe: vi.fn().mockResolvedValue(true),
      });
      await expect(apps.start(seat.id)).rejects.toThrow("cmux set-status failed");
      expect(pane.closePane).toHaveBeenCalledWith("ws", "backend-pane");
      expect(pane.closePane).toHaveBeenCalledWith("ws", "frontend-pane");
      expect(pane.clearStatus).toHaveBeenCalledWith("ws", "app");
      expect(pane.clearStatus).toHaveBeenCalledWith("ws", "app-health");
      expect(apps.view()[0]?.running).toBe(false);

      seats = [other, seat];
      await apps.start(other.id);
      expect(apps.view().find((app) => app.id === other.id)?.apps[0]?.url).toBe(
        "http://127.0.0.1:5173",
      );
      fail = false;
      await apps.tick();
      expect(apps.view().find((app) => app.id === seat.id)?.running).toBe(true);
      expect(pane.newPane).toHaveBeenCalledTimes(6);
    });
  }
  it("gives a seat's next run its own app, even with no tick between the runs", async () => {
    const pane = cmux();
    let seats = [seat];
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => seats,
      probe: vi.fn().mockResolvedValue(true),
    });
    await apps.start(seat.id);
    await apps.stop(seat.id);
    seats = [{ ...seat, runId: "run-eb-2" }];
    await apps.tick();
    expect(apps.view()[0]?.running).toBe(true);
    expect(pane.newPane).toHaveBeenCalledTimes(4);

    pane.closePane.mockClear();
    seats = [{ ...seat, runId: "run-eb-3", worktree: "/crew/ebull-3" }];
    await apps.tick();
    expect(pane.closePane).toHaveBeenCalledTimes(2);
    expect(pane.newPane).toHaveBeenCalledTimes(6);
    expect(pane.newPane).toHaveBeenLastCalledWith("ws", "/crew/ebull-3", expect.any(String));
  });
  for (const failing of ["app", "app-health"]) {
    it(`hands a seat to its next run and keeps other seats going when clearing ${failing} fails`, async () => {
      const ae = {
        id: "guido-ae",
        runId: "run-ae",
        repoId: "autonomy-engine",
        worktree: "/crew/ae",
        workspace: "ae",
      };
      const pane = cmux();
      pane.workspaces.mockResolvedValue([
        { id: "ws", name: "guido-eb · #1", cwd: seat.worktree },
        { id: "ae", name: "guido-ae · #2", cwd: ae.worktree },
      ]);
      pane.clearStatus.mockImplementation(async (ws: string, key: string) => {
        if (ws === "ws" && key === failing) throw new Error("cmux clear-status failed");
      });
      let seats = [seat];
      const apps = createCrewApps({
        cmux: pane,
        repos: () => [
          { id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] },
          { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
        ],
        seats: () => seats,
        probe: vi.fn().mockResolvedValue(true),
      });
      await apps.start(seat.id);
      seats = [{ ...seat, runId: "run-eb-2" }, ae];
      await apps.tick();
      expect(pane.newPane).toHaveBeenCalledTimes(6);
      expect(apps.view().map((app) => [app.id, app.running, app.apps[0]?.url])).toEqual([
        [seat.id, true, "http://127.0.0.1:5173"],
        [ae.id, true, "http://127.0.0.1:5183"],
      ]);
    });
  }
  it("keeps checking panes and restarting stopped ones when a health write fails", async () => {
    const ae = {
      id: "guido-ae",
      runId: "run-ae",
      repoId: "autonomy-engine",
      worktree: "/crew/ae",
      workspace: "ae",
    };
    const pane = cmux();
    pane.workspaces.mockResolvedValue([
      { id: "ws", name: "guido-eb · #1", cwd: seat.worktree },
      { id: "ae", name: "guido-ae · #2", cwd: ae.worktree },
    ]);
    // the minute check's health write fails for both seats; a start's own writes still work
    pane.setStatus.mockImplementation(async (_ws: string, key: string, value: string) => {
      if (key === "app-health" && value.includes("not answering"))
        throw new Error("cmux set-status failed");
    });
    const log = vi.fn();
    let at = 0;
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [
        { id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] },
        { id: "autonomy-engine", commands: CREW_APP_DEFAULTS["autonomy-engine"] ?? [] },
      ],
      seats: () => [seat, ae],
      now: () => at,
      probe: vi.fn().mockResolvedValue(false),
      log,
    });
    await apps.start(seat.id);
    await apps.start(ae.id);
    expect(pane.newPane).toHaveBeenCalledTimes(4);
    pane.readPane.mockRejectedValue(new Error("pane is gone"));
    await apps.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(8);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("cmux set-status failed"));
    at = APP_RESTART_MS - 1;
    await apps.tick();
    expect(pane.newPane).toHaveBeenCalledTimes(8);
  });
  it("refuses eBull's launchd-owned jobs command", async () => {
    const apps = createCrewApps({
      cmux: cmux(),
      repos: () => [
        {
          id: "ebull",
          commands: [{ command: "uv run python -m app.jobs", url: "http://127.0.0.1:$PORT" }],
        },
      ],
      seats: () => [seat],
    });
    await expect(apps.start(seat.id)).rejects.toThrow("eBull jobs");
  });

  it("leaves a seat whose repository has no app commands alone, and logs a failed start once (#2343)", async () => {
    const pane = cmux();
    const log = vi.fn();
    const flight = {
      id: "flight-1",
      runId: "run-f",
      repoId: "mission-control",
      worktree: "/mc",
      workspace: "fws",
    };
    pane.workspaces.mockResolvedValue([
      { id: "ws", name: "guido-eb · #1", cwd: "/crew/ebull" },
      { id: "fws", name: "flight-1 · FLIGHT", cwd: "/mc" },
    ]);
    pane.newPane.mockRejectedValue(new Error("cmux new-pane failed: no surface"));
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [
        { id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] },
        { id: "mission-control", commands: [] },
      ],
      seats: () => [seat, flight],
      log,
    });
    await apps.tick();
    await apps.tick();
    await apps.tick();
    expect(log.mock.calls.map((call) => call[0])).toEqual([
      "Could not start guido-eb's app panes: Error: cmux new-pane failed: no surface",
    ]);
  });

  it("logs each start failure cause once for a seat's run, even after another cause (#2343)", async () => {
    const pane = cmux();
    const log = vi.fn();
    pane.workspaces.mockResolvedValue([{ id: "ws", name: "guido-eb · #1", cwd: "/crew/ebull" }]);
    for (const cause of ["cause A", "cause B", "cause A", "cause B"])
      pane.newPane.mockRejectedValueOnce(new Error(cause));
    let current = seat;
    const apps = createCrewApps({
      cmux: pane,
      repos: () => [{ id: "ebull", commands: CREW_APP_DEFAULTS.ebull ?? [] }],
      seats: () => [current],
      log,
    });
    for (let tick = 0; tick < 4; tick += 1) await apps.tick();
    expect(log.mock.calls.map((call) => call[0])).toEqual([
      "Could not start guido-eb's app panes: Error: cause A",
      "Could not start guido-eb's app panes: Error: cause B",
    ]);
    // the seat's next run is a new workspace: its first failure is news again
    current = { ...seat, runId: "run-next" };
    pane.newPane.mockRejectedValueOnce(new Error("cause A"));
    await apps.tick();
    expect(log).toHaveBeenCalledTimes(3);
  });
});

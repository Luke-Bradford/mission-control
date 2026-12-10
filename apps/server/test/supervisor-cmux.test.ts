// Every Claude seat's run is a cmux workspace; a fake cmux (fixtures/fake-cmux.mjs) stands in for it.
// The file's state is cmux's: a test sets a session's lifecycle to play the operator and Claude.
import "./supervisor-harness.ts";
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CMUX_NEEDS_INPUT_TEXT, FLIGHT_SIGNALS_SETTING, NEW_LOOP, type Run } from "@mc/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createFlightTools, type FlightToolsDeps } from "../src/flight/tools.ts";
import { agentViews } from "../src/hud/hud.ts";
import type { Cmux } from "../src/runtime/cmux.ts";
import { cmuxSeatWorkspaceKey } from "../src/runtime/cmux-seat-workspaces.ts";
import {
  CMUX_PID_FILE,
  cmuxHubStopKey,
  cmuxKeeperKey,
  cmuxSourceKey,
  cmuxWorkspaceKey,
  stopSeatClaude,
} from "../src/runtime/cmux-session.ts";
import { processInfo } from "../src/runtime/keeper.ts";
import { REPORTED_EXIT_WINDOW_MS, SEAT_WORKSPACE_BUSY } from "../src/runtime/supervisor.ts";
import { crewKeeperDir, crewTokenPath } from "../src/store/crew-paths.ts";
import { patchCmuxState } from "./fake-cmux-lock.ts";
import { blockedHere, skipTestsIf } from "./sandbox-gaps.ts";
import {
  BRANCH,
  bus,
  clone,
  dbPath,
  dir,
  git,
  HUB_ROLES,
  make,
  recorded,
  reopenStore,
  root,
  seatState,
  store,
  TICKET,
  until,
  userLines,
} from "./supervisor-harness.ts";

skipTestsIf(await blockedHere("crew-run"));

interface FakeCmux {
  workspaces: {
    id: string;
    ref?: string;
    name: string;
    cwd: string;
    command: string;
    goneAt?: number;
  }[];
  sessions: { session_id: string; lifecycle: string; pid: number; workspace_id: string }[];
  sent: { ws: string; text: string }[];
  keys: { key: string; force: boolean }[];
  closed: string[];
  closeAttempts?: string[];
  calls: string[][];
  [k: string]: unknown;
}
const stateFile = () => join(dir, "cmux.json");
const fakeCmux = (over: Record<string, unknown> = {}) =>
  writeFileSync(
    stateFile(),
    JSON.stringify({ autoClaude: true, transcriptDir: dir, claudePid: process.pid, ...over }),
  );
const cmuxState = (): FakeCmux => JSON.parse(readFileSync(stateFile(), "utf8"));
const patch = (fn: (s: FakeCmux) => void) => patchCmuxState(stateFile(), fn);
const lifecycle = (l: string) =>
  patch((s) => {
    for (const r of s.sessions) r.lifecycle = l;
  });
/** The workspace the hub keeps for a seat in the Mission Control group. */
const seatWs = (seatId = "guido-1") => store.getSetting(cmuxSeatWorkspaceKey(seatId)) as string;
/** A run's launcher, sent into its seat's shell: `cd '<worktree>' && '<launcher>'`. */
const isLaunch = (text: string) => /^cd '[^']+' && '/.test(text);
const launches = () => (cmuxState().sent ?? []).filter((m) => isLaunch(m.text));
const briefs = () => (cmuxState().sent ?? []).filter((m) => !isLaunch(m.text));
/** The folder a launch changes to. */
const launchedIn = (text: string) => /^cd '([^']+)' && /.exec(text)?.[1] as string;
/** Every seat, and the group's anchor, has one workspace: the harness has three seats. */
const GROUP_WORKSPACES = 4;
/** Whether a process is gone (or a zombie no one has reaped: it runs nothing). */
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return /Z/.test(execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }));
  } catch {
    return true;
  }
};
/** Waits longer than `until`: a start first sets up the seats' workspaces in cmux. */
const untilStarted = (fn: () => unknown) => vi.waitFor(fn, { timeout: 15_000, interval: 20 });
/** The path a long message names. */
const messagePath = (text: string) => /Read (\S+) and act on it\.$/.exec(text)?.[1] as string;
const direction = () => {
  mkdirSync(join(clone, "docs"), { recursive: true });
  writeFileSync(join(clone, "docs/direction.md"), "Fixture direction");
  git(clone, "add", "-A");
  git(clone, "commit", "-qm", "fixture direction");
  git(clone, "push", "-q", "origin", "main");
};
const flight = {
  id: "flight-1",
  role: "FLIGHT",
  accountId: "claude-main",
  model: "opus",
  area: [],
};

/**
 * A dialog deadline longer than a few polls: each fake cmux call is a process start, so a poll can
 * take hundreds of ms under CI load. The harness's 50 ms default would fire before a poll sees the
 * dialog close or change.
 */
const DIALOG_DEADLINE_MS = 2000;
const pastDeadline = () => new Promise((r) => setTimeout(r, DIALOG_DEADLINE_MS + 500));

async function started(
  over: {
    cmuxDialogReportMs?: number;
    messageTypedWaitMs?: number;
    testWorkers?: number;
    extraSeat?: typeof flight;
    processStart?: (pid: number) => { startedAt: number; command: string } | null;
  } = {},
) {
  fakeCmux();
  const made = make({ cmuxState: stateFile(), ...over });
  made.sup.start();
  const { runId } = await made.sup.startRun("guido-1", 42);
  await untilStarted(() => expect(briefs()).toHaveLength(1));
  return { ...made, runId };
}

describe("a Claude run in cmux", () => {
  it("closes an unlisted pane when supervisor reconciliation runs (the control for the app-pane test)", async () => {
    fakeCmux({
      workspaces: [
        { id: "seat", ref: "workspace:2", name: "guido-1 · mc", cwd: clone, command: "zsh" },
      ],
      panels: [
        { id: "session", workspace_id: "seat", type: "terminal" },
        { id: "live-app", workspace_id: "seat", type: "terminal" },
      ],
    });
    store.setSetting("cmux.seat-workspaces", JSON.stringify({ "guido-1": "seat" }));
    store.setSetting(cmuxSeatWorkspaceKey("guido-1"), "seat");
    const { sup } = make({ cmuxState: stateFile(), appLayout: () => ({}) });
    await sup.reconcileCmuxWorkspaces?.();
    expect(cmuxState().closedSurfaces ?? []).toContain("live-app");
  });
  it("keeps a live app pane when supervisor reconciliation runs", async () => {
    fakeCmux({
      workspaces: [
        { id: "seat", ref: "workspace:2", name: "guido-1 · mc", cwd: clone, command: "zsh" },
      ],
      panels: [
        { id: "session", workspace_id: "seat", type: "terminal" },
        { id: "live-app", workspace_id: "seat", type: "terminal" },
      ],
    });
    store.setSetting("cmux.seat-workspaces", JSON.stringify({ "guido-1": "seat" }));
    store.setSetting(cmuxSeatWorkspaceKey("guido-1"), "seat");
    const { sup } = make({
      cmuxState: stateFile(),
      appLayout: () => ({
        "guido-1": { panes: ["live-app"], urls: ["http://127.0.0.1:5173"] },
      }),
    });
    await sup.reconcileCmuxWorkspaces?.();
    expect(cmuxState().closedSurfaces ?? []).not.toContain("live-app");
  });

  it("starts a Claude run in its seat's workspace", async () => {
    const { runId } = await started();
    const state = cmuxState();
    expect(state.workspaces).toHaveLength(GROUP_WORKSPACES);
    const own = state.workspaces.find((w) => w.id === seatWs());
    expect(own?.name).toBe("guido-1 · o/mc");
    // the launcher goes into the seat's shell, in the run's worktree
    expect(launches()).toHaveLength(1);
    expect(launches()[0]?.ws).toBe(seatWs());
    const worktree = store.seatSession("guido-1")?.worktree as string;
    expect(realpathSync(launchedIn(launches()[0]?.text as string))).toBe(realpathSync(worktree));
    // the hub's own settings and MCP config, interactive, claude's own session id
    const launcher = readFileSync(join(crewKeeperDir(dbPath, runId), "launch.zsh"), "utf8");
    expect(launcher).toContain("export VITEST_MAX_WORKERS='3'");
    expect(launcher).toContain("export VITEST_MAX_THREADS='3'");
    expect(launcher).toContain("export VITEST_MAX_FORKS='3'");
    expect(launcher).toContain("export PYTEST_XDIST_AUTO_NUM_WORKERS='3'");
    for (const flag of [
      "'--settings'",
      "'--mcp-config'",
      "'--strict-mcp-config'",
      "'--session-id'",
    ])
      expect(launcher).toContain(flag);
    for (const gone of ["'-p'", "'--output-format'", "'--max-budget-usd'"])
      expect(launcher).not.toContain(gone);
    // the brief is a message pointing at its file
    const text = briefs()[0]?.text as string;
    expect(text).toMatch(/^Mission Control sent you a message\. Read .+ and act on it\.$/);
    expect(readFileSync(messagePath(text), "utf8")).toContain("Fix the stop race");
    expect(JSON.parse(store.getSetting(cmuxWorkspaceKey(runId)) as string)).toMatchObject({
      workspace: seatWs(),
      pid: process.pid,
    });
    // the turn: running, then idle with the run still open
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    lifecycle("idle");
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    expect(store.run(runId)?.endedAt).toBeNull();
  });

  it("passes crew.testWorkers to the Claude launcher", async () => {
    const { runId } = await started({ testWorkers: 2 });
    const launcher = readFileSync(join(crewKeeperDir(dbPath, runId), "launch.zsh"), "utf8");
    expect(launcher).toContain("export VITEST_MAX_WORKERS='2'");
    expect(launcher).toContain("export VITEST_MAX_THREADS='2'");
    expect(launcher).toContain("export VITEST_MAX_FORKS='2'");
    expect(launcher).toContain("export PYTEST_XDIST_AUTO_NUM_WORKERS='2'");
  });

  it("seat state follows cmux", async () => {
    const { cfg } = await started();
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    lifecycle("idle");
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    lifecycle("needsInput");
    await until(() => expect(seatState("guido-1")).toBe("needs-input"));
    expect(store.seatSession("guido-1")?.reason).toBe(CMUX_NEEDS_INPUT_TEXT);
    const seat = agentViews(cfg, store).find((a) => a.id === "guido-1");
    expect(seat?.state).toBe("waiting-you");
    expect(seat?.note).toBe(CMUX_NEEDS_INPUT_TEXT);
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    lifecycle("idle");
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    expect(store.seatSession("guido-1")?.reason).toBeNull();
  });

  // #2304: a dialog nobody answered left the run "working" and FLIGHT idle
  it("a dialog left open is waiting, and FLIGHT is called with its question and options, once", async () => {
    await started();
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    patch((s) => {
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Which database should I use?",
        " ❯ 1. Postgres",
        "   2. SQLite",
        " Enter to select · Esc to cancel",
      ].join("\n");
    });
    // cmux's record still says running: the screen decides
    await until(() => expect(seatState("guido-1")).toBe("needs-input"));
    const calls = () =>
      Object.values(
        JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").signals ?? {},
      ) as { kind: string; evidence: string }[];
    await until(() => expect(calls()).toHaveLength(1));
    expect(calls()[0]).toMatchObject({ kind: "seat_call" });
    expect(calls()[0]?.evidence).toContain("Which database should I use?");
    expect(calls()[0]?.evidence).toContain("1. Postgres");
    expect(calls()[0]?.evidence).toContain("2. SQLite");
    await new Promise((r) => setTimeout(r, 300));
    expect(calls()).toHaveLength(1);
  });

  it("does not call FLIGHT when a stale cmux needs-input record outlives its dialog", async () => {
    await started({ cmuxDialogReportMs: DIALOG_DEADLINE_MS });
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    patch((s) => {
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Which database should I use?",
        " ❯ 1. Postgres",
        "   2. SQLite",
        " Enter to select · Esc to cancel",
      ].join("\n");
    });
    await until(() => expect(seatState("guido-1")).toBe("needs-input"));
    lifecycle("needsInput");
    patch((s) => {
      s.screen = "Claude is thinking";
    });
    await pastDeadline();
    const calls = Object.values(
      JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").signals ?? {},
    );
    expect(calls).toHaveLength(0);
  });

  it("does not call FLIGHT about a dialog whose turn ended before the deadline", async () => {
    await started({ cmuxDialogReportMs: DIALOG_DEADLINE_MS });
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    patch((s) => {
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Which database should I use?",
        " ❯ 1. Postgres",
        "   2. SQLite",
        " Enter to select · Esc to cancel",
      ].join("\n");
    });
    await until(() => expect(seatState("guido-1")).toBe("needs-input"));
    // the turn ends with the dialog's text still on screen: cmux's idle record wins
    lifecycle("idle");
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    await pastDeadline();
    const calls = Object.values(
      JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").signals ?? {},
    );
    expect(calls).toHaveLength(0);
  });

  it("restarts the dialog deadline when cmux changes dialogs without changing lifecycle", async () => {
    await started({ cmuxDialogReportMs: DIALOG_DEADLINE_MS });
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    patch((s) => {
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Which database should I use?",
        " ❯ 1. Postgres",
        "   2. SQLite",
        " Enter to select · Esc to cancel",
      ].join("\n");
    });
    await until(() => expect(seatState("guido-1")).toBe("needs-input"));
    lifecycle("needsInput");
    patch((s) => {
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Which cache should I use?",
        " ❯ 1. Redis",
        "   2. Memcached",
        " Enter to select · Esc to cancel",
      ].join("\n");
    });
    const calls = () =>
      Object.values(
        JSON.parse(store.getSetting(`${FLIGHT_SIGNALS_SETTING}:mc`) ?? "{}").signals ?? {},
      ) as { evidence: string }[];
    await until(() => expect(calls()).toHaveLength(1));
    expect(calls()[0]?.evidence).toContain("Which cache should I use?");
    expect(calls()[0]?.evidence).toContain("1. Redis");
    expect(calls()[0]?.evidence).not.toContain("Which database should I use?");
  });

  it("an operator's /clear keeps the run", async () => {
    const { runId } = await started();
    const fresh = "33333333-3333-4333-8333-333333333333";
    patch((s) => {
      for (const r of s.sessions) r.session_id = fresh;
    });
    await until(() => expect(store.run(runId)?.sessionId).toBe(fresh));
    expect(store.seatSession("guido-1")?.cliSessionId).toBe(fresh);
    expect(store.run(runId)?.endedAt).toBeNull();
    expect(cmuxState().closed ?? []).toEqual([]);
  });

  it("an operator's own prompt is a turn", async () => {
    const { runId } = await started();
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    lifecycle("idle");
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    lifecycle("running"); // typed into the workspace, not sent by the hub
    await until(() => expect(seatState("guido-1")).toBe("running"));
    lifecycle("idle");
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    expect(store.run(runId)?.endedAt).toBeNull();
  });

  /** The `t` of each line of Claude's own that the run transcript holds. */
  const copiedTs = (runId: string) =>
    readFileSync(store.run(runId)?.transcriptPath as string, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l).t)
      .filter((t) => t !== undefined);
  const claudeFile = () => {
    const rec = cmuxState().sessions[0];
    return join(dir, `${rec?.session_id}.jsonl`);
  };
  const claudeLines = (...ts: string[]) =>
    appendFileSync(
      claudeFile(),
      `${ts.map((t) => JSON.stringify({ type: "assistant", t })).join("\n")}\n`,
    );

  it("a restart attaches from the durable source cursor when the workspace setting has none", async () => {
    const first = await started();
    claudeLines("1", "2");
    await until(() => expect(copiedTs(first.runId)).toEqual(["1", "2"]));
    expect(store.getSetting(cmuxSourceKey(first.runId))).not.toBeNull();
    await first.sup.stopAll();
    reopenStore();
    // a resume that saved only {workspace, pid} before the hub went down
    const saved = JSON.parse(store.getSetting(cmuxWorkspaceKey(first.runId)) as string);
    store.setSetting(
      cmuxWorkspaceKey(first.runId),
      JSON.stringify({ workspace: saved.workspace, pid: saved.pid }),
    );
    const second = make({ cmuxState: stateFile() });
    second.sup.start();
    await until(() => expect(second.sup.sessionAlive?.("guido-1")).toBe(true));
    claudeLines("3");
    await until(() => expect(copiedTs(first.runId)).toEqual(["1", "2", "3"]));
    await new Promise((r) => setTimeout(r, 200));
    expect(copiedTs(first.runId)).toEqual(["1", "2", "3"]);
  });

  it("a hub restart with the saved pid dead resumes in the seat's workspace without copying Claude's transcript again", async () => {
    const first = await started();
    claudeLines("1", "2");
    await until(() => expect(copiedTs(first.runId)).toEqual(["1", "2"]));
    await first.sup.stopAll();
    reopenStore();
    // the process the hub saved is gone
    store.setSetting(
      cmuxWorkspaceKey(first.runId),
      JSON.stringify({
        ...JSON.parse(store.getSetting(cmuxWorkspaceKey(first.runId)) as string),
        pid: 2 ** 22 + 99,
      }),
    );
    const second = make({ cmuxState: stateFile() });
    second.sup.start();
    await until(() => expect(second.sup.sessionAlive?.("guido-1")).toBe(true));
    await until(() =>
      expect(
        readFileSync(join(crewKeeperDir(dbPath, first.runId), "launch.zsh"), "utf8"),
      ).toContain("'--resume'"),
    );
    // the seat's workspace stays: the resume is launched into it again
    await until(() => expect(launches()).toHaveLength(2));
    expect(launches().map((m) => m.ws)).toEqual([seatWs(), seatWs()]);
    expect(cmuxState().closed ?? []).toEqual([]);
    await until(() => expect(cmuxState().sessions).toHaveLength(1));
    claudeLines("3");
    await until(() => expect(copiedTs(first.runId)).toEqual(["1", "2", "3"]));
  });

  it("a hub restart with cmux down and the saved pid dead resumes the run on the keeper", async () => {
    const first = await started();
    await first.sup.stopAll();
    reopenStore();
    store.setSetting(
      cmuxWorkspaceKey(first.runId),
      JSON.stringify({
        ...JSON.parse(store.getSetting(cmuxWorkspaceKey(first.runId)) as string),
        pid: 2 ** 22 + 99,
      }),
    );
    // cmux is not running after a reboot, and will not start
    patch((s) => {
      s.down = true;
    });
    const second = make({ cmuxState: stateFile() });
    second.sup.start();
    await until(() => expect(recorded().length).toBeGreaterThan(0));
    expect(recorded()[0].argv as string[]).toContain("-p");
    expect(existsSync(join(crewKeeperDir(dbPath, first.runId), "keeper.pid"))).toBe(true);
    expect(store.run(first.runId)?.endedAt).toBeNull();
    expect(store.getSetting(cmuxWorkspaceKey(first.runId))).toBeNull();
  });

  it("a cmux start that shows no Claude goes on under a keeper, which gets the brief", async () => {
    // cmux opens the workspace but never shows a Claude: no record, no prompt, no transcript
    fakeCmux({ autoClaude: false });
    const made = make({ cmuxState: stateFile(), cmuxStartWaitMs: 300 });
    made.sup.start();
    const { runId } = await made.sup.startRun("guido-1", 42);
    await untilStarted(() => expect(userLines().join("\n")).toContain("Fix the stop race"));
    // the seat's workspace stays for its next run
    expect(cmuxState().closed ?? []).not.toContain(seatWs());
    const argv = recorded()[0].argv as string[];
    expect(argv).toContain("-p");
    expect(argv).toContain("--settings");
    expect(existsSync(join(crewKeeperDir(dbPath, runId), "keeper.pid"))).toBe(true);
    expect(store.getSetting(cmuxKeeperKey(runId))).toBe("1");
    expect(store.getSetting(cmuxWorkspaceKey(runId))).toBeNull();
    // the run carries on: its turn ends idle, not in error
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    expect(store.run(runId)?.endedAt).toBeNull();
    expect(briefs()).toEqual([]);
  });

  it("a started Claude that never shows as the run's own is stopped by its pid, the run starts again, and FLIGHT hears (#2381)", async () => {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      // a Claude at its prompt in the seat's shell, but no cmux record of the run's session and no transcript
      fakeCmux({ autoClaude: false });
      const made = make({ cmuxState: stateFile(), extraSeat: flight, cmuxAnswerWaitMs: 1000 });
      made.sup.start();
      const starting = made.sup.startRun("guido-1", 42);
      // the launcher's pid file, as the launcher writes it: the start waits on it
      await untilStarted(() => expect(launches()).toHaveLength(1));
      patch((s) => {
        s.screen = "❯ \n  ? for shortcuts";
      });
      const run = store.seatSession("guido-1")?.runId as string;
      writeFileSync(join(crewKeeperDir(dbPath, run), CMUX_PID_FILE), `${claude.pid}\n`);
      const { runId } = await starting;
      expect(runId).toBe(run);
      await untilStarted(() => expect(gone(claude.pid as number)).toBe(true));
      // the stopped Claude's frame is gone from the screen: the shell has its prompt back
      patch((s) => {
        s.screen = "$ ";
      });
      await untilStarted(() => expect(launches().length).toBeGreaterThanOrEqual(2));
      expect(made.log).toHaveBeenCalledWith(
        expect.stringContaining(`stopping ${runId}'s Claude (pid ${claude.pid})`),
      );
      const notes = store.comms(0).filter((c) => c.to === flight.id && c.text.includes(runId));
      expect(notes).toHaveLength(1);
      expect(notes[0]?.text).toContain("did not answer");
    } finally {
      claude.kill("SIGKILL");
    }
  }, 30_000);

  it("run A's end landing while run B runs in the seat's workspace never stops B's Claude (#2381)", async () => {
    const a = spawn("sleep", ["60"], { stdio: "ignore" });
    const b = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      fakeCmux({ claudePid: a.pid });
      const first = make({ cmuxState: stateFile() });
      first.sup.start();
      const runA = await first.sup.startRun("guido-1", 42);
      await untilStarted(() => expect(briefs()).toHaveLength(1));
      await first.sup.endRun("guido-1");
      await untilStarted(() => expect(gone(a.pid as number)).toBe(true));
      // run B starts in the same workspace, its Claude a new process
      patch((s) => {
        s.claudePid = b.pid;
      });
      const runB = await first.sup.startRun("guido-1", 42);
      expect(runB.runId).not.toBe(runA.runId);
      await untilStarted(() => expect(briefs()).toHaveLength(2));
      // A's end lands late, after an Update: the seat reads stopped while B's Claude still runs
      await first.sup.stopAll();
      reopenStore();
      store.setSeatSession({
        ...(store.seatSession("guido-1") as NonNullable<ReturnType<typeof store.seatSession>>),
        state: "stopped",
        updatedAt: Date.now(),
      });
      const exits = () => (cmuxState().sent ?? []).filter((m) => m.text === "/exit").length;
      const exitsBefore = exits();
      const second = make({ cmuxState: stateFile() });
      second.sup.start();
      // the next start on the seat leaves B's Claude alone: it is refused, and says why
      await expect(second.sup.startRun("guido-1", 43)).rejects.toMatchObject({ status: 409 });
      expect(gone(b.pid as number)).toBe(false);
      expect(exits()).toBe(exitsBefore);
      expect(launches()).toHaveLength(2);
      expect(store.run(runB.runId)?.endedAt).toBeNull();
      expect(second.log).toHaveBeenCalledWith(
        expect.stringContaining(`run ${runB.runId}, still open, has its Claude (pid ${b.pid})`),
      );
    } finally {
      a.kill("SIGKILL");
      b.kill("SIGKILL");
    }
  }, 30_000);

  it("a run saved before start times were kept, with no cmux record, is still stopped after an Update (#2381)", async () => {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      fakeCmux({ claudePid: claude.pid });
      const first = make({ cmuxState: stateFile() });
      first.sup.start();
      const { runId } = await first.sup.startRun("guido-1", 42);
      await untilStarted(() => expect(briefs()).toHaveLength(1));
      // the Update: the hub restarts with the record an older hub saved (pid only), and cmux
      // keeps no record of the session
      await first.sup.stopAll();
      reopenStore();
      const saved = JSON.parse(store.getSetting(cmuxWorkspaceKey(runId)) as string);
      store.setSetting(
        cmuxWorkspaceKey(runId),
        JSON.stringify({ workspace: saved.workspace, pid: saved.pid }),
      );
      patch((s) => {
        s.sessions = [];
      });
      // the new hub started after the run's Claude
      const second = make({ cmuxState: stateFile(), hubStartedAt: Date.now() + 5000 });
      second.sup.start();
      await until(() => expect(second.sup.sessionAlive?.("guido-1")).toBe(true));
      await second.sup.endRun("guido-1");
      await untilStarted(() => expect(gone(claude.pid as number)).toBe(true));
      expect(store.run(runId)?.endedAt).not.toBeNull();
      // the seat's shell is free: the next run starts, not 409
      patch((s) => {
        s.claudePid = process.pid;
      });
      await second.sup.startRun("guido-1", 42);
      await untilStarted(() => expect(launches()).toHaveLength(2));
    } finally {
      claude.kill("SIGKILL");
    }
  }, 30_000);

  it("a seat workspace cmux cannot find goes on under a keeper", async () => {
    // cmux answers its ping, but the workspaces it is asked for never show in its list
    fakeCmux({ autoClaude: false, hideWorkspaces: true });
    const made = make({ cmuxState: stateFile() });
    made.sup.start();
    const { runId } = await made.sup.startRun("guido-1", 42);
    await vi.waitFor(() => expect(userLines().join("\n")).toContain("Fix the stop race"), {
      timeout: 12_000,
      interval: 20,
    });
    expect(store.getSetting(cmuxKeeperKey(runId))).toBe("1");
    expect(store.run(runId)?.endedAt).toBeNull();
  });

  /** A process of the test's own: the hub takes a record whose pid is dead for a stale one. */
  const liveProcess = (): number => {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    onTestFinished(() => {
      child.kill("SIGKILL");
    });
    return child.pid as number;
  };

  it("a restored agent with a new pid is closed and resumed with the hub's command", async () => {
    const { runId, log } = await started();
    claudeLines("1", "2");
    await until(() => expect(copiedTs(runId)).toEqual(["1", "2"]));
    const stranger = liveProcess();
    // a Claude the hub did not start runs in the seat's workspace: it goes, and the seat gets a new one
    const first = seatWs();
    patch((s) => {
      for (const r of s.sessions) r.pid = stranger;
    });
    await until(() => expect(cmuxState().closed).toEqual([first]));
    await until(() =>
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(`run ${runId}'s CLI exited, ended by the hub's cmux restore`),
      ),
    );
    await untilStarted(() => expect(seatWs()).not.toBe(first));
    await untilStarted(() => expect(launches().at(-1)?.ws).toBe(seatWs()));
    expect(cmuxState().workspaces.map((w) => w.id)).not.toContain(first);
    expect(cmuxState().workspaces).toHaveLength(GROUP_WORKSPACES);
    const launcher = readFileSync(join(crewKeeperDir(dbPath, runId), "launch.zsh"), "utf8");
    expect(launcher).toContain("'--resume'");
    expect(launcher).toContain("'--settings'");
    expect(store.run(runId)?.endedAt).toBeNull();
    // Claude keeps writing the same transcript: its earlier lines are not copied again
    await until(() => expect(store.getSetting(cmuxWorkspaceKey(runId))).not.toBeNull());
    claudeLines("3");
    await until(() => expect(copiedTs(runId)).toEqual(["1", "2", "3"]));
  });

  it("a restart starts its new workspace only once cmux stops listing the closed one", async () => {
    const { runId } = await started();
    const stranger = liveProcess();
    const first = seatWs();
    // cmux answers the close at once but lists the workspace a second longer
    patch((s) => {
      s.linger = 1000;
      for (const r of s.sessions) r.pid = stranger;
    });
    await until(() => expect(cmuxState().closed).toEqual([first]));
    await untilStarted(() => expect(seatWs()).not.toBe(first));
    await untilStarted(() => expect(launches().at(-1)?.ws).toBe(seatWs()));
    // no new workspace was made while the old one of its name was still listed
    expect(cmuxState().sameName ?? []).toEqual([]);
    expect(store.run(runId)?.endedAt).toBeNull();
  }, 20_000);

  it("keeps the seat's workspace when the run ends, idle with its last ticket", async () => {
    const { sup, runId } = await started();
    const ws = seatWs();
    await sup.endRun("guido-1");
    expect(cmuxState().closed ?? []).not.toContain(ws);
    expect(cmuxState().workspaces.map((w) => w.id)).toContain(ws);
    expect(store.getSetting(cmuxWorkspaceKey(runId))).toBeNull();
    expect(store.run(runId)?.endedAt).not.toBeNull();
    await until(() =>
      expect((cmuxState().statuses as Record<string, Record<string, string>>)[ws]).toMatchObject({
        "mc-seat": "Idle · mc#42",
      }),
    );
  });

  it("ends a run when cmux cannot list its workspaces, and keeps the seat's workspace", async () => {
    const { sup, runId } = await started();
    const ws = seatWs();
    patch((s) => {
      s.listWorkspacesFails = true;
    });

    await sup.endRun("guido-1");

    expect(store.run(runId)?.endedAt).not.toBeNull();
    expect(store.getSetting(cmuxWorkspaceKey(runId))).toBeNull();
    expect(cmuxState().closeAttempts ?? []).not.toContain(ws);
  });

  it("a Claude exit leaves the seat's workspace open for its next run", async () => {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    fakeCmux({ claudePid: claude.pid });
    const { sup } = make({ cmuxState: stateFile() });
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    const ws = seatWs();

    claude.kill("SIGKILL");

    await until(() => expect(store.run(runId)?.endedAt).not.toBeNull());
    expect(cmuxState().closeAttempts ?? []).not.toContain(ws);
    expect(cmuxState().workspaces.map((w) => w.id)).toContain(ws);
    expect(store.getSetting(cmuxWorkspaceKey(runId))).toBeNull();
    patch((s) => {
      s.claudePid = process.pid;
    });
    await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(launches()).toHaveLength(2));
    expect(launches().map((m) => m.ws)).toEqual([ws, ws]);
  });

  it("five runs in a row on one seat start in its one workspace", async () => {
    fakeCmux();
    const { sup } = make({ cmuxState: stateFile() });
    sup.start();
    for (let n = 1; n <= 5; n++) {
      await sup.startRun("guido-1", 42);
      await untilStarted(() => expect(briefs()).toHaveLength(n));
      await sup.endRun("guido-1");
    }
    const ws = seatWs();
    expect(launches().map((m) => m.ws)).toEqual([ws, ws, ws, ws, ws]);
    expect(cmuxState().workspaces).toHaveLength(GROUP_WORKSPACES);
    expect(cmuxState().workspaces.filter((w) => w.name === "guido-1 · o/mc")).toHaveLength(1);
    expect(cmuxState().closed ?? []).toEqual([]);
    expect(cmuxState().sameName ?? []).toEqual([]);
  }, 60_000);

  it("keeper runs while cmux is down leave the seat's workspace for its next cmux start", async () => {
    const { sup } = await started();
    const ws = seatWs();
    await sup.endRun("guido-1");
    patch((s) => {
      s.down = true;
    });
    for (let n = 0; n < 3; n++) {
      await sup.startRun("guido-1", 42);
      await sup.endRun("guido-1");
    }
    patch((s) => {
      s.down = false;
    });

    await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(launches()).toHaveLength(2));
    expect(launches().map((m) => m.ws)).toEqual([ws, ws]);
    expect(seatWs()).toBe(ws);
    expect(cmuxState().workspaces).toHaveLength(GROUP_WORKSPACES);
    expect(cmuxState().sameName ?? []).toEqual([]);
    // ten keeper runs: 12 s on an idle Mac, past 20 s under load (#2302)
  }, 60_000);

  it.each([
    ["refuses the hub", { denied: true }],
    ["is down", { down: true }],
  ])("starts FLIGHT on the keeper when cmux %s", async (_what, over) => {
    direction();
    fakeCmux(over);
    const { sup, log } = make({ cmuxState: stateFile(), extraSeat: flight });
    sup.start();
    const { runId } = await sup.startWatch(flight.id);
    await until(() => expect(recorded().length).toBeGreaterThan(0));
    const argv = recorded()[0].argv as string[];
    expect(argv).toContain("-p");
    expect(argv).toContain("--settings");
    expect(existsSync(join(crewKeeperDir(dbPath, runId), "keeper.pid"))).toBe(true);
    expect(cmuxState().workspaces ?? []).toEqual([]);
    expect(store.getSetting(cmuxKeeperKey(runId))).toBe("1");
    expect(log.mock.calls.some(([m]) => String(m).includes("starting on the keeper instead"))).toBe(
      true,
    );
  });

  it("reads the seat's context use from Claude's transcript", async () => {
    const { sup, runId } = await started();
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    appendFileSync(
      claudeFile(),
      `${JSON.stringify({
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "hi" }],
          usage: {
            input_tokens: 1000,
            output_tokens: 50,
            cache_read_input_tokens: 140_000,
            cache_creation_input_tokens: 12_000,
          },
        },
      })}\n`,
    );
    await until(() => expect(store.digest(runId)?.contextTokens).toBe(153_000));
    lifecycle("idle");
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    expect((await sup.contextUsage("guido-1"))?.total).toBe(153_000);
  });

  it("takes a run back after a hub restart by attaching to its workspace", async () => {
    const first = await started();
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    const before = cmuxState().workspaces.length;
    await first.sup.stopAll();
    reopenStore();
    const second = make({ cmuxState: stateFile() });
    second.sup.start();
    await until(() => expect(second.sup.sessionAlive?.("guido-1")).toBe(true));
    lifecycle("idle");
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    expect(cmuxState().workspaces).toHaveLength(before);
    expect(store.run(first.runId)?.endedAt).toBeNull();
  });

  // #2413: an interrupt runs no Stop hook, so cmux's record went on saying `running` over an idle
  // prompt, busy() named the seat for hours and every Update was refused
  it("a turn ended under a stale running record is not busy, interrupted or across a hub restart", async () => {
    const rule = "─".repeat(60);
    const idle = [" ✻ Welcome to Claude Code!", rule, "❯ ", rule, "  ? for shortcuts"].join("\n");
    fakeCmux();
    const first = make({ cmuxState: stateFile(), cmuxStaleRunningMs: 300 });
    first.sup.start();
    await first.sup.startRun("guido-1", 42);
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    patch((s) => {
      s.screen = `✻ Thinking… (3s · esc to interrupt)\n${idle}`;
    });
    lifecycle("running");
    await untilStarted(() => expect(seatState("guido-1")).toBe("running"));
    expect(first.sup.busy()).toEqual([{ seatId: "guido-1", state: "running" }]);
    await first.sup.interrupt("guido-1");
    await until(() => expect(cmuxState().keys.some((k) => k.key === "escape")).toBe(true));
    // Claude is back at its prompt; cmux's record still says running
    patch((s) => {
      s.screen = idle;
    });
    await until(() => expect(first.sup.busy()).toEqual([]));
    expect(seatState("guido-1")).toBe("idle");
    // the Update restarts the hub, which attaches to the seat on that same record
    await first.sup.stopAll();
    reopenStore();
    const second = make({ cmuxState: stateFile(), cmuxStaleRunningMs: 300 });
    second.sup.start();
    await until(() => expect(second.sup.sessionAlive?.("guido-1")).toBe(true));
    await until(() => expect(second.sup.busy()).toEqual([]));
  });

  it("a restart attaches to the run's live Claude in its seat's workspace when cmux cannot list sessions, and types no launch", async () => {
    const first = await started();
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    const token = readFileSync(crewTokenPath(dbPath, first.runId), "utf8");
    await first.sup.stopAll();
    reopenStore();
    // just after an Update cmux does not answer `sessions` for a moment
    patch((s) => {
      s.sessionsFailUntil = Date.now() + 3000;
    });
    const second = make({ cmuxState: stateFile() });
    second.sup.start();
    await until(() => expect(second.sup.sessionAlive?.("guido-1")).toBe(true));
    await new Promise((r) => setTimeout(r, 3500));
    expect(launches()).toHaveLength(1);
    expect(store.run(first.runId)?.endedAt).toBeNull();
    // the Claude kept its MCP token: its mc tools still answer
    expect(readFileSync(crewTokenPath(dbPath, first.runId), "utf8")).toBe(token);
  }, 20_000);

  // #2508: macOS gave a dead Claude's pid to a system service; cmux still listed it
  it.each([
    ["its own command", undefined],
    ["claude only in an argument", "/usr/bin/grep claude large.log"],
    ["claude-code only in an argument", "npm view @anthropic-ai/claude-code version"],
  ])(
    "a listed pid that is alive but not a Claude (%s) is gone: the start goes ahead and nothing is signalled",
    async (_name, command) => {
      const reused = spawn("sleep", ["60"], { stdio: "ignore" });
      try {
        const { sup, runId } = await started(
          command === undefined
            ? {}
            : {
                processStart: (pid) =>
                  pid === reused.pid ? { startedAt: Date.now(), command } : null,
              },
        );
        await sup.endRun("guido-1");
        expect(store.run(runId)?.endedAt).not.toBeNull();
        patch((s) => {
          s.sessions = [
            {
              session_id: "dead-claude",
              lifecycle: "idle",
              pid: reused.pid as number,
              workspace_id: seatWs(),
            },
          ];
          s.screen = "$ ";
        });
        await sup.startRun("guido-1", 42);
        await untilStarted(() => expect(launches()).toHaveLength(2));
        expect(gone(reused.pid as number)).toBe(false);
        expect(reused.signalCode).toBeNull();
      } finally {
        reused.kill("SIGKILL");
      }
    },
    30_000,
  );

  // an npm global install runs Claude as `node /prefix/bin/claude`, a link into the package
  it("a listed pid running node on an npm bin link into the claude-code package is a Claude: the start stops it", async () => {
    const orphan = spawn("sleep", ["60"], { stdio: "ignore" });
    const prefix = mkdtempSync(join(tmpdir(), "mc-npm-"));
    try {
      const pkg = join(prefix, "lib/node_modules/@anthropic-ai/claude-code");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "cli.js"), "");
      mkdirSync(join(prefix, "bin"));
      symlinkSync(join(pkg, "cli.js"), join(prefix, "bin/claude"));
      const { sup, runId } = await started({
        processStart: (pid) =>
          pid === orphan.pid
            ? { startedAt: Date.now(), command: `node ${join(prefix, "bin/claude")} --resume x` }
            : null,
      });
      await sup.endRun("guido-1");
      expect(store.run(runId)?.endedAt).not.toBeNull();
      patch((s) => {
        s.sessions = [
          {
            session_id: "orphan",
            lifecycle: "idle",
            pid: orphan.pid as number,
            workspace_id: seatWs(),
          },
        ];
        s.screen = "$ ";
      });
      // only a pid known to be a Claude is stopped: the orphan must be gone before the next launch
      await sup.startRun("guido-1", 42);
      await untilStarted(() => expect(launches()).toHaveLength(2));
      expect(gone(orphan.pid as number)).toBe(true);
    } finally {
      orphan.kill("SIGKILL");
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it("a start refuses to launch while cmux cannot say what runs in the seat's workspace", async () => {
    const orphan = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      // `sleep` stands in for the Claude here: ps names it as one
      const { sup, runId } = await started({
        processStart: (pid) =>
          pid === orphan.pid ? { startedAt: Date.now(), command: "claude --resume x" } : null,
      });
      await sup.endRun("guido-1");
      expect(store.run(runId)?.endedAt).not.toBeNull();
      // a Claude no saved pid names still runs there, and cmux cannot list sessions for now
      patch((s) => {
        s.sessions = [
          {
            session_id: "orphan",
            lifecycle: "idle",
            pid: orphan.pid as number,
            workspace_id: seatWs(),
          },
        ];
        s.sessionsFailUntil = Date.now() + 60_000;
      });
      await expect(sup.startRun("guido-1", 42)).rejects.toMatchObject({
        status: 409,
        message: SEAT_WORKSPACE_BUSY,
      });
      expect(launches()).toHaveLength(1);
      expect(gone(orphan.pid as number)).toBe(false);
    } finally {
      orphan.kill("SIGKILL");
    }
  });

  // #2456: a Claude cmux does not list, left by a run the hub ended, held the seat's workspace for hours
  const CLAUDE_SCREEN = ["─".repeat(60), "❯ ", "─".repeat(60), "  ? for shortcuts"].join("\n");

  it("stops a Claude cmux does not list and no open run owns, then starts in cmux", async () => {
    const orphan = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      const { sup, runId } = await started();
      // the launcher's pid file names the Claude; the run ends (its folder goes) while it still runs
      writeFileSync(join(crewKeeperDir(dbPath, runId), CMUX_PID_FILE), String(orphan.pid));
      await sup.endRun("guido-1");
      patch((s) => {
        s.sessions = [];
        s.screen = CLAUDE_SCREEN;
      });
      const starting = sup.startRun("guido-1", 42);
      await untilStarted(() => expect(gone(orphan.pid as number)).toBe(true));
      // the shell redraws its prompt over the stopped Claude's frame
      patch((s) => {
        s.screen = "$ ";
      });
      const next = await starting;
      await untilStarted(() => expect(launches()).toHaveLength(2));
      expect(store.getSetting(cmuxKeeperKey(next.runId))).toBeNull();
    } finally {
      orphan.kill("SIGKILL");
    }
  }, 30_000);

  /** A seat start that finds a Claude it cannot clear starts on the keeper, with nothing typed. */
  async function guardedStart(prepare?: () => void) {
    const { sup, runId } = await started();
    await sup.endRun("guido-1");
    expect(store.run(runId)?.endedAt).not.toBeNull();
    patch((s) => {
      s.sessions = [];
      s.screen = CLAUDE_SCREEN;
    });
    prepare?.();
    const next = await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(userLines().join("\n")).toContain("Fix the stop race"));
    expect(launches()).toHaveLength(1);
    expect(store.getSetting(cmuxKeeperKey(next.runId))).toBe("1");
  }

  it("starts on the keeper and types no launch while the screen shows a Claude no run names", async () => {
    await guardedStart();
  }, 30_000);

  it("an exited Claude's frame above the shell's prompt does not hold the seat: the start uses cmux (#2456)", async () => {
    const { sup, runId } = await started();
    await sup.endRun("guido-1");
    expect(store.run(runId)?.endedAt).not.toBeNull();
    patch((s) => {
      s.sessions = [];
      s.screen = [CLAUDE_SCREEN, "guido-1-2438 $ "].join("\n");
    });
    const next = await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(launches()).toHaveLength(2));
    expect(store.getSetting(cmuxKeeperKey(next.runId))).toBeNull();
  }, 30_000);

  it("an exited Claude's footerless frame above the shell's prompt does not hold the seat either (#2456)", async () => {
    const { sup, runId } = await started();
    await sup.endRun("guido-1");
    expect(store.run(runId)?.endedAt).not.toBeNull();
    patch((s) => {
      s.sessions = [];
      s.screen = [...CLAUDE_SCREEN.split("\n").slice(0, 3), "guido-1-2438 $ "].join("\n");
    });
    const next = await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(launches()).toHaveLength(2));
    expect(store.getSetting(cmuxKeeperKey(next.runId))).toBeNull();
  }, 30_000);

  it("a live Claude whose footer wraps over two lines is still guarded: the keeper starts, nothing is typed (#2456)", async () => {
    await guardedStart(() =>
      patch((s) => {
        s.screen = [
          ...CLAUDE_SCREEN.split("\n").slice(0, 3),
          "  ⏵⏵ bypass permissions",
          "  on (shift+tab to cycle)",
        ].join("\n");
      }),
    );
  }, 30_000);

  it("a saved pid that is another process now does not clear the guard: the keeper starts, nothing is killed or typed", async () => {
    const other = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      await guardedStart(() =>
        store.setSetting(
          "cmux.seatClaude:guido-1",
          JSON.stringify({ runId: "old", pid: other.pid, pidStart: 1000 }),
        ),
      );
      expect(gone(other.pid as number)).toBe(false);
    } finally {
      other.kill("SIGKILL");
    }
  }, 30_000);

  it("a screen the hub cannot read does not clear the guard: the keeper starts and nothing is typed", async () => {
    await guardedStart(() =>
      patch((s) => {
        s.readScreenFails = true;
      }),
    );
  }, 30_000);

  it("a screen that cannot be read after a stop does not clear the guard", async () => {
    const orphan = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      const { sup, runId } = await started();
      writeFileSync(join(crewKeeperDir(dbPath, runId), CMUX_PID_FILE), String(orphan.pid));
      await sup.endRun("guido-1");
      patch((s) => {
        s.sessions = [];
        s.screen = CLAUDE_SCREEN;
      });
      const next = sup.startRun("guido-1", 42);
      await untilStarted(() => expect(gone(orphan.pid as number)).toBe(true));
      patch((s) => {
        s.readScreenFails = true;
      });
      const { runId: nextId } = await next;
      expect(launches()).toHaveLength(1);
      expect(store.getSetting(cmuxKeeperKey(nextId))).toBe("1");
    } finally {
      orphan.kill("SIGKILL");
    }
  }, 30_000);

  it("FLIGHT hears once when a second start in a row runs under the keeper because cmux is down", async () => {
    fakeCmux({ down: true });
    const made = make({ cmuxState: stateFile(), extraSeat: flight });
    made.sup.start();
    await made.sup.startRun("guido-1", 42);
    await made.sup.endRun("guido-1");
    const heard = () =>
      store.comms(0).filter((c) => c.to === flight.id && c.text.includes("in a row"));
    expect(heard()).toHaveLength(0);
    await made.sup.startRun("guido-1", 42);
    expect(heard()).toHaveLength(1);
  }, 30_000);

  /** A run whose Claude is killed after the given report and push times: how it ends. */
  async function exitAfter(reportedAgoMs: number, pushedAgoMs: number) {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    fakeCmux({ claudePid: claude.pid });
    const { sup } = make({ cmuxState: stateFile() });
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    const t = Date.now();
    store.addEvidence(runId, "done", t - reportedAgoMs, {
      tests: [],
      testsAdded: [],
      doneWhen: [],
    });
    store.setRunPush({ runId, sha: "a".repeat(40), at: t - pushedAgoMs });
    claude.kill("SIGKILL");
    await until(() => expect(store.run(runId)?.endedAt).not.toBeNull());
    return store.run(runId)?.status;
  }

  it("a Claude that exits long after its report, though just after a push, ends its run failed", async () => {
    expect(await exitAfter(REPORTED_EXIT_WINDOW_MS + 60_000, 0)).toBe("failed");
  });

  it("a Claude that exits just after a report on an old push ends its run failed", async () => {
    expect(await exitAfter(0, REPORTED_EXIT_WINDOW_MS + 60_000)).toBe("failed");
  });

  it("a Claude that exits after a report its push came before ends its run failed", async () => {
    // the hub pushes after a report, so a push older than the last report is not that report's
    expect(await exitAfter(1000, 60_000)).toBe("failed");
  });

  it("a Claude that exits just after its report and push ends its run ok, not failed", async () => {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    fakeCmux({ claudePid: claude.pid });
    const { sup } = make({ cmuxState: stateFile() });
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    store.addEvidence(runId, "done", Date.now(), { tests: [], testsAdded: [], doneWhen: [] });
    store.setRunPush({ runId, sha: "a".repeat(40), at: Date.now() });

    claude.kill("SIGKILL");

    await until(() => expect(store.run(runId)?.endedAt).not.toBeNull());
    expect(store.run(runId)?.status).toBe("ok");
    expect(seatState("guido-1")).toBe("idle");
  });

  // #2441: another session of the run stopped its Claude, and the run's own session then found it gone
  /** A Claude that ignores SIGTERM: its stop by signal takes STOP_WAIT_MS (3 s) before SIGKILL. */
  const stubbornClaude = () =>
    spawn("sh", ["-c", "trap '' TERM; exec sleep 60"], { stdio: "ignore" });
  const stopFromOutside = (runId: string, pid: number) =>
    stopSeatClaude({ agents: async () => [] } as unknown as Cmux, "seat-ws", pid, {
      runId,
      pidStart: processInfo(pid)?.startedAt as number,
      reason: "its session closed",
      graceMs: 100,
    });

  it("a run whose Claude the hub stopped outside its session ends as the hub's stop, at the stop's start", async () => {
    const claude = stubbornClaude();
    fakeCmux({ claudePid: claude.pid });
    const { sup, log } = make({ cmuxState: stateFile() });
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    const before = Date.now();
    expect(await stopFromOutside(runId, claude.pid as number)).toBe(true);
    // the stop took its 3 s: the run ended when it began, not when a poll found the Claude gone
    expect(Date.now() - before).toBeGreaterThan(2000);

    await until(() => expect(store.run(runId)?.endedAt).not.toBeNull());
    expect(store.run(runId)?.endedAt).toBeGreaterThanOrEqual(before);
    expect(store.run(runId)?.endedAt).toBeLessThan(before + 1000);
    expect(store.run(runId)?.status).toBe("ok");
    expect(store.getSetting(cmuxHubStopKey(runId))).toBeNull();
    expect(seatState("guido-1")).toBe("idle");
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(`run ${runId}'s CLI exited, ended by the hub`),
    );
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining("the Claude process in cmux ended"),
    );
  });

  it("a hub restarted during its stop of a run's Claude ends the run as that stop, at its time", async () => {
    const claude = stubbornClaude();
    fakeCmux({ claudePid: claude.pid });
    const first = make({ cmuxState: stateFile() });
    first.sup.start();
    const { runId } = await first.sup.startRun("guido-1", 42);
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    const stopping = stopFromOutside(runId, claude.pid as number);
    // the stop is kept as it begins; the hub goes down before the Claude is gone
    await until(() => expect(store.getSetting(cmuxHubStopKey(runId))).not.toBeNull());
    const kept = JSON.parse(store.getSetting(cmuxHubStopKey(runId)) as string);
    await first.sup.stopAll();
    expect(await stopping).toBe(true);
    expect(store.run(runId)?.endedAt).toBeNull();
    reopenStore();

    const second = make({ cmuxState: stateFile() });
    second.sup.start();
    await untilStarted(() => expect(store.run(runId)?.endedAt).not.toBeNull());
    expect(store.run(runId)?.endedAt).toBe(kept.at);
    expect(store.run(runId)?.status).toBe("ok");
    expect(store.getSetting(cmuxHubStopKey(runId))).toBeNull();
    await until(() => expect(seatState("guido-1")).toBe("idle"));
    // the run was not resumed: one launch, the first
    expect(launches()).toHaveLength(1);
    expect(second.log).not.toHaveBeenCalledWith(
      expect.stringContaining("the Claude process in cmux ended"),
    );
  });

  it("a hub's stop of a second Claude of the run, then a restart and the run's own Claude gone, ends the run as that stop (#2441)", async () => {
    const tracked = spawn("sleep", ["60"], { stdio: "ignore" });
    const second = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      fakeCmux({ claudePid: tracked.pid });
      const first = make({ cmuxState: stateFile() });
      first.sup.start();
      const { runId } = await first.sup.startRun("guido-1", 42);
      await untilStarted(() => expect(briefs()).toHaveLength(1));
      lifecycle("running");
      await until(() => expect(seatState("guido-1")).toBe("running"));
      // the stop of a Claude cmux does not list, whose pid is not the one the run's session tracks
      await until(() => expect(processInfo(second.pid as number)?.startedAt).toBeDefined());
      expect(await stopFromOutside(runId, second.pid as number)).toBe(true);
      const kept = JSON.parse(store.getSetting(cmuxHubStopKey(runId)) as string);
      expect(kept.pid).toBe(second.pid);
      await first.sup.stopAll();
      reopenStore();

      const again = make({ cmuxState: stateFile() });
      again.sup.start();
      await until(() => expect(again.sup.sessionAlive?.("guido-1")).toBe(true));
      expect(store.run(runId)?.endedAt).toBeNull();
      tracked.kill("SIGKILL");
      await until(() => expect(store.run(runId)?.endedAt).not.toBeNull());
      expect(store.run(runId)?.endedAt).toBe(kept.at);
      expect(again.log).not.toHaveBeenCalledWith(
        expect.stringContaining("the Claude process in cmux ended"),
      );
    } finally {
      tracked.kill("SIGKILL");
      second.kill("SIGKILL");
    }
  });

  it("ending a run through its session's close ends it as the hub's stop, never as the Claude process ending (#2441)", async () => {
    // the incident's caller: the session's own close stops the Claude ("its session closed")
    const claude = stubbornClaude();
    try {
      fakeCmux({ claudePid: claude.pid });
      const { sup, log } = make({ cmuxState: stateFile() });
      sup.start();
      const { runId } = await sup.startRun("guido-1", 42);
      await untilStarted(() => expect(briefs()).toHaveLength(1));
      lifecycle("running");
      await until(() => expect(seatState("guido-1")).toBe("running"));
      await sup.endRun("guido-1");
      // the Claude ignores SIGTERM: it was signalled and is gone only once SIGKILL lands
      await until(() => expect(gone(claude.pid as number)).toBe(true));
      await until(() => expect(store.run(runId)?.endedAt).not.toBeNull());
      expect(log).toHaveBeenCalledWith(expect.stringContaining("(its session closed)"));
      // give any later poll its chance to call the exit a crash
      await new Promise((r) => setTimeout(r, 1500));
      expect(log).not.toHaveBeenCalledWith(
        expect.stringContaining("the Claude process in cmux ended"),
      );
      expect(store.getSetting(cmuxHubStopKey(runId))).toBeNull();
    } finally {
      claude.kill("SIGKILL");
    }
  });

  // #2449: the Claude was still running when the restarted hub attached, and went later
  it("a hub restarted while the Claude it was stopping still runs ends the run as that stop when it goes", async () => {
    const claude = stubbornClaude();
    fakeCmux({ claudePid: claude.pid });
    const first = make({ cmuxState: stateFile() });
    first.sup.start();
    const { runId } = await first.sup.startRun("guido-1", 42);
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    const saved = JSON.parse(store.getSetting(cmuxWorkspaceKey(runId)) as string);
    // a real stop: the Claude ignores SIGTERM, so it stays alive for STOP_WAIT_MS after the log line
    let keptAtLog: string | null | undefined;
    const stopping = stopSeatClaude(
      { agents: async () => [] } as unknown as Cmux,
      saved.workspace,
      claude.pid as number,
      {
        runId,
        pidStart: processInfo(claude.pid as number)?.startedAt as number,
        reason: "its session closed",
        graceMs: 100,
        log: (m) => {
          if (m.startsWith("stopping ")) keptAtLog = store.getSetting(cmuxHubStopKey(runId));
        },
      },
    );
    await until(() => expect(keptAtLog).not.toBeUndefined());
    // the record exists the moment the line is logged, so a restart right after it finds it
    expect(keptAtLog).not.toBeNull();
    const at = JSON.parse(keptAtLog as string).at as number;
    expect(processInfo(claude.pid as number)).toBeDefined();
    await first.sup.stopAll();
    reopenStore();

    const second = make({ cmuxState: stateFile() });
    second.sup.start();
    await until(() => expect(second.sup.sessionAlive?.("guido-1")).toBe(true));
    expect(store.run(runId)?.endedAt).toBeNull();
    // the stop's own SIGKILL takes the Claude out after the restarted hub attached
    expect(await stopping).toBe(true);

    await until(() => expect(store.run(runId)?.endedAt).not.toBeNull());
    expect(store.run(runId)?.endedAt).toBe(at);
    expect(store.run(runId)?.status).toBe("ok");
    expect(second.log).not.toHaveBeenCalledWith(
      expect.stringContaining("the Claude process in cmux ended"),
    );
  });

  // #2371: a loop run's Claude gone just after its push left its draft PR with no run
  it("a loop run whose Claude exits just after its report and push stays open on its seat, for the engine to set aside", async () => {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    fakeCmux({ claudePid: claude.pid });
    const { sup, log } = make({ cmuxState: stateFile() });
    const idleEvents: string[] = [];
    sup.on((event) => {
      if (event.kind === "idle") idleEvents.push(event.runId);
    });
    sup.start();
    // as the engine starts a ticket run
    const { runId } = await sup.startRun("guido-1", 42, { loop: NEW_LOOP });
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    store.setRunLoop(runId, { ...NEW_LOOP, phase: "ci", prNumber: 7 });
    store.addEvidence(runId, "done", Date.now(), { tests: [], testsAdded: [], doneWhen: [] });
    store.setRunPush({ runId, sha: "a".repeat(40), at: Date.now() });
    const worktree = store.seatSession("guido-1")?.worktree;

    claude.kill("SIGKILL");

    await until(() => expect(sup.sessionAlive?.("guido-1")).toBe(false));
    await until(() =>
      expect(log.mock.calls.some(([m]) => /exited after its report and push/.test(m))).toBe(true),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(`run ${runId}'s CLI exited, on its own`),
    );
    // the run goes on, its PR still owned; nothing marks it failed or the seat in error
    expect(store.run(runId)?.endedAt).toBeNull();
    expect(store.run(runId)?.status).not.toBe("failed");
    expect(store.seatSession("guido-1")?.runId).toBe(runId);
    expect(seatState("guido-1")).toBe("idle");
    // This event is the real supervisor/engine boundary. Without reportedExit's preservation
    // branch, onExit ends the run instead and Engine.start never gets an idle event to set aside.
    expect(idleEvents).toEqual([runId]);
    // the engine's set-aside frees the seat with no Claude to close
    expect(await sup.setAside(runId)).toEqual({ worktree });
    expect(store.seatSession("guido-1")?.runId).toBeNull();
    expect(store.run(runId)?.endedAt).toBeNull();
  });

  it("resume_seat puts a working run whose Claude exited, and was set aside, back on its seat in its worktree (#2521)", async () => {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    fakeCmux({ claudePid: claude.pid });
    const { sup, cfg } = make({ cmuxState: stateFile() });
    cfg.crew?.sessions[0]?.seats.push({
      id: "flight-1",
      role: "FLIGHT",
      accountId: "claude-main",
      model: "haiku",
      area: [],
    });
    const repo = cfg.repos[0];
    if (repo) repo.flightPowers = "superuser";
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42, { loop: NEW_LOOP });
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    store.addEvidence(runId, "done", Date.now(), { tests: [], testsAdded: [], doneWhen: [] });
    store.setRunPush({ runId, sha: "a".repeat(40), at: Date.now() });
    const worktree = store.seatSession("guido-1")?.worktree;

    // the process ends while the run is still working, then the engine sets the run aside
    claude.kill("SIGKILL");
    await until(() => expect(sup.sessionAlive?.("guido-1")).toBe(false));
    expect(await sup.setAside(runId)).toEqual({ worktree });
    expect(store.seatSession("guido-1")?.runId).toBeNull();
    expect(store.run(runId)).toMatchObject({ endedAt: null, loop: { phase: "working" } });

    store.upsertRun({
      id: "flight-1:r",
      agentId: "flight-1",
      repoId: "mc",
      seq: 1,
      startedAt: Date.now(),
      endedAt: null,
      status: "running",
      sessionId: "cli",
      model: "haiku",
      branch: null,
      ticket: null,
      costUsd: null,
      tokens: null,
      transcriptPath: "/x",
      prs: [],
      summary: null,
    });
    store.setSeatSession({
      seatId: "flight-1",
      runId: "flight-1:r",
      cliSessionId: "cli",
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: Date.now(),
    });
    const tools = createFlightTools({
      config: cfg,
      store,
      bus,
      supervisor: sup,
      engine: { status: () => ({ on: true, note: null }) },
      now: () => Date.now(),
      log: () => {},
    } as unknown as FlightToolsDeps);

    const result = await tools
      .find((t) => t.name === "resume_seat")
      ?.call(
        { seatId: "flight-1", runId: "flight-1:r" },
        { seat: "guido-1", basis: "its process ended mid-build" },
      );

    expect(result?.isError).toBeFalsy();
    expect(result).toMatchObject({ text: expect.stringContaining("waking") });
    expect(store.seatSession("guido-1")).toMatchObject({ runId, worktree });
    expect(store.run(runId)?.endedAt).toBeNull();
  });

  it("logs a pending transfer exit and the dead-process cmux detector", async () => {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    fakeCmux({ claudePid: claude.pid });
    const { sup, log } = make({ cmuxState: stateFile() });
    sup.start();
    const { runId } = await sup.startRun("guido-1", 42);
    await untilStarted(() => expect(briefs()).toHaveLength(1));
    store.setSetting(
      `account-transfer:${runId}`,
      JSON.stringify({ source: "source", target: "target", pending: true }),
    );

    claude.kill("SIGKILL");

    await until(() =>
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          `Claude exited in the seat's workspace (its process ${claude.pid} is gone)`,
        ),
      ),
    );
    await until(() =>
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          `run ${runId}'s CLI exited, as part of its pending account transfer`,
        ),
      ),
    );
  });

  it.each([
    [
      "operator",
      (sup: Awaited<ReturnType<typeof make>>["sup"], _runId: string) => sup.endRun("guido-1"),
    ],
    [
      "engine",
      (sup: Awaited<ReturnType<typeof make>>["sup"], runId: string) => sup.endRunByEngine(runId),
    ],
  ])("logs when the %s ends a Claude run", async (owner, end) => {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    fakeCmux({ claudePid: claude.pid });
    const made = make({ cmuxState: stateFile() });
    made.sup.start();
    const { runId } = await made.sup.startRun("guido-1", 42);
    await untilStarted(() => expect(briefs()).toHaveLength(1));

    await end(made.sup, runId);

    await until(() =>
      expect(made.log).toHaveBeenCalledWith(
        expect.stringContaining(`run ${runId}'s CLI exited, ended by ${owner}`),
      ),
    );
  });

  it("ending a run in the seat's workspace stops its Claude and leaves the shell", async () => {
    const claude = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      fakeCmux({ claudePid: claude.pid });
      const { sup } = make({ cmuxState: stateFile() });
      sup.start();
      const { runId } = await sup.startRun("guido-1", 42);
      await untilStarted(() => expect(briefs()).toHaveLength(1));
      const ws = seatWs();
      await sup.endRun("guido-1");
      expect(gone(claude.pid as number)).toBe(true);
      expect((cmuxState().sent ?? []).some((m) => m.ws === ws && m.text === "/exit")).toBe(true);
      expect(cmuxState().workspaces.map((w) => w.id)).toContain(ws);
      expect(store.run(runId)?.endedAt).not.toBeNull();
    } finally {
      claude.kill("SIGKILL");
    }
  });
});

/** An author run with a pushed PR head, and a review of it in `starting` (as supervisor-review's). */
function reviewOfPush() {
  const seed = join(dir, "seed");
  git(seed, "checkout", "-q", "-b", "pr");
  writeFileSync(join(seed, "a.txt"), "a\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "pr change");
  git(seed, "push", "-q", "origin", "pr");
  const sha = git(seed, "rev-parse", "HEAD");
  git(seed, "checkout", "-q", "main");
  const author: Run = {
    id: "guido-1:20261020T000000Z",
    agentId: "guido-1",
    repoId: "mc",
    seq: 1,
    startedAt: 1,
    endedAt: null,
    status: "running",
    sessionId: "s",
    model: "haiku",
    branch: BRANCH,
    ticket: "mc#42",
    ticketTitle: TICKET.title,
    costUsd: null,
    tokens: null,
    transcriptPath: join(dir, "author.jsonl"),
    prs: [],
    summary: null,
  };
  store.upsertRun(author);
  store.setRunPush({ runId: author.id, sha, at: 1 });
  store.setSeatSession({
    seatId: "guido-1",
    runId: author.id,
    cliSessionId: "c",
    state: "running",
    reason: null,
    worktree: join(root, "mc-crew", "guido-1-42"),
    updatedAt: 1,
  });
  const reviewId = store.requestReview({
    authorRunId: author.id,
    repoId: "mc",
    seatId: "guido-1",
    prNumber: 9,
    sha,
    epoch: 0,
    attempt: 1,
    round: 1,
    at: 1,
  }) as number;
  store.setReviewState(reviewId, ["queued"], "starting", { at: 2 });
  return reviewId;
}

describe("a review seat in cmux", () => {
  it("starts in the seat's workspace on its review worktree and makes no keeper", async () => {
    const reviewId = reviewOfPush();
    fakeCmux();
    const { sup } = make({ cmuxState: stateFile(), scratchRetro: true });
    sup.start();
    const { runId } = await sup.startReview("retro", reviewId);
    await untilStarted(() => expect(launches()).toHaveLength(1));
    expect(launches()[0]?.ws).toBe(seatWs("retro"));
    expect(cmuxState().workspaces.find((w) => w.id === seatWs("retro"))?.name).toBe("retro · o/mc");
    expect(realpathSync(launchedIn(launches()[0]?.text as string))).toBe(
      realpathSync(store.seatSession("retro")?.worktree as string),
    );
    const folder = crewKeeperDir(dbPath, runId);
    for (const name of ["keeper.pid", "spec.json", "s"])
      expect(existsSync(join(folder, name)), name).toBe(false);
    expect(existsSync(join(folder, "launch.zsh"))).toBe(true);
  });
});

describe("a message to a cmux seat (#2342)", () => {
  const stored = (text: string) => {
    const m = store.addComms({
      at: Date.now(),
      from: "flight-1",
      to: "guido-1",
      ticket: null,
      text,
      label: "none",
    });
    if (!m) throw new Error("not stored");
    return m.id;
  };
  const deliveredAt = (id: string) => store.commsMessage(id)?.deliveredAt ?? null;
  /** The seat's turn runs, then ends: it is idle at its prompt. */
  const turnEnds = async () => {
    lifecycle("running");
    await until(() => expect(seatState("guido-1")).toBe("running"));
    lifecycle("idle");
    await until(() => expect(seatState("guido-1")).toBe("idle"));
  };

  it("is not marked delivered before the seat's prompt has taken it", async () => {
    const { sup } = await started({ messageTypedWaitMs: 50 });
    await turnEnds();
    // the prompt will not take input (a dialog or a draft): nothing is typed
    patch((s) => {
      s.busy = true;
    });
    const id = stored("Run terminal_run again.");
    const outcome = await sup.message("guido-1", "Run terminal_run again.", {
      interrupt: false,
      questions: "none",
      commsIds: [id],
    });
    expect(outcome).toBe("queued");
    expect(briefs()).toHaveLength(1);
    expect(deliveredAt(id)).toBeNull();
    // the prompt frees: the line is typed, and only then delivered
    patch((s) => {
      s.busy = false;
    });
    await until(() => expect(deliveredAt(id)).not.toBeNull());
    expect(briefs()).toHaveLength(2);
  });

  it("is delivered at once when the prompt takes it", async () => {
    const { sup } = await started();
    await turnEnds();
    const id = stored("Carry on.");
    expect(
      await sup.message("guido-1", "Carry on.", {
        interrupt: false,
        questions: "none",
        commsIds: [id],
      }),
    ).toBe("delivered");
    expect(deliveredAt(id)).not.toBeNull();
  });

  it("left on the seat's prompt through every Enter, FLIGHT hears of it, naming the seat and run (#2425)", async () => {
    const { sup, runId } = await started({ extraSeat: flight });
    await turnEnds();
    // the fake's Enter never clears its screen: the line stays on the prompt
    patch((s) => {
      s.screen = `${"─".repeat(40)}\n❯ Carry on.\n${"─".repeat(40)}\n  ? for shortcuts`;
    });
    const id = stored("Carry on.");
    await sup.message("guido-1", "Carry on.", {
      interrupt: false,
      questions: "none",
      commsIds: [id],
    });
    await until(() =>
      expect(
        store.comms(0).filter((c) => c.to === flight.id && c.text.includes(runId)),
      ).toHaveLength(1),
    );
    const note = store.comms(0).find((c) => c.to === flight.id && c.text.includes(runId));
    expect(note?.text).toContain("guido-1");
    expect(note?.text).toContain("unsent on its prompt line");
    // the brief's Enter and the message's Enter, then three more for the message
    expect(
      cmuxState().keys.filter((k: { key: string }) => k.key === "enter").length,
    ).toBeGreaterThanOrEqual(5);
  });

  it("with a run set aside on the seat, reaches the seat's current run", async () => {
    const { sup, runId: asideRun } = await started();
    await turnEnds();
    expect(await sup.setAside(asideRun)).not.toBeNull();
    await until(() =>
      expect(
        (cmuxState().statuses as Record<string, Record<string, string>>)[seatWs()],
      ).toMatchObject({
        "mc-seat": "Idle · mc#42",
      }),
    );
    const { runId: current } = await sup.startRun("guido-1", 43);
    await until(() => expect(briefs()).toHaveLength(2));
    await turnEnds();
    expect(store.run(asideRun)?.endedAt).toBeNull();
    const id = stored("Your workspace was full.");
    expect(
      await sup.message("guido-1", "Your workspace was full.", {
        interrupt: false,
        questions: "none",
        commsIds: [id],
      }),
    ).toBe("delivered");
    const ws = (runId: string) =>
      (JSON.parse(store.getSetting(cmuxWorkspaceKey(runId)) ?? "{}") as { workspace?: string })
        .workspace;
    const sent = briefs() as { ws?: string; text: string }[];
    expect(sent[2]?.text).toBe("Your workspace was full.");
    expect(store.seatSession("guido-1")?.runId).toBe(current);
    expect(sent[2]?.ws).toBe(ws(current));
    expect(sent[2]?.ws).toBe(seatWs());
    expect(deliveredAt(id)).not.toBeNull();
  });
});

describe("no keeper for any Claude seat", () => {
  const noKeeper = (runId: string) => {
    const folder = crewKeeperDir(dbPath, runId);
    for (const name of ["keeper.pid", "spec.json", "s"])
      expect(existsSync(join(folder, name)), name).toBe(false);
    expect(existsSync(join(folder, "launch.zsh"))).toBe(true);
  };

  it("a writer, a planner and the watch seat each get a workspace", async () => {
    direction();
    fakeCmux();
    const rolesDir = join(dir, "roles");
    mkdirSync(rolesDir);
    writeFileSync(join(rolesDir, "FAO.md"), "# FAO: planner\n");
    for (const role of ["GUIDO", "FLIGHT"])
      copyFileSync(join(HUB_ROLES, `${role}.md`), join(rolesDir, `${role}.md`));
    const { sup } = make({ cmuxState: stateFile(), rolesDir, extraSeat: flight });
    sup.start();
    const writer = await sup.startRun("guido-1", 42);
    const planner = await sup.startRun("fao-1", 43);
    const watch = await sup.startWatch(flight.id);
    await untilStarted(() => expect(launches()).toHaveLength(3));
    expect(launches().map((m) => m.ws)).toEqual([
      seatWs("guido-1"),
      seatWs("fao-1"),
      seatWs(flight.id),
    ]);
    // the group's anchor and one workspace for each of the four seats
    expect(cmuxState().workspaces).toHaveLength(GROUP_WORKSPACES + 1);
    for (const { runId } of [writer, planner, watch]) noKeeper(runId);
    expect(recorded()).toEqual([]);
  });
});

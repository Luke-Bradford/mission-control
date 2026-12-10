import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionEvent } from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CMUX_CLEAR_MARK, foldTranscript } from "../src/run/streamjson.ts";
import {
  CMUX_DOWN_TEXT,
  CMUX_REFUSED_TEXT,
  type Cmux,
  CmuxError,
  createCmux,
} from "../src/runtime/cmux.ts";
import {
  answerCmuxDialog,
  attachCmuxSession,
  CMUX_DIALOG_CHANGED,
  CMUX_DIALOG_GONE,
  CMUX_DIALOG_NO_OPTION,
  CMUX_DIALOG_PERMISSION,
  CMUX_ENDED,
  CMUX_ENV_FILE,
  CMUX_LAUNCHER_FILE,
  CMUX_NOT_ANSWERING,
  CMUX_PID_FILE,
  CMUX_QUIT_EARLY,
  CMUX_RESTORED_WITHOUT_SETTINGS,
  CMUX_START_FAILED,
  CMUX_STOPPED_BY_HUB,
  CMUX_TOOL_REFUSED_TEXT,
  CMUX_TRUST_QUIT,
  claudeShownOnScreen,
  claudeTranscript,
  cmuxDialogId,
  cmuxDialogReason,
  cmuxMessageText,
  dialogOf,
  dialogOpen,
  envFileText,
  type HubStop,
  isPermissionPrompt,
  launcherScript,
  promptState,
  startCmuxSession,
  stopSeatClaude,
  trustMenu,
  withKeeperFallback,
} from "../src/runtime/cmux-session.ts";
import { processInfo } from "../src/runtime/keeper.ts";
import type { CrewSession } from "../src/runtime/session.ts";
import { patchCmuxState } from "./fake-cmux-lock.ts";
import { blockedHere } from "./sandbox-gaps.ts";

// a seat's sandbox denies `ps`: the cases that stop a Claude by its start time are skipped there
const noPs = await blockedHere("ps");
const NO_PS = "this seat's sandbox denies ps; CI runs it";

const FAKE = fileURLToPath(new URL("./fixtures/fake-cmux.mjs", import.meta.url));

let root: string;
let stateFile: string;
/** What fake-cmux.mjs keeps (see its header); a test reads a field only once the fake has made it. */
interface FakeState {
  workspaces: { id: string; ref?: string; name: string; cwd?: string; command?: string }[];
  sessions: {
    session_id: string;
    lifecycle: string;
    pid: number;
    workspace_id: string;
    transcript_path: string;
  }[];
  sent: { ws: string; text: string; paste: boolean }[];
  keys: { ws: string; key: string; force: boolean }[];
  closed: string[];
  screens: Record<string, string>;
  calls: string[][];
  down: boolean;
  [k: string]: unknown;
}
const state = (): FakeState => JSON.parse(readFileSync(stateFile, "utf8"));
const patch = (fn: (s: FakeState) => void) => patchCmuxState(stateFile, fn);
// generous: a loaded CI runner takes far longer to spawn each fake cmux call (the test timeout is 15 s)
const wait = async (cond: () => boolean, ms = 12_000) => {
  for (const t0 = Date.now(); !cond(); ) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const fake = (opts?: Parameters<typeof createCmux>[2]): Cmux =>
  createCmux([process.execPath, FAKE, "--state", stateFile], () => {}, {
    hookSessionsFile: join(root, "claude-hook-sessions.json"),
    ...opts,
  });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mc-cmux-"));
  stateFile = join(root, "state.json");
  writeFileSync(stateFile, JSON.stringify({ transcriptDir: root, autoClaude: true }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("keeps fake cmux sessions separate from HOME hook state", async () => {
  const home = process.env.HOME;
  try {
    process.env.HOME = root;
    mkdirSync(join(root, ".cmuxterm"));
    writeFileSync(
      join(root, ".cmuxterm", "claude-hook-sessions.json"),
      JSON.stringify({
        sessions: {
          outside: {
            sessionId: "outside",
            agentLifecycle: "running",
            pid: 1,
            workspaceId: "outside-workspace",
          },
        },
      }),
    );
    patch((s) => {
      s.sessions = [
        {
          session_id: "fake",
          lifecycle: "idle",
          pid: 2,
          workspace_id: "fake-workspace",
          transcript_path: "/fake.jsonl",
        },
      ];
    });

    await expect(fake().agents()).resolves.toMatchObject([
      { sessionId: "fake", workspaceId: "fake-workspace" },
    ]);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
});

describe("launcherScript", () => {
  it("launcher runs claude by name", () => {
    const text = launcherScript({
      command: "claude",
      args: ["--settings", `{"a":"it's"}`, "--session-id", "abc"],
      env: { PATH: "/x", HOME: "/h", TMPDIR: "/t" },
      nodeDir: "/node/bin",
      envFile: null,
    });
    expect(text).toContain(
      "exec 'claude' '--settings' '{\"a\":\"it'\\''s\"}' '--session-id' 'abc'",
    );
    expect(text).toContain(
      `export PATH="\${CMUX_CLAUDE_WRAPPER_SHIM_ROOT:+$CMUX_CLAUDE_WRAPPER_SHIM_ROOT:}"'/node/bin'":$PATH"`,
    );
    expect(text).toContain("export HOME='/h'");
    expect(text).not.toContain("export PATH='/x'");
  });

  // the launcher is a zsh script and cmux runs on macOS only: CI's Linux runners have no zsh
  it.skipIf(!existsSync("/bin/zsh"))(
    "keeps cmux's claude shim ahead of a node folder that has its own claude",
    () => {
      const shims = join(root, "cmux-cli-shims", "s1");
      const nodeDir = join(root, "node", "bin");
      const tool = (folder: string, says: string) => {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "claude"), `#!/bin/sh\necho ${says}\n`, { mode: 0o755 });
      };
      tool(shims, "shim");
      tool(nodeDir, "node");
      const script = join(root, "launch.zsh");
      writeFileSync(
        script,
        launcherScript({ command: "claude", args: [], env: {}, nodeDir, envFile: null }),
        { mode: 0o700 },
      );
      const out = execFileSync("/bin/zsh", ["-f", script], {
        env: { PATH: `${shims}:/usr/bin:/bin`, CMUX_CLAUDE_WRAPPER_SHIM_ROOT: shims },
        encoding: "utf8",
      });
      expect(out.trim()).toBe("shim");
    },
  );

  it("sources an env file and removes it before the exec", () => {
    const text = launcherScript({
      command: "claude",
      args: [],
      env: {},
      nodeDir: "/n",
      envFile: "/run/env",
    });
    expect(text.indexOf(". '/run/env'")).toBeGreaterThan(-1);
    // a start the hub gave up on has removed the file: the launcher then starts nothing
    expect(text).toContain(". '/run/env' || exit 1");
    expect(text.indexOf("rm -f '/run/env'")).toBeGreaterThan(text.indexOf(". '/run/env'"));
    expect(text.indexOf("exec ")).toBeGreaterThan(text.indexOf("rm -f"));
    expect(envFileText({ TOKEN: "a'b", "bad name": "x" })).toBe("export TOKEN='a'\\''b'\n");
  });
});

describe("createCmux", () => {
  it("refuses a cmux that says access denied", async () => {
    patch((s) => {
      s.denied = true;
    });
    await expect(fake().ensure()).rejects.toThrow(CMUX_REFUSED_TEXT);
  });

  it("starts cmux when there is no socket, and fails when it will not come", async () => {
    patch((s) => {
      s.down = true;
    });
    await fake({
      open: [process.execPath, FAKE, "--state", stateFile, "open"],
      startWaitMs: 3000,
    }).ensure();
    expect(state().down).toBe(false);
    patch((s) => {
      s.down = true;
    });
    await expect(fake({ open: ["/usr/bin/true"], startWaitMs: 600 }).ensure()).rejects.toThrow(
      CMUX_DOWN_TEXT,
    );
    await expect(
      fake({ open: ["/usr/bin/true"], startWaitMs: 100 }).ensure(),
    ).rejects.toBeInstanceOf(CmuxError);
  });

  it("closes with force, and without it when cmux has none", async () => {
    const cmux = fake();
    await cmux.close("w1");
    expect(state().closed).toEqual(["w1"]);
    patch((s) => {
      s.noForce = true;
    });
    await cmux.close("w2");
    expect(state().closed).toEqual(["w1", "w2"]);
  });

  it("knows the workspace it made among same-named ones", async () => {
    patch((s) => {
      s.autoClaude = false;
    });
    const cmux = fake();
    const first = await cmux.newWorkspace({ name: "n", cwd: root, command: "x" });
    const second = await cmux.newWorkspace({ name: "n", cwd: root, command: "x" });
    expect(second).not.toBe(first);
    const ids = state().workspaces.map((w) => w.id);
    expect([first, second]).toEqual(ids);
  });

  it("binds to the workspace new-workspace named, never a stale one of the same name", async () => {
    patch((s) => {
      s.autoClaude = false;
      // the old FLIGHT workspace: still open, its Claude gone, a bare shell left
      s.workspaces = [{ id: STALE, ref: "workspace:1", name: "flight-1 · FLIGHT" }];
    });
    const made = await fake().newWorkspace({ name: "flight-1 · FLIGHT", cwd: root, command: "x" });
    expect(made).not.toBe(STALE);
    expect(state().workspaces.find((w) => w.id === made)?.name).toBe("flight-1 · FLIGHT");
  });

  it("fails rather than guess when new-workspace names no workspace", async () => {
    patch((s) => {
      s.autoClaude = false;
      s.workspaces = [{ id: STALE, ref: "workspace:1", name: "n" }];
      s.hideWorkspaces = true;
    });
    await expect(
      fake({ findWaitMs: 300 }).newWorkspace({ name: "n", cwd: root, command: "x" }),
    ).rejects.toBeInstanceOf(CmuxError);
  });
});

const STALE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

interface Harness {
  session: CrewSession;
  events: SessionEvent[];
  transcript: string;
  workspace: () => string;
  claudeLog: string;
  setLifecycle: (l: string, pid?: number) => void;
  claudeLines: (...lines: unknown[]) => void;
  sessionId: string;
  saved: unknown[];
}

function start(overrides: Partial<Parameters<typeof startCmuxSession>[0]> = {}): Harness {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const launcherDir = join(root, "run");
  // the fake reads the launcher for its session id, so give it the id in the args
  const transcript = join(root, "run.jsonl");
  const saved: unknown[] = [];
  const session = startCmuxSession({
    cmux: fake({ findWaitMs: 2000 }),
    name: "writer-1 · repo#1",
    cwd: root,
    command: "claude",
    args: ["--session-id", sessionId],
    env: { HOME: root },
    dir: launcherDir,
    transcriptPath: transcript,
    cliSessionId: sessionId,
    messageDir: join(root, "messages"),
    nodeDir: "/node/bin",
    save: (v) => saved.push(v),
    pollMs: 20,
    startWaitMs: 3000,
    submitCheckMs: 20,
    ...overrides,
  });
  const events: SessionEvent[] = [];
  session.on((e) => events.push(e));
  return {
    session,
    events,
    transcript,
    workspace: () => state().workspaces[0].id,
    claudeLog: join(root, `${sessionId}.jsonl`),
    setLifecycle: (l, pid) =>
      patch((s) => {
        s.sessions[0].lifecycle = l;
        if (pid !== undefined) s.sessions[0].pid = pid;
      }),
    claudeLines: (...lines) =>
      appendFileSync(
        join(root, `${sessionId}.jsonl`),
        `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
      ),
    sessionId,
    saved,
  };
}

// the fake's Claude process is the vitest worker: alive for the whole test. Never the launcher's pid:
// a start the hub gives up on stops the process the launcher names.
const ALIVE = process.pid;

/** Stand-ins for the Claude a launcher ran: a child per call, killed after each test. */
const children: ChildProcess[] = [];
const launched = () => {
  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  children.push(c);
  return c.pid as number;
};
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
});

/** A pid that has ended: a child that exited at once. */
const deadPid = () =>
  new Promise<number>((resolve) => {
    const c = spawn(process.execPath, ["-e", ""]);
    c.on("exit", () => resolve(c.pid as number));
  });

/** Claude's folder-trust prompt as cmux reads it, with the cursor on the option named. */
const trustScreen = (cursor: "no" | "yes", numbered = false) =>
  [
    "────────────────────────────────────────────────────────────",
    " Accessing workspace:",
    "",
    " /Users/someone/Dev/mc-crew/worktrees/mission-control/writer-1-2194",
    "",
    " Quick safety check: Is this a project you created or one you trust? (Like your own code, a",
    " well-known open source project, or work from your team). If not, take a moment to review",
    " what's in this folder first.",
    "",
    " Claude Code'll be able to read, edit, and execute files here.",
    "",
    " Security guide",
    "",
    // the real menu (Claude 2.1.330, read off cmux on 24 November 2026) has no numbers; older ones did
    `${cursor === "no" ? " ❯" : "  "} ${numbered ? "1. " : ""}No, exit`,
    `${cursor === "yes" ? " ❯" : "  "} ${numbered ? "2. " : ""}Yes, I trust this folder`,
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");

describe("claudeShownOnScreen", () => {
  const rule = "─".repeat(60);
  const frame = [rule, "❯ ", rule, "  ? for shortcuts"];
  it("sees a live Claude's frame at the bottom of the screen", () => {
    expect(claudeShownOnScreen(frame.join("\n"))).toBe(true);
    expect(
      claudeShownOnScreen([...frame.slice(0, 3), "  ⏵⏵ bypass permissions on"].join("\n")),
    ).toBe(true);
    expect(claudeShownOnScreen("✻ Working… (esc to interrupt)")).toBe(true);
    // a footer that wraps over two lines is still Claude's
    expect(
      claudeShownOnScreen(
        [...frame.slice(0, 3), "  ⏵⏵ bypass permissions", "  on (shift+tab to cycle)"].join("\n"),
      ),
    ).toBe(true);
  });

  it("does not take an exited Claude's frame, left above the shell's prompt, for a live one (#2456)", () => {
    expect(claudeShownOnScreen([...frame, "guido-1-2438 $ "].join("\n"))).toBe(false);
    expect(claudeShownOnScreen([...frame, "", "guido-1-2438 $ "].join("\n"))).toBe(false);
    // a frame with no footer, the shell's prompt right under its lower rule
    expect(claudeShownOnScreen([...frame.slice(0, 3), "guido-1-2438 $ "].join("\n"))).toBe(false);
    expect(claudeShownOnScreen([...frame.slice(0, 3), "guido-1-2438 %"].join("\n"))).toBe(false);
  });
});

describe("trustMenu", () => {
  it("knows where the cursor is on the trust prompt's menu", () => {
    expect(trustMenu(trustScreen("no"))).toEqual({ onYes: false, toYes: "down" });
    expect(trustMenu(trustScreen("yes"))).toEqual({ onYes: true, toYes: "down" });
    expect(trustMenu(trustScreen("no", true))).toEqual({ onYes: false, toYes: "down" });
    expect(trustMenu(trustScreen("yes", true))).toEqual({ onYes: true, toYes: "down" });
    // "Yes" above "No": the cursor goes up to it
    expect(
      trustMenu(
        " Do you trust the files in this folder?\n   Yes, I trust this folder\n ❯ No, exit\n",
      ),
    ).toEqual({ onYes: false, toYes: "up" });
    // trust words in a redrawn conversation, with a stray reply after them, are not the menu
    expect(trustMenu(" do you trust me?\n> Yes, of course\n\n❯ \n")).toBeNull();
    expect(
      trustMenu(
        " Do you trust this folder?\n ❯ No, exit\n   Yes, I trust this folder\n\n⏺ later text\n",
      ),
    ).toBeNull();
    expect(trustMenu("$ ls\nfile")).toBeNull();
    // the prompt's words with no live menu under them
    expect(trustMenu(" Quick safety check: Is this a project you trust?\n%")).toBeNull();
  });

  it("the launcher writes its pid, which its exec makes Claude's", () => {
    const text = launcherScript({
      command: "claude",
      args: [],
      env: {},
      nodeDir: "/n",
      envFile: null,
      pidFile: "/run/claude.pid",
    });
    expect(text).toContain("echo $$ > '/run/claude.pid'");
    expect(text.indexOf("exec ")).toBeGreaterThan(text.indexOf("echo $$"));
  });
});

describe("startCmuxSession", () => {
  it("opens a workspace on the cwd with a private launcher and goes ready", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start({ privateEnv: { FLIGHT_TOKEN: "secret" } });
    await h.session.ready;
    const ws = state().workspaces[0];
    expect(ws.name).toBe("writer-1 · repo#1");
    expect(ws.cwd).toBe(root);
    expect(statSync(join(root, "run", "launch.zsh")).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, "run", "env")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(root, "run", "launch.zsh"), "utf8")).toContain(
      "exec 'claude' '--session-id'",
    );
    expect(h.session.pid).toBe(ALIVE);
    expect(h.saved).toMatchObject([
      { workspace: ws.id, pid: null, sessionId: h.sessionId },
      { workspace: ws.id, pid: ALIVE, sessionId: h.sessionId },
    ]);
    await h.session.close();
  });

  it("answers the folder-trust prompt: the cursor moved to Yes, and Enter only there", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.autoClaude = false;
      s.screen = trustScreen("no");
    });
    const h = start();
    // the launcher's pid: Claude, at its prompt
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await wait(() => (state().keys ?? []).length > 0);
    expect(state().keys[0]).toMatchObject({ key: "down", force: false });
    // the cursor still shows on "No, exit": no Enter
    await new Promise((r) => setTimeout(r, 200));
    expect(state().keys.some((k) => k.key === "enter")).toBe(false);
    patch((s) => {
      s.screen = trustScreen("yes");
    });
    await wait(() => state().keys.some((k) => k.key === "enter"));
    const keys = state().keys;
    const enter = keys.findIndex((k) => k.key === "enter");
    expect(keys.slice(0, enter).every((k) => k.key === "down")).toBe(true);
    await h.session.close();
  });

  it("sends no key once Claude has quit at the trust prompt, and fails the start", async () => {
    patch((s) => {
      s.autoClaude = false;
      s.screen = `${trustScreen("no")}\nClaude Code didn't start because this folder isn't trusted.\n%`;
    });
    const h = start();
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${await deadPid()}\n`);
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ reason: CMUX_TRUST_QUIT });
    expect(state().closed).toHaveLength(1);
    expect(state().keys ?? []).toEqual([]);
    expect(h.session.alive).toBe(false);
  });

  it("fails the start when Claude's process is gone before its record", async () => {
    patch((s) => {
      s.autoClaude = false;
    });
    const h = start();
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${await deadPid()}\n`);
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ reason: CMUX_QUIT_EARLY });
    expect(state().keys ?? []).toEqual([]);
  });

  it("ends with a reason when Claude never shows", async () => {
    patch((s) => {
      s.autoClaude = false;
    });
    const h = start({ startWaitMs: 150 });
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(state().closed).toHaveLength(1);
    const exit = h.events.find((e) => e.kind === "exit");
    expect(exit).toMatchObject({ reason: CMUX_START_FAILED });
    expect(h.session.alive).toBe(false);
    expect(() => h.session.send("late")).toThrow("session ended");
  });

  it("sends a one-line message as it is and a long one through a file", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    h.session.send("hello there");
    h.session.send("line one\nline two");
    await wait(() => (state().sent ?? []).length === 2);
    const sent = state().sent;
    expect(sent[0]).toMatchObject({ text: "hello there", paste: true });
    const file = join(root, "messages", "1.md");
    expect(sent[1].text).toBe(cmuxMessageText(file));
    expect(readFileSync(file, "utf8")).toBe("line one\nline two");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await wait(
      () => (state().keys ?? []).filter((k: { key: string }) => k.key === "enter").length === 2,
    );
    await h.session.close();
  });

  describe("a typed message whose Enter is lost (#2425)", () => {
    /** Claude takes a line: it writes it to its transcript, as the real one does. */
    function took(text: string) {
      appendFileSync(
        join(root, "11111111-1111-4111-8111-111111111111.jsonl"),
        `${JSON.stringify({ type: "user", message: { content: text } })}\n`,
      );
    }

    /** Claude's prompt over the fake cmux: `enters` says which Enters it takes, the rest are dropped. */
    function promptCmux(enters: (n: number) => boolean) {
      const cmux = fake({ findWaitMs: 2000 });
      const shown = { prompt: "", enters: 0, submitted: [] as string[] };
      cmux.send = async (_ws, text) => {
        if (shown.prompt !== "") return "busy";
        shown.prompt = text;
        await cmux.sendKey(_ws, "enter");
        return "sent";
      };
      cmux.sendKey = async (_ws, key) => {
        if (key !== "enter") return;
        shown.enters++;
        if (!enters(shown.enters) || shown.prompt === "") return;
        shown.submitted.push(shown.prompt);
        took(shown.prompt);
        shown.prompt = "";
      };
      cmux.readScreen = async () =>
        `⏺ ready\n${"─".repeat(40)}\n❯ ${shown.prompt}\n${"─".repeat(40)}\n  ? for shortcuts\n`;
      return { cmux, shown };
    }

    it("presses Enter again when the first one is dropped, and the line goes", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux((n) => n > 1);
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({ cmux, log: (m) => logs.push(m), unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send("Mission Control sent you a message. Read /tmp/m/1.md and act on it.");
      await wait(() => shown.submitted.length === 1);
      expect(shown.submitted).toEqual([
        "Mission Control sent you a message. Read /tmp/m/1.md and act on it.",
      ]);
      expect(shown.enters).toBe(2);
      await new Promise((r) => setTimeout(r, 150));
      expect(shown.enters).toBe(2);
      expect(unsent).toEqual([]);
      await h.session.close();
    });

    it("keeps watching a line drawn after the first look, under a recap line (#2532)", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux(() => false);
      let reads = 0;
      cmux.readScreen = async () => {
        reads++;
        // the first look finds the prompt empty; the hub's line is drawn after it
        const line = reads === 1 ? "" : shown.prompt;
        return `⏺ ready\n※ recap: the seat was idle\n${"─".repeat(40)}\n❯ ${line}\n${"─".repeat(40)}\n  ? for shortcuts\n`;
      };
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({ cmux, log: (m) => logs.push(m), unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send("Mission Control sent you a message. Read /tmp/m/4.md and act on it.");
      await wait(() => unsent.length === 1);
      // the paste's own Enter and three more: the first look saw nothing, where the base stopped
      expect(shown.enters).toBe(4);
      expect(logs.some((m) => m.includes("still unsent on the prompt line"))).toBe(true);
      await h.session.close();
    });

    it("looks once more when the last look finds the prompt empty, and tells FLIGHT if the line is back (#2532)", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux(() => false);
      let reads = 0;
      cmux.readScreen = async () => {
        reads++;
        // looks 1-3 see the line; the last look (4th) sees an empty prompt; the line is drawn again after
        const line = reads === 4 ? "" : shown.prompt;
        return `⏺ ready\n※ recap: the seat was idle\n${"─".repeat(40)}\n❯ ${line}\n${"─".repeat(40)}\n  ? for shortcuts\n`;
      };
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({ cmux, log: (m) => logs.push(m), unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send("Mission Control sent you a message. Read /tmp/m/4.md and act on it.");
      await wait(() => unsent.length === 1);
      // the Enter limit holds: the paste's own Enter and three more, none for the extra look
      expect(shown.enters).toBe(4);
      expect(reads).toBe(5);
      expect(logs.some((m) => m.includes("still unsent on the prompt line"))).toBe(true);
      await h.session.close();
    });

    it("presses Enter on a line drawn after two empty looks, under a recap line, and tells FLIGHT if it stays (#2532)", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux(() => false);
      let reads = 0;
      cmux.readScreen = async () => {
        reads++;
        // two looks find the prompt empty; Claude draws the hub's line only after, a recap above it
        const line = reads <= 2 ? "" : shown.prompt;
        return `⏺ ready\n※ recap: the seat was idle\n${"─".repeat(40)}\n❯ ${line}\n${"─".repeat(40)}\n  ? for shortcuts\n`;
      };
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({ cmux, log: (m) => logs.push(m), unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send("Mission Control sent you a message. Read /tmp/m/4.md and act on it.");
      await wait(() => unsent.length === 1, 5000);
      // the paste's own Enter and three more
      expect(shown.enters).toBe(4);
      expect(logs.some((m) => m.includes("still unsent on the prompt line"))).toBe(true);
      await h.session.close();
    });

    it("keeps looking a while at an empty prompt without telling FLIGHT, and lets the next message go (#2532)", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux(() => true);
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({ cmux, log: (m) => logs.push(m), unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send("hub line one");
      await wait(() => shown.submitted.length === 1);
      // the watch on the first line looks on apart: the second goes as soon as the prompt is empty
      h.session.send("hub line two");
      await wait(() => shown.submitted.length === 2);
      await wait(() => logs.some((m) => m.includes("prompt no longer shows it")), 5000);
      expect(shown.submitted).toEqual(["hub line one", "hub line two"]);
      expect(shown.enters).toBe(2);
      expect(unsent).toEqual([]);
      await h.session.close();
    });

    it("presses Enter on a run's first message drawn on the prompt only after Claude's start-up screen (#2532)", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux((n) => n > 1);
      let reads = 0;
      const read = cmux.readScreen;
      cmux.readScreen = async (ws, n) => {
        reads++;
        // the first looks find Claude still drawing its start-up warnings: no prompt line yet
        if (reads <= 2) return "✻ Welcome to Claude Code\n\n  Warning: settings changed\n";
        return read(ws, n);
      };
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({ cmux, log: (m) => logs.push(m), unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send("Mission Control sent you a message. Read /tmp/m/1.md and act on it.");
      await wait(() => shown.submitted.length === 1, 5000);
      expect(shown.enters).toBe(2);
      await wait(() => logs.some((m) => m.includes("prompt no longer shows it")), 5000);
      expect(unsent).toEqual([]);
      await h.session.close();
    });

    it("tells FLIGHT when the prompt never shows the line and Claude's transcript has nothing since (#2532)", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux(() => false);
      const send = cmux.send;
      cmux.send = async (ws, t) => {
        const r = await send(ws, t);
        // the screen never shows the line, and Claude never takes it
        shown.prompt = "";
        return r;
      };
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({ cmux, log: (m) => logs.push(m), unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send("hello there, a hub message");
      await wait(() => unsent.length === 1, 5000);
      expect(shown.enters).toBe(1);
      expect(logs.some((m) => m.includes("transcript has nothing since it was typed"))).toBe(true);
      await h.session.close();
    });

    it("logs the seat and run and tells FLIGHT when the line never goes", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux(() => false);
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({
        cmux,
        runId: "run-7",
        log: (m) => logs.push(m),
        unsent: (t) => unsent.push(t),
      });
      await h.session.ready;
      h.session.send("hello there, a hub message");
      await wait(() => unsent.length === 1);
      expect(unsent).toEqual(["hello there, a hub message"]);
      // the paste's own Enter and three more, then no more
      expect(shown.enters).toBe(4);
      expect(logs).toContain(
        "writer-1 · repo#1: run run-7: the hub's message is still unsent on the prompt line after 4 Enters",
      );
      await h.session.close();
    });

    it("tries again later and gets the line sent once Claude takes an Enter (#2605)", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      // the paste's own Enter and the three quick ones are dropped, and so is the first later one
      const { cmux, shown } = promptCmux((n) => n > 5);
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({ cmux, log: (m) => logs.push(m), unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send("hello there, a hub message");
      await wait(() => shown.submitted.length === 1, 5000);
      expect(shown.enters).toBe(6);
      expect(unsent).toEqual(["hello there, a hub message"]);
      await wait(() => logs.some((m) => m.includes("prompt no longer shows it")), 5000);
      expect(shown.enters).toBe(6);
      await h.session.close();
    });

    it("presses no later Enter under a dialog, and sends the line once the dialog has gone (#2605)", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const text = "hello there, a hub message";
      const { cmux, shown } = promptCmux((n) => n > 1);
      const rule = "─".repeat(40);
      const read = cmux.readScreen;
      let notice = true;
      cmux.readScreen = async (ws, lines) =>
        notice
          ? `${rule}\n❯ ${text}\n${rule}\n Allow this?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n`
          : read(ws, lines);
      const unsent: string[] = [];
      const h = start({ cmux, unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send(text);
      await wait(() => unsent.length === 1);
      // long enough for a later look
      await new Promise((r) => setTimeout(r, 600));
      expect(shown.enters).toBe(1);
      notice = false;
      await wait(() => shown.submitted.length === 1, 5000);
      expect(shown.enters).toBe(2);
      await h.session.close();
    });

    it("reports a dialog over the unsent line though cmux says idle, so FLIGHT's one answer gets the line sent (#2605)", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const text = "hello there, a hub message";
      const { cmux, shown } = promptCmux((n) => n > 1);
      const rule = "─".repeat(40);
      const read = cmux.readScreen;
      let notice = true;
      cmux.readScreen = async (ws, lines) =>
        notice
          ? `${rule}\n❯ ${text}\n${rule}\n Our privacy terms changed.\n ❯ 1. Continue\n   2. Read them\n\n Esc to cancel\n`
          : read(ws, lines);
      // while the notice is up it takes the Enter, and only a forced key reaches it
      const sendKey = cmux.sendKey;
      cmux.sendKey = async (ws, key, force) => {
        if (!notice) return sendKey(ws, key);
        if (force && key === "enter") notice = false;
      };
      const h = start({ cmux });
      await h.session.ready;
      h.session.send(text);
      const asked = () => h.events.flatMap((e) => (e.kind === "needs-input" ? [e.dialog] : []));
      await wait(() => asked().length > 0, 5000);
      const dialog = asked()[0];
      if (dialog === undefined) throw new Error("no dialog reported");
      expect(shown.submitted).toEqual([]);
      await answerCmuxDialog(cmux, h.workspace(), { option: 1, dialog: cmuxDialogId(dialog) });
      await wait(() => shown.submitted.length === 1, 5000);
      expect(shown.submitted).toEqual([text]);
      expect(h.events.some((e) => e.kind === "exit")).toBe(false);
      await h.session.close();
    });

    it("never submits an operator's own draft", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux(() => true);
      const unsent: string[] = [];
      const h = start({ cmux, unsent: (t) => unsent.push(t) });
      await h.session.ready;
      // the operator has a draft on the prompt: the hub's line waits, and no Enter is pressed
      shown.prompt = "my own half-typed note";
      h.session.send("hub line one");
      await new Promise((r) => setTimeout(r, 200));
      expect(shown.enters).toBe(0);
      // the operator sends theirs; the hub's goes, then the operator types again at once
      shown.prompt = "";
      await wait(() => shown.submitted.length === 1);
      shown.prompt = "another draft of mine";
      await new Promise((r) => setTimeout(r, 200));
      expect(shown.submitted).toEqual(["hub line one"]);
      expect(shown.enters).toBe(1);
      expect(unsent).toEqual([]);
      await h.session.close();
    });

    it("never submits the hub's line once an operator has edited it past its start", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const text = "Mission Control sent you a message. Read /tmp/m/1.md and act on it.";
      const { cmux, shown } = promptCmux(() => false);
      const unsent: string[] = [];
      const send = cmux.send;
      cmux.send = async (ws, t) => {
        const r = await send(ws, t);
        // the first Enter is lost, and the operator types onto the end of the hub's line
        shown.prompt = `${t} plus my own words`;
        return r;
      };
      const h = start({ cmux, unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send(text);
      await new Promise((r) => setTimeout(r, 300));
      expect(shown.enters).toBe(1);
      expect(shown.submitted).toEqual([]);
      expect(unsent).toEqual([]);
      await h.session.close();
    });

    it("never submits the hub's line once an operator has changed only its whitespace", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const text = "Mission Control sent you a message. Read /tmp/m/1.md and act on it.";
      const { cmux, shown } = promptCmux(() => true);
      const unsent: string[] = [];
      const send = cmux.send;
      cmux.send = async (ws, t) => {
        // the paste's Enter is lost, and the operator adds a space inside the hub's line
        const r = await send(ws, t);
        shown.prompt = t.replace("message. Read", "message.  Read");
        return r;
      };
      const sendKey = cmux.sendKey;
      let first = true;
      cmux.sendKey = async (ws, key) => {
        if (first) {
          first = false;
          shown.enters++;
          return;
        }
        return sendKey(ws, key);
      };
      const h = start({ cmux, unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send(text);
      await new Promise((r) => setTimeout(r, 300));
      expect(shown.enters).toBe(1);
      expect(shown.submitted).toEqual([]);
      expect(unsent).toEqual([]);
      await h.session.close();
    });

    it("presses no Enter on a permission dialog that opens once the line is taken", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const text = "Mission Control sent you a message. Read /tmp/m/1.md and act on it.";
      const { cmux, shown } = promptCmux(() => true);
      const rule = "─".repeat(40);
      // Claude echoes the line in its history and asks to read the message file
      const dialog = `❯ ${text}\n\n⏺ Read(/tmp/m/1.md)\n${rule}\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, allow reading from m/\n   3. No, and tell Claude what to do differently (esc)\n\n Esc to cancel\n`;
      const read = cmux.readScreen;
      cmux.readScreen = async (ws, lines) =>
        shown.submitted.length > 0 ? dialog : read(ws, lines);
      const unsent: string[] = [];
      const h = start({ cmux, unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send(text);
      await wait(() => shown.submitted.length === 1);
      await new Promise((r) => setTimeout(r, 300));
      expect(shown.enters).toBe(1);
      expect(unsent).toEqual([]);
      await h.session.close();
    });

    it("presses no Enter while a dialog is open, even with the hub's line still showing as the input box", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const text = "hello there, a hub message";
      const { cmux, shown } = promptCmux(() => false);
      const rule = "─".repeat(40);
      const read = cmux.readScreen;
      cmux.readScreen = async (ws, lines) =>
        shown.enters > 0
          ? `${rule}\n❯ ${text}\n${rule}\n Allow this?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n`
          : read(ws, lines);
      const unsent: string[] = [];
      const h = start({ cmux, unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send(text);
      await wait(() => unsent.length === 1);
      await new Promise((r) => setTimeout(r, 100));
      expect(shown.enters).toBe(1);
      expect(unsent).toEqual([text]);
      await h.session.close();
    });

    it("presses Enter again when a dialog shows on one look, then closes with the line still on the prompt", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const text = "Mission Control sent you a message. Read /tmp/m/1.md and act on it.";
      const { cmux, shown } = promptCmux((n) => n > 1);
      const rule = "─".repeat(40);
      const read = cmux.readScreen;
      let reads = 0;
      cmux.readScreen = async (ws, lines) =>
        ++reads === 1
          ? `${rule}\n❯ ${text}\n${rule}\n Trust this folder?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n`
          : read(ws, lines);
      const logs: string[] = [];
      const unsent: string[] = [];
      const h = start({ cmux, log: (m) => logs.push(m), unsent: (t) => unsent.push(t) });
      await h.session.ready;
      h.session.send(text);
      await wait(() => shown.submitted.length === 1);
      expect(shown.enters).toBe(2);
      expect(logs).toContain(
        "writer-1 · repo#1: run unknown: a dialog is open; looking again before any Enter",
      );
      expect(unsent).toEqual([]);
      await h.session.close();
    });

    it("logs every early end of the watch with the seat, run and reason", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const text = "hello there, a hub message";
      const rule = "─".repeat(40);
      const dialog = `${rule}\n❯ ${text}\n${rule}\n Allow this?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n`;
      const prefix = "writer-1 · repo#1: run run-9: the watch on the hub's message ended: ";

      // a dialog that stays open
      const a = promptCmux(() => false);
      a.cmux.readScreen = async () => dialog;
      const aLogs: string[] = [];
      const ha = start({ cmux: a.cmux, runId: "run-9", log: (m) => aLogs.push(m) });
      await ha.session.ready;
      ha.session.send(text);
      await wait(() => aLogs.includes(`${prefix}a dialog is still open`));
      await ha.session.close();

      // a prompt that no longer shows the line
      const b = promptCmux(() => false);
      const bSend = b.cmux.send;
      b.cmux.send = async (ws, t) => {
        const r = await bSend(ws, t);
        // Claude takes the line without the fake's Enter
        b.shown.prompt = "";
        took(t);
        return r;
      };
      const bLogs: string[] = [];
      const hb = start({ cmux: b.cmux, runId: "run-9", log: (m) => bLogs.push(m) });
      await hb.session.ready;
      hb.session.send(text);
      await wait(() => bLogs.includes(`${prefix}the prompt no longer shows it`));
      await hb.session.close();

      // a session that ends during the watch
      const c = promptCmux(() => false);
      const cLogs: string[] = [];
      const hc = start({ cmux: c.cmux, runId: "run-9", log: (m) => cLogs.push(m) });
      await hc.session.ready;
      hc.session.send(text);
      await wait(() => c.shown.enters === 1);
      await hc.session.close();
      await wait(() => cLogs.includes(`${prefix}the session is closing or ended`));
    });

    it("keeps looking when a screen read fails, and tells FLIGHT when it never sees the line go", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux((n) => n > 1);
      const read = cmux.readScreen;
      let reads = 0;
      cmux.readScreen = async (ws, lines) => {
        reads++;
        if (reads === 1) throw new Error("cmux read-screen failed");
        return read(ws, lines);
      };
      const h = start({ cmux });
      await h.session.ready;
      h.session.send("hello there, a hub message");
      // the first read failed: the next one still finds the line and presses Enter again
      await wait(() => shown.submitted.length === 1);
      expect(shown.enters).toBe(2);
      await h.session.close();

      const never = promptCmux(() => false);
      never.cmux.readScreen = async () => {
        throw new Error("cmux read-screen failed");
      };
      const logs: string[] = [];
      const unsent: string[] = [];
      const h2 = start({
        cmux: never.cmux,
        runId: "run-8",
        log: (m) => logs.push(m),
        unsent: (t) => unsent.push(t),
      });
      await h2.session.ready;
      h2.session.send("another hub message");
      await wait(() => unsent.length === 1);
      // no Enter it could not see the need for
      expect(never.shown.enters).toBe(1);
      expect(logs).toContain(
        "writer-1 · repo#1: run run-8: the hub could not see the prompt take its message",
      );
      await h2.session.close();
    });

    it("types a long one-line message as a short line pointing at its file, which a lost Enter does not strand", async () => {
      patch((s) => {
        s.claudePid = ALIVE;
      });
      const { cmux, shown } = promptCmux((n) => n > 1);
      // Claude shows a long paste collapsed; the hub's short pointer line is shown whole
      const read = cmux.readScreen;
      cmux.readScreen = async (ws, lines) =>
        shown.prompt.length > 200
          ? `❯ [Pasted text #1 +0 lines]\n${"─".repeat(40)}`
          : read(ws, lines);
      const unsent: string[] = [];
      const h = start({ cmux, unsent: (t) => unsent.push(t) });
      await h.session.ready;
      const long = `Review findings: ${"x".repeat(600)}`;
      h.session.send(long);
      await wait(() => shown.submitted.length === 1);
      const file = join(root, "messages", "1.md");
      expect(shown.submitted).toEqual([cmuxMessageText(file)]);
      expect(readFileSync(file, "utf8")).toBe(long);
      expect(unsent).toEqual([]);
      await h.session.close();
    });
  });

  it("knows the hub's own message on Claude's prompt only when it is there whole", () => {
    const rule = "─".repeat(40);
    const text =
      "Mission Control sent you a message. Read /tmp/mdx/abc/mc-messages/1.md and act on it.";
    expect(promptState(`${rule}\n❯ ${text}\n${rule}\n  ? for shortcuts`, text)).toBe("ours");
    // wrapped over two rows, and in the older boxed prompt
    expect(promptState(`❯ ${text.slice(0, 50)}\n  ${text.slice(50)}\n${rule}`, text)).toBe("ours");
    expect(
      promptState(
        `╭${rule}╮\n│ ❯ ${text.slice(0, 60)} │\n│   ${text.slice(60)} │\n╰${rule}╯`,
        text,
      ),
    ).toBe("ours");
    // empty, an operator's draft, the message's start alone, a menu option
    expect(promptState(`${rule}\n❯ \n${rule}`, text)).toBe("other");
    expect(promptState("❯ please look at the logs", text)).toBe("other");
    expect(promptState(`❯ ${text.slice(0, 50)}\n${rule}`, text)).toBe("other");
    expect(promptState("❯ Yes, I trust this folder", "Yes, I trust this folder")).toBe("other");
    // the hub's line with an operator's words added after its start, on the next row
    expect(
      promptState(`❯ ${text.slice(0, 50)}\n  ${text.slice(50)} and also my note\n${rule}`, text),
    ).toBe("other");
    // wrapped at a space, the space at the row's end or the next row's start
    const at = text.indexOf(" Read");
    expect(promptState(`❯ ${text.slice(0, at)} \n  ${text.slice(at + 1)}\n${rule}`, text)).toBe(
      "ours",
    );
    expect(promptState(`❯ ${text.slice(0, at)}\n   ${text.slice(at + 1)}\n${rule}`, text)).toBe(
      "ours",
    );
    // an operator's whitespace edit: a space added, a space removed, a leading space, wider indent
    expect(promptState(`❯ ${text.replace(". Read", ".  Read")}\n${rule}`, text)).toBe("other");
    expect(promptState(`❯ ${text.replace("act on", "acton")}\n${rule}`, text)).toBe("other");
    expect(promptState(`❯  ${text}\n${rule}`, text)).toBe("other");
    expect(promptState(`❯ ${text.slice(0, 50)}\n    ${text.slice(50)}\n${rule}`, text)).toBe(
      "other",
    );
    // the hub's line echoed in history above a permission dialog is not the input box
    expect(
      promptState(
        `❯ ${text}\n\n⏺ Read(/tmp/mdx/abc/mc-messages/1.md)\n${rule}\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, allow reading from mc-messages/\n   3. No, and tell Claude what to do differently (esc)\n`,
        text,
      ),
    ).toBe("other");
    // nor is a line with nothing below it that closes the input box
    expect(promptState(`❯ ${text}`, text)).toBe("other");
    expect(promptState(`❯ ${text}\n\n⏺ Working…`, text)).toBe("other");
    // a collapsed paste: the hub cannot read what it holds
    expect(promptState(`❯ [Pasted text #1 +0 lines]\n${rule}`, text)).toBe("unknown");
  });

  it("waits for an in-flight paste before closing", async () => {
    const cmux = fake({ findWaitMs: 2000 });
    let release: () => void = () => {};
    const sent = new Promise<void>((resolve) => {
      release = resolve;
    });
    cmux.send = async () => {
      await sent;
      return "sent";
    };
    const h = start({ cmux });
    await h.session.ready;
    h.session.send("hello there");
    await new Promise((resolve) => setTimeout(resolve, 20));
    let closed = false;
    const closing = h.session.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    release();
    await closing;
  });

  it("waits for an in-flight paste before detaching", async () => {
    const cmux = fake({ findWaitMs: 2000 });
    let release: () => void = () => {};
    const sent = new Promise<void>((resolve) => {
      release = resolve;
    });
    cmux.send = async () => {
      await sent;
      return "sent";
    };
    const h = start({ cmux });
    await h.session.ready;
    h.session.send("hello there");
    await new Promise((resolve) => setTimeout(resolve, 20));
    let detached = false;
    const detaching = Promise.resolve(h.session.detach()).then(() => {
      detached = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(detached).toBe(false);
    release();
    await detaching;
  });

  it("with a stale same-named workspace open, messages reach the new start's Claude", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.workspaces = [{ id: STALE, ref: "workspace:1", name: "writer-1 · repo#1" }];
    });
    const h = start();
    await h.session.ready;
    h.session.send("hello there");
    await wait(() => (state().sent ?? []).length === 1);
    const made = state().workspaces.find((w) => w.id !== STALE)?.id;
    expect(state().sent[0]?.ws).toBe(made);
    expect(h.saved[0]).toEqual({ workspace: made, pid: null, sessionId: h.sessionId });
    expect((state().keys ?? []).every((k) => k.ws !== STALE)).toBe(true);
    await h.session.close();
  });

  it("holds a message while a dialog is open, and never forces it", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.busy = true;
    });
    const h = start();
    await h.session.ready;
    h.session.send("wait for me");
    await new Promise((r) => setTimeout(r, 300));
    expect(state().sent ?? []).toEqual([]);
    expect(JSON.stringify(state().calls)).not.toContain('--force","--');
    patch((s) => {
      s.busy = false;
    });
    await wait(() => (state().sent ?? []).length === 1);
    await h.session.close();
  });

  it("says a message is taken only once it is typed, and never if the session ends first (#2342)", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.busy = true;
    });
    const h = start();
    await h.session.ready;
    let taken: boolean | null = null;
    void h.session.send("wait for me")?.then((ok) => {
      taken = ok;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(taken).toBeNull();
    patch((s) => {
      s.busy = false;
    });
    await wait(() => taken === true);
    patch((s) => {
      s.busy = true;
    });
    let dropped: boolean | null = null;
    void h.session.send("never typed")?.then((ok) => {
      dropped = ok;
    });
    await h.session.close();
    await wait(() => dropped === false);
    expect((state().sent ?? []).map((m: { text: string }) => m.text)).toEqual(["wait for me"]);
  });

  it("follows cmux's state: turn start, needs input, result; and copies the transcript", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("running");
    h.claudeLines(
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "abcd" }] },
      },
    );
    await wait(() => h.events.some((e) => e.kind === "tool-result"));
    await wait(() => h.events.some((e) => e.kind === "turn-start"));
    expect(h.events.find((e) => e.kind === "tool-result")).toMatchObject({
      toolUseId: "t1",
      bytes: 4,
    });
    h.setLifecycle("needsInput");
    await wait(() => h.events.some((e) => e.kind === "needs-input"));
    h.setLifecycle("idle");
    await wait(() => h.events.some((e) => e.kind === "result"));
    expect(h.events.find((e) => e.kind === "result")).toMatchObject({ isError: false });
    const lines = readFileSync(h.transcript, "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[2] as string)).toMatchObject({ type: "result", mc_cmux: true });
    expect(h.session.lines).toBe(3);
    expect(statSync(h.transcript).mode & 0o777).toBe(0o600);
    await h.session.close();
  });

  it("an operator's /clear keeps the run: a new session id is an init, not an exit", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    const fresh = "22222222-2222-4222-8222-222222222222";
    patch((s) => {
      s.sessions[0].session_id = fresh;
      s.sessions[0].transcript_path = join(root, "fresh.jsonl");
    });
    writeFileSync(
      join(root, "fresh.jsonl"),
      `${JSON.stringify({ type: "user", message: { content: "x" } })}\n`,
    );
    await wait(() => h.events.some((e) => e.kind === "init"));
    expect(h.events.find((e) => e.kind === "init")).toMatchObject({ sessionId: fresh });
    await wait(() => h.session.lines === 2);
    expect(h.session.alive).toBe(true);
    expect(h.events.some((e) => e.kind === "exit")).toBe(false);
    await h.session.close();
  });

  it("an operator's /clear forgets the cleared session's context use until the new one replies", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    h.claudeLines({
      type: "assistant",
      message: { content: [{ type: "text", text: "full" }], usage: { input_tokens: 90_000 } },
    });
    await wait(() => h.session.lines === 1);
    await expect(h.session.control("get_context_usage")).resolves.toMatchObject({
      totalTokens: 90_000,
    });
    const fresh = "22222222-2222-4222-8222-222222222222";
    writeFileSync(
      join(root, "fresh.jsonl"),
      `${JSON.stringify({ type: "user", message: { content: "x" } })}\n`,
    );
    patch((s) => {
      s.sessions[0].session_id = fresh;
      s.sessions[0].transcript_path = join(root, "fresh.jsonl");
    });
    await wait(() => h.events.some((e) => e.kind === "init"));
    await expect(h.session.control("get_context_usage")).rejects.toMatchObject({ kind: "refused" });
    await wait(() => readFileSync(h.transcript, "utf8").includes('"content":"x"'));
    const run = readFileSync(h.transcript, "utf8").trim().split("\n");
    expect(foldTranscript(null, run, 1).digest.contextTokens).toBeNull();
    expect(foldTranscript(null, run, 1).sessionId).toBe(fresh);
    await h.session.close();
  });

  it("a restored agent with a new pid is closed and asked to be retaken", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("idle", launched());
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ retake: true });
    expect(state().closed).toHaveLength(1);
    expect(h.saved.at(-1)).toBeNull();
  });

  it("does not take a stopped Claude left in a seat workspace for a restored session", async () => {
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const stalePid = await deadPid();
    patch((s) => {
      s.workspaces = [{ id: seat, ref: "workspace:1", name: "writer-1 · o/repo", cwd: root }];
      s.claudePid = ALIVE;
    });
    const h = start({ seatWorkspace: seat });
    await h.session.ready;
    const polls = () =>
      (readFileSync(`${stateFile}.log`, "utf8").match(/"sessions"/g) ?? []).length;
    const before = polls();
    patch((s) => {
      s.sessions = [
        {
          session_id: "stale-session",
          lifecycle: "idle",
          pid: stalePid,
          workspace_id: seat,
          transcript_path: join(root, "stale.jsonl"),
        },
      ];
    });
    await wait(() => polls() > before);
    await new Promise((r) => setTimeout(r, 500));
    expect(h.events).toEqual([]);
    expect(h.events.find((e) => e.kind === "exit")).not.toMatchObject({
      reason: CMUX_RESTORED_WITHOUT_SETTINGS,
    });
    expect(h.session.alive).toBe(true);
    await h.session.close();
  });

  it("keeps a fresh Claude when cmux still holds its session's record from an exited process", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    const polls = () =>
      (readFileSync(`${stateFile}.log`, "utf8").match(/"sessions"/g) ?? []).length;
    h.setLifecycle("idle", await deadPid());
    const before = polls();
    await wait(() => polls() > before + 2 || h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toBeUndefined();
    expect(state().closed ?? []).toHaveLength(0);
    expect(h.session.alive).toBe(true);
    await h.session.close();
  });

  it("keeps the workspace saved when Claude has exited and cmux will not close it", async () => {
    const claude = launched();
    patch((s) => {
      s.claudePid = claude;
    });
    const h = start();
    await h.session.ready;
    patch((s) => {
      s.noClose = true;
    });
    process.kill(claude, "SIGKILL");
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ reason: CMUX_ENDED });
    // still saved: the run's end or restart closes it, so no bare shell is left behind
    expect(h.saved.at(-1)).toMatchObject({
      workspace: h.workspace(),
      pid: claude,
      sessionId: h.sessionId,
    });
    expect(state().workspaces.map((w) => w.id)).toEqual([h.workspace()]);
  });

  it("keeps the run when cmux drops the record while Claude runs in its open workspace", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    patch((s) => {
      s.sessions = [];
    });
    // a few polls with no record: Claude's pid and the workspace stand for it
    await new Promise((r) => setTimeout(r, 300));
    expect(h.events.some((e) => e.kind === "exit")).toBe(false);
    expect(h.session.alive).toBe(true);
    patch((s) => {
      s.workspaces = [];
    });
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
      reason: CMUX_ENDED,
      code: null,
    });
    // nothing of the workspace is left saved or open
    expect(h.saved.at(-1)).toBeNull();
    expect(state().closed).toHaveLength(1);
  });

  it("an operator closing the workspace leaves no saved workspace either", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    patch((s) => {
      s.workspaces = [];
      s.sessions = [];
    });
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.saved.at(-1)).toBeNull();
  });

  it("refuses a tool permission prompt itself, so the seat never waits on a person for one", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen =
        "Bash command\n  rm -rf x\nDo you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude what to do differently (esc)";
    });
    const h = start();
    await h.session.ready;
    // the screen is read while cmux says running: the prompt is refused before cmux says needsInput
    h.setLifecycle("running");
    await wait(() => (state().keys ?? []).some((k) => k.key === "escape"));
    h.setLifecycle("needsInput");
    expect(state().keys.find((k) => k.key === "escape")).toMatchObject({ force: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(h.events.some((e) => e.kind === "needs-input")).toBe(false);
    await h.session.close();
  });

  it("after refusing a permission prompt, tells the seat to carry on without the tool", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen =
        "Bash command\n  rm -rf x\nDo you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude what to do differently (esc)";
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("needsInput");
    await wait(() => (state().keys ?? []).some((k) => k.key === "escape"));
    // Claude stops and waits: the dialog is gone and the seat is idle
    patch((s) => {
      s.screen = "> ";
      s.sessions[0].lifecycle = "idle";
    });
    await wait(() => (state().sent ?? []).some((m) => m.text === CMUX_TOOL_REFUSED_TEXT));
    await new Promise((r) => setTimeout(r, 200));
    expect(state().sent.filter((m) => m.text === CMUX_TOOL_REFUSED_TEXT)).toHaveLength(1);
    await h.session.close();
  });

  it("refuses a permission dialog whose question and refusal wrap over lines", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen =
        " Edit file\n\n Do you want to make this edit to\n /very/long/path/to/some/deeply/nested/file\n .ts?\n ❯ 1. Yes\n   2. Yes, allow all edits during this session\n   3. No, and tell Claude what to do\n   differently (esc)";
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("needsInput");
    await wait(() => (state().keys ?? []).some((k) => k.key === "escape"));
    expect(state().keys.find((k) => k.key === "escape")).toMatchObject({ force: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(h.events.some((e) => e.kind === "needs-input")).toBe(false);
    await h.session.close();
  });

  it("looks again on every waiting poll: a dialog that becomes a permission prompt is refused", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen = "Thinking…";
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("needsInput");
    await wait(() => h.events.some((e) => e.kind === "needs-input"));
    patch((s) => {
      s.screen =
        " Bash command\n   ls\n Do you want to proceed?\n ❯ 1. Yes\n   3. No, and tell Claude what to do differently (esc)";
    });
    await wait(() => (state().keys ?? []).some((k) => k.key === "escape"));
    await h.session.close();
  });

  // #2304: cmux's record went on saying `running` while Claude's dialog was open, and the hub never looked
  it("reads the screen while cmux says running: a question is needs-input, with its text and options", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen = "Thinking…";
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("running");
    await wait(() => h.events.some((e) => e.kind === "turn-start"));
    patch((s) => {
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Which database should I use?",
        " ❯ 1. Postgres",
        "   2. SQLite",
        " Enter to select · Esc to cancel",
      ].join("\n");
    });
    await wait(() => h.events.some((e) => e.kind === "needs-input"));
    expect(h.events.find((e) => e.kind === "needs-input")).toMatchObject({
      dialog: { question: "Which database should I use?", options: ["1. Postgres", "2. SQLite"] },
    });
    await h.session.close();
  });

  // #2413: an interrupt runs no Stop hook, so cmux's record said `running` for hours over an idle
  // prompt and the hub counted the seat mid-turn, refusing every Update
  it("ends the turn when cmux still says running but Claude sits idle at its prompt", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen = BUSY_SCREEN;
    });
    const h = start({ staleRunningMs: 200 });
    await h.session.ready;
    h.setLifecycle("running");
    await wait(() => h.events.some((e) => e.kind === "turn-start"));
    // the spinner holds the turn open however long the transcript is quiet
    await new Promise((r) => setTimeout(r, 400));
    expect(h.events.some((e) => e.kind === "result")).toBe(false);
    // Escape: Claude is back at its prompt, and cmux's record is left as it was
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    await wait(() => h.events.some((e) => e.kind === "result"));
    // a later turn is seen from the screen while the record goes on saying running
    patch((s) => {
      s.screen = BUSY_SCREEN;
    });
    await wait(() => h.events.filter((e) => e.kind === "turn-start").length === 2);
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    await wait(() => h.events.filter((e) => e.kind === "result").length === 2);
    await h.session.close();
  });

  it("reports a dialog closing or changing while cmux stays needs-input", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Which database should I use?",
        " ❯ 1. Postgres",
        "   2. SQLite",
        " Enter to select · Esc to cancel",
      ].join("\n");
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("needsInput");
    await wait(() => h.events.filter((e) => e.kind === "needs-input").length === 1);
    patch((s) => {
      s.screen = "Thinking…";
    });
    await wait(() => h.events.filter((e) => e.kind === "needs-input").length === 2);
    expect(h.events.filter((e) => e.kind === "needs-input").at(-1)).not.toHaveProperty("dialog");
    patch((s) => {
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Which cache should I use?",
        " ❯ 1. Redis",
        "   2. Memcached",
        " Enter to select · Esc to cancel",
      ].join("\n");
    });
    await wait(() => h.events.filter((e) => e.kind === "needs-input").length === 3);
    expect(h.events.filter((e) => e.kind === "needs-input").at(-1)).toMatchObject({
      dialog: { question: "Which cache should I use?", options: ["1. Redis", "2. Memcached"] },
    });
    await h.session.close();
  });

  it("refuses the eBull create-file dialog even while cmux's record says running", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen = "Thinking…";
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("running");
    await wait(() => h.events.some((e) => e.kind === "turn-start"));
    patch((s) => {
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Do you want to create 518_filing_processing_receipts.sql?",
        " ❯ 1. Yes",
        "   2. Yes, and switch to accept edits",
        "   3. No",
        "",
        " Esc to cancel",
      ].join("\n");
    });
    await wait(() => (state().keys ?? []).some((k) => k.key === "escape"));
    await h.session.close();
  });

  it("leaves a plain question that starts 'Do you want to proceed' to the operator", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen = "Do you want to proceed with the migration now?\n❯ 1. Yes, migrate\n  2. No, wait";
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("needsInput");
    await wait(() => h.events.some((e) => e.kind === "needs-input"));
    expect((state().keys ?? []).some((k) => k.key === "escape")).toBe(false);
    await h.session.close();
  });

  it("reads an open dialog's question and options, a wrapped option joined, for FLIGHT's call", () => {
    const screen = [
      " earlier conversation",
      "────────────────────────────────────────────────────────────",
      " Which migration should run first?",
      " ❯ 1. 518_filing_processing_receipts",
      "   2. 519_backfill, which is long and",
      "      wraps",
      "",
      " Enter to select · Esc to cancel",
    ].join("\n");
    const d = dialogOf(screen);
    expect(d).toEqual({
      question: "Which migration should run first?",
      options: ["1. 518_filing_processing_receipts", "2. 519_backfill, which is long and wraps"],
    });
    expect(dialogOf(" Thinking…")).toBeNull();
    const reason = cmuxDialogReason(d as NonNullable<typeof d>);
    expect(reason).toContain('"Which migration should run first?"');
    expect(reason).toContain("1. 518_filing_processing_receipts / 2. 519_backfill");
    expect(
      cmuxDialogReason({ question: "x".repeat(5000), options: [] }).length,
    ).toBeLessThanOrEqual(1500);
    // a long question never pushes the options out of FLIGHT's call
    const long = cmuxDialogReason({
      question: "q".repeat(1600),
      options: ["1. Keep data", "2. Delete data", `3. ${"y".repeat(800)}`],
    });
    expect(long.length).toBeLessThanOrEqual(1500);
    expect(long).toContain("1. Keep data");
    expect(long).toContain("2. Delete data");
    expect(long).toContain("3. yyy");
    // twenty long options: every number, the twentieth too, and a label prefix for each
    const many = cmuxDialogReason({
      question: "q".repeat(1600),
      options: Array.from({ length: 20 }, (_, n) => `${n + 1}. ${"Label".repeat(30)}`),
    });
    expect(many.length).toBeLessThanOrEqual(1500);
    for (let n = 1; n <= 20; n++) expect(many).toContain(`${n}. LabelLabel`);
    expect(many).toContain("qqqqqqqqqq");
  });

  describe("answerCmuxDialog (FLIGHT's answer_dialog)", () => {
    const RULE_LINE = "────────────────────────────────────────────────────────────";
    /** A screen whose cursor the arrow keys move, as Claude's menu does; Enter closes it. */
    const menu = (options: string[], at = 0, question = "Which database should I use?") => {
      const m = {
        at,
        keys: [] as { key: string; force: boolean }[],
        closed: false,
        options,
        question,
      };
      const screen = () =>
        m.closed
          ? " ❯ "
          : [
              RULE_LINE,
              ` ${m.question}`,
              ...m.options.map((o, n) => `${n === m.at ? " ❯ " : "   "}${o}`),
              " Enter to select · Esc to cancel",
            ].join("\n");
      const cmux = {
        readScreen: async () => screen(),
        sendKey: async (_ws: string, key: string, force = false) => {
          m.keys.push({ key, force });
          if (key === "down") m.at = Math.min(m.at + 1, m.options.length - 1);
          if (key === "up") m.at = Math.max(m.at - 1, 0);
          if (key === "enter") m.closed = true;
        },
      };
      return { m, cmux };
    };
    const OPTS = ["1. Postgres", "2. SQLite", "3. Neither"];
    const Q = "Which database should I use?";
    /** The id FLIGHT's call gives for a dialog asking `question` with `options`. */
    const idOf = (options: string[], question = Q) => cmuxDialogId({ question, options });

    it("moves the cursor to the option a key at a time, then Enter, forced past the open dialog", async () => {
      const { m, cmux } = menu(OPTS);
      await answerCmuxDialog(cmux, "ws", { option: 3, dialog: idOf(OPTS) }, { pollMs: 0 });
      expect(m.keys).toEqual([
        { key: "down", force: true },
        { key: "down", force: true },
        { key: "enter", force: true },
      ]);
      const up = menu(OPTS, 2);
      await expect(
        answerCmuxDialog(up.cmux, "ws", { option: 1, dialog: idOf(OPTS) }, { pollMs: 0 }),
      ).resolves.toBe("1. Postgres");
      expect(up.m.keys.map((k) => k.key)).toEqual(["up", "up", "enter"]);
    });

    it("answers a dialog whose option FLIGHT's call cut short", async () => {
      const opts = ["1. Keep data", `2. Delete data and every backup ${"z".repeat(300)}`];
      expect(cmuxDialogReason({ question: Q, options: opts })).toContain(idOf(opts));
      const { m, cmux } = menu(opts);
      await answerCmuxDialog(cmux, "ws", { option: 2, dialog: idOf(opts) }, { pollMs: 0 });
      expect(m.keys.map((k) => k.key)).toEqual(["down", "enter"]);
    });

    it("refuses with no key sent: no dialog, no such option, a changed dialog, a permission prompt", async () => {
      const gone = menu(OPTS);
      gone.m.closed = true;
      await expect(
        answerCmuxDialog(gone.cmux, "ws", { option: 1, dialog: idOf(OPTS) }, { pollMs: 0 }),
      ).rejects.toThrow(CMUX_DIALOG_GONE);
      const none = menu(OPTS);
      await expect(
        answerCmuxDialog(none.cmux, "ws", { option: 4, dialog: idOf(OPTS) }, { pollMs: 0 }),
      ).rejects.toThrow(CMUX_DIALOG_NO_OPTION);
      const changed = menu(OPTS);
      await expect(
        answerCmuxDialog(
          changed.cmux,
          "ws",
          { option: 2, dialog: idOf(["1. Keep data", "2. Delete data", "3. Neither"]) },
          { pollMs: 0 },
        ),
      ).rejects.toThrow(CMUX_DIALOG_CHANGED);
      // the same labels under another question are another dialog
      const asked = menu(OPTS);
      await expect(
        answerCmuxDialog(
          asked.cmux,
          "ws",
          { option: 1, dialog: idOf(OPTS, "Which cache should I use?") },
          { pollMs: 0 },
        ),
      ).rejects.toThrow(CMUX_DIALOG_CHANGED);
      const toolOpts = ["1. Yes", "2. Yes, and switch to accept edits", "3. No"];
      const tool = menu(toolOpts, 0, "Do you want to create a.sql?");
      await expect(
        answerCmuxDialog(
          tool.cmux,
          "ws",
          { option: 1, dialog: idOf(toolOpts, "Do you want to create a.sql?") },
          { pollMs: 0 },
        ),
      ).rejects.toThrow(CMUX_DIALOG_PERMISSION);
      for (const t of [gone, none, changed, asked, tool]) expect(t.m.keys).toEqual([]);
    });

    it("stops if the dialog changes under it, before Enter", async () => {
      const { m, cmux } = menu(OPTS);
      const send = cmux.sendKey;
      cmux.sendKey = async (ws, key, force) => {
        await send(ws, key, force);
        m.options = ["1. Yes, migrate", "2. No, wait", "3. Later"];
      };
      await expect(
        answerCmuxDialog(cmux, "ws", { option: 3, dialog: idOf(OPTS) }, { pollMs: 0 }),
      ).rejects.toThrow(CMUX_DIALOG_CHANGED);
      expect(m.keys.map((k) => k.key)).not.toContain("enter");
    });

    // RETRO-CX: "Use the cached data?" answered 2, then "Delete the cached data?" with the same labels
    it("stops if the question changes under it with the same option labels", async () => {
      const opts = ["1. Yes", "2. No"];
      const { m, cmux } = menu(opts, 0, "Use the cached data?");
      const send = cmux.sendKey;
      cmux.sendKey = async (ws, key, force) => {
        await send(ws, key, force);
        m.question = "Delete the cached data?";
      };
      await expect(
        answerCmuxDialog(
          cmux,
          "ws",
          { option: 2, dialog: idOf(opts, "Use the cached data?") },
          { pollMs: 0 },
        ),
      ).rejects.toThrow(CMUX_DIALOG_CHANGED);
      expect(m.keys.map((k) => k.key)).toEqual(["down"]);
    });

    it("stops if an option changes past the part FLIGHT's call showed", async () => {
      const long = (end: string) => [
        "1. Keep data",
        `2. Delete data from ${"the shared store ".repeat(20)}${end}`,
      ];
      const reason = cmuxDialogReason({ question: Q, options: long("then stop") });
      expect(reason).not.toContain("then stop");
      const { m, cmux } = menu(long("then stop"));
      const send = cmux.sendKey;
      cmux.sendKey = async (ws, key, force) => {
        await send(ws, key, force);
        m.options = long("and every backup");
      };
      await expect(
        answerCmuxDialog(cmux, "ws", { option: 2, dialog: idOf(long("then stop")) }, { pollMs: 0 }),
      ).rejects.toThrow(CMUX_DIALOG_CHANGED);
      expect(m.keys.map((k) => k.key)).toEqual(["down"]);
    });
  });

  it("knows Claude 2.1.332's create-file dialog, which has no title, as a tool prompt", () => {
    expect(
      isPermissionPrompt(
        " Do you want to create 518_filing_processing_receipts.sql?\n ❯ 1. Yes\n   2. Yes, and switch to accept edits\n   3. No\n\n Esc to cancel",
      ),
    ).toBe(true);
  });

  it("knows Claude's permission dialog by its fixed options, not by its question alone", () => {
    const dialog =
      " Bash command\n\n   rm -rf build\n   Remove the build folder\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again for rm commands in /w\n   3. No, and tell Claude what to do differently (esc)";
    expect(isPermissionPrompt(dialog)).toBe(true);
    expect(isPermissionPrompt("Do you want to proceed?\n❯ 1. Yes\n  2. No")).toBe(false);
    // a question of the seat's own under a rule, with a tool's name in the conversation above it
    expect(
      isPermissionPrompt(
        [
          "⏺ Fetch(https://example.invalid/page)",
          "  ⎿  Received 2 KB",
          "- Edit file a.ts next",
          "────────────────────────────────────────────────────────────",
          " Do you want to proceed with the deploy to production?",
          " ❯ 1. Yes",
          "   2. No",
        ].join("\n"),
      ),
    ).toBe(false);
    // the other file dialogs of 2.1.331, and a "No" first
    for (const [title, verb] of [
      ["Overwrite file", "overwrite"],
      ["Write file", "write to"],
      ["Create file", "create"],
    ])
      expect(
        isPermissionPrompt(
          `────────────────────────────────────────\n ${title}\n a.ts\n Do you want to ${verb} a.ts?\n ❯ 1. Yes\n   2. Yes, allow all edits during this session\n   3. No\n Esc to cancel · Tab to amend`,
        ),
      ).toBe(true);
    expect(
      isPermissionPrompt(
        "────────────────────────────────────────\n Tool use\n mc - push()\n Do you want to proceed?\n ❯ 1. No\n   2. Yes\n Esc to cancel",
      ),
    ).toBe(true);
    // the real dialog of Claude 2.1.331, read off cmux on 24 November 2026: a bare "No"
    expect(
      isPermissionPrompt(
        [
          " Bash command",
          "",
          " touch made-by-trial.txt",
          " Create empty file made-by-trial.txt",
          "",
          " Rule Bash(touch:*) from command line arguments says to ask.",
          " /permissions to update rules",
          "",
          " Do you want to proceed?",
          " ❯ 1. Yes",
          "   2. No",
          "",
          " Esc to cancel · Tab to amend",
        ].join("\n"),
      ),
    ).toBe(true);
    expect(isPermissionPrompt("Do you want to proceed with the plan?")).toBe(false);
    expect(
      isPermissionPrompt(
        " Bash command\n Do you want to\n proceed?\n ❯ 1. Yes\n   3. No, and tell Claude\n   what to do differently (esc)",
      ),
    ).toBe(true);
  });

  it("leaves any other dialog to the operator", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
      s.screen = "Which approach do you want?\n❯ 1. A\n  2. B";
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("needsInput");
    await wait(() => h.events.some((e) => e.kind === "needs-input"));
    expect((state().keys ?? []).some((k) => k.key === "escape")).toBe(false);
    await h.session.close();
  });

  it("answers the context use from Claude's last top-level reply", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    await expect(h.session.control("get_context_usage")).rejects.toMatchObject({ kind: "refused" });
    const usage = (input: number, sidechain = false) => ({
      type: "assistant",
      ...(sidechain ? { isSidechain: true } : {}),
      message: {
        usage: {
          input_tokens: input,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 10,
        },
      },
    });
    h.claudeLines(usage(5), usage(99_999, true));
    await wait(() => h.session.lines === 2);
    await expect(h.session.control("get_context_usage")).resolves.toMatchObject({
      totalTokens: 115,
    });
    await h.session.close();
  });

  it("interrupts with escape, forced, and refuses what only print mode has", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    let done = false;
    await h.session.control("interrupt", { onSuccess: () => (done = true) });
    expect(done).toBe(true);
    expect(state().keys.at(-1)).toMatchObject({ key: "escape", force: true });
    await expect(h.session.control("get_usage")).rejects.toMatchObject({
      kind: "refused",
      message: "not available in cmux",
    });
    await h.session.close();
    await expect(h.session.control("interrupt")).rejects.toMatchObject({ kind: "ended" });
  });

  it("close closes the workspace, forgets it and emits an exit", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    const ws = state().workspaces[0].id;
    await expect(h.session.close()).resolves.toBeNull();
    expect(state().closed).toEqual([ws]);
    expect(h.saved.at(-1)).toBeNull();
    expect(h.events.filter((e) => e.kind === "exit")).toHaveLength(1);
  });

  it("a failed start is an exit with cmux's words", async () => {
    patch((s) => {
      s.denied = true;
    });
    const h = start();
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
      reason: CMUX_REFUSED_TEXT,
    });
  });
});

/** What a restart's hub does: the run transcript so far, the saved source cursor, and a new attach. */
async function restartAfter(h: Harness, more: unknown[], run: string) {
  const saved = h.saved.at(-1) as {
    workspace: string;
    pid: number;
    source?: { path: string; lines: number };
  };
  h.session.detach();
  h.claudeLines(...more);
  const session = attachCmuxSession({
    cmux: fake(),
    name: "w",
    cwd: root,
    command: "claude",
    args: [],
    env: {},
    dir: join(root, "run"),
    transcriptPath: run,
    cliSessionId: h.sessionId,
    messageDir: join(root, "m"),
    workspace: saved.workspace,
    pid: saved.pid,
    source: saved.source ?? null,
    pollMs: 20,
  });
  const events: SessionEvent[] = [];
  session.on((e) => events.push(e));
  await wait(() => events.some((e) => e.kind === "attached"));
  session.detach();
}

describe("a restart reads Claude's transcript from where it left off", () => {
  it("after a completed turn, the result the hub made is not counted: the first new line is copied once", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    h.setLifecycle("running");
    h.claudeLines({ type: "assistant", t: "a" }, { type: "assistant", t: "b" });
    await wait(() => h.events.some((e) => e.kind === "turn-start") && h.session.lines === 2);
    h.setLifecycle("idle");
    await wait(() => h.events.some((e) => e.kind === "result"));
    await restartAfter(h, [{ type: "assistant", t: "new" }], h.transcript);
    const copied = readFileSync(h.transcript, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(copied.map((l) => l.t ?? l.type)).toEqual(["a", "b", "result", "new"]);
  });

  it("after /clear, the old session's count does not skip the new transcript", async () => {
    patch((s) => {
      s.claudePid = ALIVE;
    });
    const h = start();
    await h.session.ready;
    h.claudeLines(
      { type: "assistant", t: "a" },
      { type: "assistant", t: "b" },
      { type: "assistant", t: "c" },
    );
    await wait(() => h.session.lines === 3);
    const fresh = "44444444-4444-4444-8444-444444444444";
    const freshFile = join(root, "fresh.jsonl");
    writeFileSync(freshFile, `${JSON.stringify({ type: "user", t: "x" })}\n`);
    patch((s) => {
      s.sessions[0].session_id = fresh;
      s.sessions[0].transcript_path = freshFile;
    });
    await wait(() => h.session.lines === 5);
    appendFileSync(freshFile, `${JSON.stringify({ type: "assistant", t: "y" })}\n`);
    await wait(() => h.session.lines === 6);
    appendFileSync(freshFile, `${JSON.stringify({ type: "assistant", t: "new" })}\n`);
    const h2 = { ...h, sessionId: fresh, claudeLines: () => {} } as Harness;
    await restartAfter(h2, [], h.transcript);
    const copied = readFileSync(h.transcript, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(copied.filter((l) => !l[CMUX_CLEAR_MARK]).map((l) => l.t)).toEqual([
      "a",
      "b",
      "c",
      "x",
      "y",
      "new",
    ]);
    expect(copied.filter((l) => l[CMUX_CLEAR_MARK])).toEqual([
      { type: "system", subtype: "init", session_id: fresh, [CMUX_CLEAR_MARK]: true },
    ]);
  });
});

it("a session started with a saved source does not copy what the hub already has", async () => {
  patch((s) => {
    s.claudePid = ALIVE;
  });
  const sid = "11111111-1111-4111-8111-111111111111";
  const file = join(root, `${sid}.jsonl`);
  const old = ["1", "2"].map((t) => JSON.stringify({ type: "assistant", t }));
  writeFileSync(file, `${old.join("\n")}\n`);
  const run = join(root, "run.jsonl");
  writeFileSync(run, `${old.join("\n")}\n`);
  const h = start({ source: { path: file, lines: 2 } });
  await h.session.ready;
  appendFileSync(file, `${JSON.stringify({ type: "assistant", t: "3" })}\n`);
  await wait(() => readFileSync(run, "utf8").includes('"3"'));
  const copied = readFileSync(run, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(copied.map((l) => l.t)).toEqual(["1", "2", "3"]);
  await h.session.close();
});

it("after /clear to a transcript with as many lines as the old one, the fresh line is copied once", async () => {
  patch((s) => {
    s.claudePid = ALIVE;
  });
  const h = start();
  await h.session.ready;
  h.claudeLines({ type: "assistant", t: "old" });
  await wait(() => h.session.lines === 1);
  const freshFile = join(root, "fresh2.jsonl");
  writeFileSync(freshFile, `${JSON.stringify({ type: "user", t: "fresh" })}\n`);
  patch((s) => {
    s.sessions[0].session_id = "55555555-5555-4555-8555-555555555555";
    s.sessions[0].transcript_path = freshFile;
  });
  await wait(() => h.session.lines === 3);
  await new Promise((r) => setTimeout(r, 100));
  const h2 = {
    ...h,
    sessionId: "55555555-5555-4555-8555-555555555555",
    claudeLines: () => {},
  } as Harness;
  await restartAfter(h2, [], h.transcript);
  const copied = readFileSync(h.transcript, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(copied.filter((l) => !l[CMUX_CLEAR_MARK]).map((l) => l.t)).toEqual(["old", "fresh"]);
});

describe("attachCmuxSession", () => {
  it("takes up a running workspace: skips the lines it has, says attached with the turn state", async () => {
    const transcriptPath = join(root, "claude.jsonl");
    const lines = ["a", "b", "c"].map((t) => JSON.stringify({ type: "assistant", t }));
    writeFileSync(transcriptPath, `${lines.join("\n")}\n`);
    const run = join(root, "run.jsonl");
    writeFileSync(run, `${lines.slice(0, 2).join("\n")}\n`);
    patch((s) => {
      s.sessions = [
        {
          session_id: "sid",
          lifecycle: "running",
          pid: ALIVE,
          workspace_id: "ws-1",
          transcript_path: transcriptPath,
        },
      ];
    });
    const session = attachCmuxSession({
      cmux: fake(),
      name: "w",
      cwd: root,
      command: "claude",
      args: [],
      env: {},
      dir: join(root, "run"),
      transcriptPath: run,
      cliSessionId: "sid",
      messageDir: join(root, "m"),
      workspace: "ws-1",
      pid: ALIVE,
      source: { path: transcriptPath, lines: 2 },
      pollMs: 20,
    });
    const events: SessionEvent[] = [];
    session.on((e) => events.push(e));
    await wait(() => events.some((e) => e.kind === "attached"));
    expect(events.find((e) => e.kind === "attached")).toEqual({ kind: "attached", awaiting: true });
    expect(readFileSync(run, "utf8").trim().split("\n")).toHaveLength(3);
    expect(session.lines).toBe(3);
    session.detach();
  });
});

/** A process the test owns that runs until killed: a launched Claude the hub may have to stop. */
const sleeper = () => {
  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  return c;
};
const gonePid = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

/** Claude 2.1 at its prompt, idle. */
const PROMPT_SCREEN = [
  " ✻ Welcome to Claude Code!",
  "────────────────────────────────────────────────────────────",
  "❯ ",
  "────────────────────────────────────────────────────────────",
  "  ? for shortcuts",
].join("\n");
/** Claude 2.1 in a turn: its spinner line over the prompt. */
const BUSY_SCREEN = ["✻ Thinking… (3s · esc to interrupt)", PROMPT_SCREEN].join("\n");

describe("with no cmux record of the session", () => {
  /** Starts with no record from cmux; Claude's own transcript lives under `<root>/config`. */
  async function bare(over: Partial<Parameters<typeof startCmuxSession>[0]> = {}) {
    patch((s) => {
      s.autoClaude = false;
    });
    const h = start({ claudeConfigDir: join(root, "config"), ...over });
    await wait(() => (state().workspaces ?? []).length === 1);
    return h;
  }
  const own = (h: Harness, ...lines: unknown[]) => {
    const dir = join(root, "config", "projects", "-some-folder");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, `${h.sessionId}.jsonl`),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    );
  };

  it("finds Claude's transcript in whichever project folder holds the session", () => {
    const dir = join(root, "c", "projects", "-Users-x-repo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "abc.jsonl"), "");
    expect(claudeTranscript(join(root, "c"), "abc")).toBe(join(dir, "abc.jsonl"));
    expect(claudeTranscript(join(root, "c"), "other")).toBeNull();
    expect(claudeTranscript(join(root, "none"), "abc")).toBeNull();
  });

  it("starts on the launcher's pid and Claude's prompt on the screen", async () => {
    const h = await bare();
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    const pid = launched();
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${pid}\n`);
    await h.session.ready;
    expect(h.session.alive).toBe(true);
    expect(h.session.pid).toBe(pid);
    h.session.send("hello");
    await wait(() => (state().sent ?? []).length === 1);
    expect(state().sent[0]).toMatchObject({ text: "hello" });
    h.session.detach();
  });

  it("a started Claude that never shows as the run's own is ended to be taken back (#2381)", async () => {
    const h = await bare({ answerWaitMs: 400 });
    // a prompt on the screen, but no record of the run's session and no transcript of it: not its Claude
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
      reason: CMUX_NOT_ANSWERING,
      retake: true,
    });
    // the workspace and pid stay saved: the restart stops that Claude by its pid first
    expect(h.saved.at(-1)).not.toBeNull();
  });

  it("the answer deadline holds while cmux cannot list its sessions (#2381)", async () => {
    const h = await bare({ answerWaitMs: 400 });
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    patch((s) => {
      s.sessionsFailUntil = Date.now() + 60_000;
    });
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
      reason: CMUX_NOT_ANSWERING,
      retake: true,
    });
    expect(h.saved.at(-1)).not.toBeNull();
  });

  it("the answer minute counts from the moment the start is ready, not from the launch (#2381)", async () => {
    const h = await bare({ answerWaitMs: 1000 });
    // Claude takes most of the answer wait to come up
    await new Promise((r) => setTimeout(r, 900));
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    const readyAt = Date.now();
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(Date.now() - readyAt).toBeGreaterThanOrEqual(900);
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ reason: CMUX_NOT_ANSWERING });
  });

  it("a dialog open on a started Claude's screen holds its answer minute (#2381)", async () => {
    const h = await bare({ answerWaitMs: 400 });
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    // an MCP approval, say, waits on someone before Claude writes anything
    patch((s) => {
      s.screen = [
        "────────────────────────────────────────────────────────────",
        " Use this MCP server?",
        " ❯ 1. Yes",
        "   2. No",
        " Enter to select · Esc to cancel",
      ].join("\n");
    });
    await new Promise((r) => setTimeout(r, 1200));
    expect(h.events.some((e) => e.kind === "exit")).toBe(false);
    // the dialog closes and Claude still does not show as the run's: its minute runs out
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ reason: CMUX_NOT_ANSWERING });
  });

  it("a started Claude that writes the run's transcript has answered", async () => {
    const h = await bare({ answerWaitMs: 400 });
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    own(h, { type: "system", subtype: "init" });
    await new Promise((r) => setTimeout(r, 1000));
    expect(h.events.some((e) => e.kind === "exit")).toBe(false);
    h.session.detach();
  });

  it("starts on Claude's transcript written since the start", async () => {
    const h = await bare();
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    own(h, { type: "system", subtype: "init" });
    await h.session.ready;
    expect(h.session.alive).toBe(true);
    h.session.detach();
  });

  it("does not start while the trust prompt is open", async () => {
    const h = await bare({ startWaitMs: 60_000 });
    patch((s) => {
      s.screen = trustScreen("no");
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await wait(() => (state().keys ?? []).length > 0);
    let ready = false;
    void h.session.ready.then(() => {
      ready = true;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(ready).toBe(false);
    h.session.detach();
  });

  it("follows a turn from the screen and Claude's transcript", async () => {
    const h = await bare();
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    h.session.send("do it");
    patch((s) => {
      s.screen = BUSY_SCREEN;
    });
    await wait(() => h.events.some((e) => e.kind === "turn-start"));
    own(
      h,
      { type: "user", message: { content: "do it" } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ab" }] },
      },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }] } },
    );
    await wait(() => h.events.some((e) => e.kind === "tool-result"));
    expect(h.events.some((e) => e.kind === "result")).toBe(false);
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    await wait(() => h.events.some((e) => e.kind === "result"));
    const lines = readFileSync(h.transcript, "utf8").trim().split("\n");
    expect(lines).toHaveLength(5);
    expect(JSON.parse(lines[4] as string)).toMatchObject({ type: "result", mc_cmux: true });
    h.session.detach();
  });

  // #2438: a fresh session's brief, typed before Claude showed its spinner or wrote a line, read as
  // a turn begun and ended at once: the seat looked idle 21 s later and was set aside unbriefed
  it("a typed line Claude has not shown yet is not a turn already over", async () => {
    const h = await bare();
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    h.session.send("your brief");
    await wait(() => (state().sent ?? []).length === 1);
    await wait(() => h.events.some((e) => e.kind === "turn-start"));
    // several polls (each a cmux call), the screen still at its prompt and nothing in the transcript
    await new Promise((r) => setTimeout(r, 2000));
    expect(h.events.some((e) => e.kind === "result")).toBe(false);
    // the turn runs and ends: then it is over
    own(
      h,
      { type: "user", message: { content: "your brief" } },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }] } },
    );
    await wait(() => h.events.some((e) => e.kind === "result"));
    h.session.detach();
  });

  it("an open question is needs-input, and a permission prompt is still refused", async () => {
    const h = await bare();
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    const question = [
      "────────────────────────────────────────────────────────────",
      " Which database should I use?",
      " ❯ 1. Postgres",
      "   2. SQLite",
      " Enter to select · Esc to cancel",
    ].join("\n");
    expect(dialogOpen(question)).toBe(true);
    expect(dialogOpen(PROMPT_SCREEN)).toBe(false);
    patch((s) => {
      s.screen = question;
    });
    await wait(() => h.events.some((e) => e.kind === "needs-input"));
    expect(state().keys ?? []).toEqual([]);
    h.session.detach();
  });

  // Claude's transcripts name the session `sessionId`; its stream-json output says `session_id`. Either is taken.
  it.each(["sessionId", "session_id"])(
    "an operator's /clear with no record (%s): the new transcript is read from its start and the run holds the new id",
    async (key) => {
      const h = await bare();
      patch((s) => {
        s.screen = PROMPT_SCREEN;
      });
      writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
      await h.session.ready;
      const dir = join(root, "config", "projects", "-some-folder");
      // another session in the same project folder, from before this start: never taken for the new one
      mkdirSync(dir, { recursive: true });
      const before = join(dir, "99999999-9999-4999-8999-999999999999.jsonl");
      writeFileSync(before, `${JSON.stringify({ type: "user", cwd: root, [key]: "x" })}\n`);
      const old = Date.now() / 1000 - 3600;
      utimesSync(before, old, old);
      own(h, { type: "user", cwd: root, [key]: h.sessionId, message: { content: "brief" } });
      await wait(
        () => existsSync(h.transcript) && readFileSync(h.transcript, "utf8").includes("brief"),
      );
      // a Claude in another folder writes beside it: not this run's
      const stranger = join(dir, "88888888-8888-4888-8888-888888888888.jsonl");
      writeFileSync(
        stranger,
        `${JSON.stringify({ type: "user", cwd: "/elsewhere", [key]: "88888888-8888-4888-8888-888888888888", message: { content: "not ours" } })}\n`,
      );
      // /clear: the same process, a new session and transcript
      const fresh = "22222222-2222-4222-8222-222222222222";
      writeFileSync(
        join(dir, `${fresh}.jsonl`),
        `${[
          { type: "user", cwd: root, [key]: fresh, message: { content: "after clear" } },
          {
            type: "assistant",
            cwd: root,
            [key]: fresh,
            message: { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 7 } },
          },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n")}\n`,
      );
      await wait(() => h.events.some((e) => e.kind === "init"));
      expect(h.events.find((e) => e.kind === "init")).toMatchObject({ sessionId: fresh });
      // the saved pid now runs the cleared session: a later stop checks that pair (#2381)
      expect(h.saved.filter((s) => s !== null).at(-1)).toMatchObject({ sessionId: fresh });
      await wait(() => readFileSync(h.transcript, "utf8").includes("after clear"));
      const copied = readFileSync(h.transcript, "utf8");
      expect(copied).not.toContain("not ours");
      expect(copied).toContain('"text":"ok"');
      // its context use is the new session's
      await expect(h.session.control("get_context_usage")).resolves.toMatchObject({
        totalTokens: 7,
      });
      // it stays tracked: later lines of the new transcript are copied too
      appendFileSync(
        join(dir, `${fresh}.jsonl`),
        `${JSON.stringify({ type: "user", cwd: root, [key]: fresh, message: { content: "later" } })}\n`,
      );
      await wait(() => readFileSync(h.transcript, "utf8").includes("later"));
      expect(h.session.alive).toBe(true);
      expect(h.events.filter((e) => e.kind === "init")).toHaveLength(1);
      h.session.detach();
    },
  );

  it("a /clear before the first look at the project folder is still followed", async () => {
    const h = await bare();
    const dir = join(root, "config", "projects", "-some-folder");
    const fresh = "33333333-3333-4333-8333-333333333333";
    // the old and the fresh transcript both exist before the hub first scans the folder
    own(h, { type: "user", cwd: root, sessionId: h.sessionId, message: { content: "brief" } });
    writeFileSync(
      join(dir, `${fresh}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: root, sessionId: fresh, message: { content: "after clear" } })}\n`,
    );
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    await wait(() => h.events.some((e) => e.kind === "init"));
    expect(h.events.find((e) => e.kind === "init")).toMatchObject({ sessionId: fresh });
    await wait(() => readFileSync(h.transcript, "utf8").includes("after clear"));
    appendFileSync(
      join(dir, `${fresh}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: root, sessionId: fresh, message: { content: "later" } })}\n`,
    );
    await wait(() => readFileSync(h.transcript, "utf8").includes("later"));
    expect(h.events.filter((e) => e.kind === "init")).toHaveLength(1);
    h.session.detach();
  });

  it("a /clear with no record forgets the cleared session's context use until the new one replies", async () => {
    const h = await bare();
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${launched()}\n`);
    await h.session.ready;
    own(h, {
      type: "assistant",
      cwd: root,
      sessionId: h.sessionId,
      message: { content: [{ type: "text", text: "full" }], usage: { input_tokens: 90_000 } },
    });
    await wait(
      () => existsSync(h.transcript) && readFileSync(h.transcript, "utf8").includes("full"),
    );
    await expect(h.session.control("get_context_usage")).resolves.toMatchObject({
      totalTokens: 90_000,
    });
    const dir = join(root, "config", "projects", "-some-folder");
    const fresh = "44444444-4444-4444-8444-444444444444";
    writeFileSync(
      join(dir, `${fresh}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: root, sessionId: fresh, message: { content: "after clear" } })}\n`,
    );
    await wait(() => h.events.some((e) => e.kind === "init"));
    await expect(h.session.control("get_context_usage")).rejects.toMatchObject({ kind: "refused" });
    await wait(() => readFileSync(h.transcript, "utf8").includes("after clear"));
    expect(
      foldTranscript(null, readFileSync(h.transcript, "utf8").trim().split("\n"), 1).digest
        .contextTokens,
    ).toBeNull();
    h.session.detach();
  });

  it("a failed start leaves no secret environment file or launcher behind", async () => {
    patch((s) => {
      s.denied = true;
    });
    const h = start({ privateEnv: { GH_TOKEN: "secret-value" } });
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ startFailed: true });
    expect(existsSync(join(root, "run", CMUX_ENV_FILE))).toBe(false);
    expect(existsSync(join(root, "run", CMUX_LAUNCHER_FILE))).toBe(false);
  });

  it("a close before Claude is up stops the launched Claude, then removes the secret file", async ({
    skip,
  }) => {
    skip(noPs, NO_PS);
    const h = await bare({ privateEnv: { GH_TOKEN: "secret-value" } });
    const c = sleeper();
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${c.pid}\n`);
    expect(existsSync(join(root, "run", CMUX_ENV_FILE))).toBe(true);
    await h.session.close();
    expect(gonePid(c.pid as number)).toBe(true);
    expect(existsSync(join(root, "run", CMUX_ENV_FILE))).toBe(false);
  });

  for (const inSeat of [false, true]) {
    it(`a close${inSeat ? " in the seat's own workspace" : ""} never signals a launcher pid now reused by a process started after it was written (#2381)`, async ({
      skip,
    }) => {
      skip(noPs, NO_PS);
      const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      let h: Harness;
      if (inSeat) {
        patch((s) => {
          s.autoClaude = false;
          s.workspaces = [{ id: seat, ref: "workspace:1", name: "flight-1", cwd: root }];
        });
        h = start({ claudeConfigDir: join(root, "config"), seatWorkspace: seat });
        await wait(() => (state().sent ?? []).length > 0);
      } else {
        h = await bare();
      }
      const b = sleeper();
      try {
        await wait(() => processInfo(b.pid as number) !== null);
        // the launcher wrote this pid an hour ago; the process on it now started since: another's
        const file = join(root, "run", CMUX_PID_FILE);
        writeFileSync(file, `${b.pid}\n`);
        const old = Date.now() / 1000 - 3600;
        utimesSync(file, old, old);
        await h.session.close();
        expect(gonePid(b.pid as number)).toBe(false);
        expect((state().sent ?? []).map((m: { text: string }) => m.text)).not.toContain("/exit");
      } finally {
        b.kill("SIGKILL");
      }
    });
  }

  it("in the seat's own workspace, a close stops Claude and leaves the workspace open", async ({
    skip,
  }) => {
    skip(noPs, NO_PS);
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    patch((s) => {
      s.autoClaude = false;
      s.screen = PROMPT_SCREEN;
      s.workspaces = [{ id: seat, ref: "workspace:1", name: "writer-1 · o/repo", cwd: root }];
    });
    const h = start({ claudeConfigDir: join(root, "config"), seatWorkspace: seat });
    // the launcher goes into the seat's shell: no new workspace
    await wait(() => (state().sent ?? []).length > 0);
    expect(state().sent[0].ws).toBe(seat);
    expect(state().workspaces).toHaveLength(1);
    const c = sleeper();
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${c.pid}\n`);
    await h.session.ready;
    await h.session.close();
    expect(gonePid(c.pid as number)).toBe(true);
    expect(state().closed ?? []).not.toContain(seat);
    expect(state().workspaces.map((w: { id: string }) => w.id)).toContain(seat);
    expect(h.saved.at(-1)).toBeNull();
  });

  it("in the seat's workspace, the launch line is forced, and a busy answer fails the start at once (#2526)", async () => {
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    patch((s) => {
      s.autoClaude = false;
      s.screen = PROMPT_SCREEN;
      s.workspaces = [{ id: seat, ref: "workspace:1", name: "writer-1 · o/repo", cwd: root }];
    });
    const cmux = fake();
    const forced: Array<boolean | undefined> = [];
    cmux.send = async (_ws, _text, force) => {
      forced.push(force);
      return "busy";
    };
    const h = start({ cmux, seatWorkspace: seat });
    const began = Date.now();
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(Date.now() - began).toBeLessThan(5000);
    expect(forced).toEqual([true]);
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
      startFailed: true,
      reason: expect.stringContaining("refused the launch line"),
    });
  });

  it("in the seat's workspace, a draft left in the pane does not block the launch line (#2526)", async () => {
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    patch((s) => {
      s.autoClaude = false;
      s.draft = true;
      s.screen = PROMPT_SCREEN;
      s.workspaces = [{ id: seat, ref: "workspace:1", name: "writer-1 · o/repo", cwd: root }];
    });
    const h = start({ claudeConfigDir: join(root, "config"), seatWorkspace: seat });
    await wait(() => (state().sent ?? []).length > 0);
    expect(state().sent[0].ws).toBe(seat);
    expect(h.events.find((e) => e.kind === "exit")).toBeUndefined();
    await h.session.close();
  });

  it("a close does not report the Claude it stops as ended", async () => {
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    patch((s) => {
      s.autoClaude = false;
      s.screen = PROMPT_SCREEN;
      s.workspaces = [{ id: seat, ref: "workspace:1", name: "writer-1 · o/repo", cwd: root }];
    });
    const h = start({
      claudeConfigDir: join(root, "config"),
      exitGraceMs: 500,
      seatWorkspace: seat,
    });
    await wait(() => (state().sent ?? []).length > 0);
    const c = sleeper();
    patch((s) => {
      s.sessions = [
        {
          session_id: h.sessionId,
          lifecycle: "idle",
          pid: c.pid as number,
          workspace_id: seat,
          transcript_path: h.claudeLog,
        },
      ];
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${c.pid}\n`);
    await h.session.ready;
    const closing = h.session.close();
    await wait(() => (state().sent ?? []).some((m: { text: string }) => m.text === "/exit"));
    c.kill("SIGKILL");
    await closing;
    expect(h.events.find((e) => e.kind === "exit")).not.toHaveProperty("reason");
  });

  /**
   * A started run's session in the seat's workspace, its Claude a process the test owns. `hold()`
   * stops its polls at their next `cmux sessions` until `release()`: no poll can find Claude gone.
   */
  async function seatRun(over: Partial<Parameters<typeof startCmuxSession>[0]> = {}) {
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    patch((s) => {
      s.autoClaude = false;
      s.screen = PROMPT_SCREEN;
      s.workspaces = [{ id: seat, ref: "workspace:1", name: "writer-1 · o/repo", cwd: root }];
    });
    const base = fake({ findWaitMs: 2000 });
    let gate: Promise<void> | null = null;
    let open = () => {};
    const polls = { held: 0 };
    const cmux: Cmux = {
      ...base,
      agents: async () => {
        if (gate !== null) {
          polls.held++;
          await gate;
        }
        return base.agents();
      },
    };
    const h = start({
      cmux,
      claudeConfigDir: join(root, "config"),
      exitGraceMs: 500,
      seatWorkspace: seat,
      runId: "run-a",
      ...over,
    });
    await wait(() => (state().sent ?? []).length > 0);
    const c = sleeper();
    patch((s) => {
      s.sessions = [
        {
          session_id: h.sessionId,
          lifecycle: "idle",
          pid: c.pid as number,
          workspace_id: seat,
          transcript_path: h.claudeLog,
        },
      ];
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${c.pid}\n`);
    await h.session.ready;
    const hold = () => {
      gate = new Promise((r) => {
        open = r;
      });
    };
    const release = () => {
      gate = null;
      open();
    };
    return { h, c, seat, hold, release, polls };
  }

  it("another session of the run that closes ends the run at once, at the stop's time, with no poll (#2441)", async () => {
    const kept: (HubStop | null)[] = [];
    const { h, c, seat, hold, release, polls } = await seatRun({
      keepHubStop: (s) => kept.push(s),
    });
    hold();
    await wait(() => polls.held > 0);
    try {
      // a second driver over the same run's Claude: the one whose close stops it
      const other = attachCmuxSession({
        cmux: fake(),
        name: "writer-1 · repo#1",
        cwd: root,
        command: "claude",
        args: [],
        env: {},
        dir: join(root, "other"),
        transcriptPath: join(root, "other.jsonl"),
        cliSessionId: h.sessionId,
        runId: "run-a",
        messageDir: join(root, "m"),
        claudeConfigDir: join(root, "config"),
        exitGraceMs: 500,
        workspace: seat,
        seatWorkspace: seat,
        pid: c.pid as number,
        source: null,
        pollMs: 20,
      });
      const before = Date.now();
      const closing = other.close();
      await wait(() => (state().sent ?? []).some((m: { text: string }) => m.text === "/exit"));
      // the stop is kept while it runs, for a hub restarted meanwhile
      expect(kept).toEqual([
        expect.objectContaining({ runId: "run-a", pid: c.pid, workspace: seat }),
      ]);
      c.kill("SIGKILL");
      await closing;
      await wait(() => h.events.some((e) => e.kind === "exit"));
      // the run's own poll is still held: the stop's word ended it
      expect(polls.held).toBe(1);
      const exit = h.events.find((e) => e.kind === "exit");
      expect(exit).toMatchObject({ reason: CMUX_STOPPED_BY_HUB, at: (kept[0] as HubStop).at });
      expect((kept[0] as HubStop).at).toBeGreaterThanOrEqual(before);
    } finally {
      release();
    }
  });

  it("a stop of the run's Claude from outside its session ends the run at once as the hub's stop (#2441)", async () => {
    const { h, c, seat, hold, release, polls } = await seatRun();
    hold();
    await wait(() => polls.held > 0);
    try {
      const before = Date.now();
      expect(
        await stopSeatClaude(fake(), seat, c.pid as number, {
          graceMs: 100,
          runId: "run-a",
          sessionId: h.sessionId,
          reason: "its run's workspace is closed",
        }),
      ).toBe(true);
      await wait(() => h.events.some((e) => e.kind === "exit"));
      expect(polls.held).toBe(1);
      const exit = h.events.find((e) => e.kind === "exit") as { at?: number };
      expect(exit).toMatchObject({ reason: CMUX_STOPPED_BY_HUB });
      expect(exit.at).toBeGreaterThanOrEqual(before);
    } finally {
      release();
    }
  });

  it("a stop another session proves by its cmux record ends this driver even when its saved start time differs (#2441)", async () => {
    const { h, c, seat } = await seatRun();
    await h.session.detach();
    // The current driver has a known start time that differs from the stop caller's stale one.
    // cmux's session record still proves the stop targets this process.
    const current = attachCmuxSession({
      cmux: fake(),
      name: "writer-1 · repo#1",
      cwd: root,
      command: "claude",
      args: [],
      env: {},
      dir: join(root, "current"),
      transcriptPath: join(root, "current.jsonl"),
      cliSessionId: h.sessionId,
      runId: "run-a",
      messageDir: join(root, "m"),
      claudeConfigDir: join(root, "config"),
      workspace: seat,
      seatWorkspace: seat,
      pid: c.pid as number,
      pidStart: 1,
      source: null,
      pollMs: 20,
    });
    const events: SessionEvent[] = [];
    current.on((e) => events.push(e));
    await current.ready;
    try {
      expect(
        await stopSeatClaude(fake(), seat, c.pid as number, {
          graceMs: 100,
          runId: "run-a",
          sessionId: h.sessionId,
          // cmux's matching session proves this is ours; another driver saved a stale time.
          pidStart: 0,
          reason: "its session closed",
        }),
      ).toBe(true);
      await wait(() => events.some((e) => e.kind === "exit"));
      expect(events.find((e) => e.kind === "exit")).toMatchObject({
        reason: CMUX_STOPPED_BY_HUB,
      });
    } finally {
      await current.detach();
    }
  });

  it("a stop of another Claude of this run, then this run's Claude gone, ends the run as the hub's stop (#2441)", async () => {
    const { h, c, seat } = await seatRun();
    // the run has a second Claude cmux does not list: the hub stops it, by its own pid
    const other = sleeper();
    try {
      expect(
        await stopSeatClaude(listing(other.pid as number, seat, "s-2"), seat, other.pid as number, {
          graceMs: 100,
          runId: "run-a",
          sessionId: "s-2",
          reason: "its session closed",
        }),
      ).toBe(true);
      c.kill("SIGKILL");
      await wait(() => h.events.some((e) => e.kind === "exit"));
      expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
        reason: CMUX_STOPPED_BY_HUB,
      });
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("a stop of another Claude of this run is kept, and a hub restarted after it ends the run as that stop (#2441)", async () => {
    const kept: (HubStop | null)[] = [];
    const { h, c, seat } = await seatRun({ keepHubStop: (s) => kept.push(s) });
    const other = sleeper();
    try {
      await stopSeatClaude(listing(other.pid as number, seat, "s-2"), seat, other.pid as number, {
        graceMs: 100,
        runId: "run-a",
        sessionId: "s-2",
        reason: "its session closed",
      });
      expect(kept).toEqual([expect.objectContaining({ runId: "run-a", pid: other.pid })]);
      const stop = kept[0] as HubStop;
      // the hub goes down; the run's own Claude then disappears before the new hub looks
      await h.session.detach();
      const pid = c.pid as number;
      // a fixed start long before the stop: the run's Claude began first
      const pidStart = 1;
      c.kill("SIGKILL");
      await wait(() => gonePid(pid));
      const again = attachCmuxSession({
        cmux: fake(),
        name: "writer-1 · repo#1",
        cwd: root,
        command: "claude",
        args: [],
        env: {},
        dir: join(root, "again"),
        transcriptPath: join(root, "again.jsonl"),
        cliSessionId: h.sessionId,
        runId: "run-a",
        messageDir: join(root, "m"),
        workspace: seat,
        seatWorkspace: seat,
        pid,
        pidStart,
        source: null,
        pollMs: 20,
        hubStop: stop,
      });
      const events: SessionEvent[] = [];
      again.on((e) => events.push(e));
      await wait(() => events.some((e) => e.kind === "exit"));
      expect(events.find((e) => e.kind === "exit")).toMatchObject({
        reason: CMUX_STOPPED_BY_HUB,
        at: stop.at,
      });
    } finally {
      other.kill("SIGKILL");
    }
  });

  /**
   * A cmux that lists `pid` as the run's own session in `ws`, so a stop of it is proved without ps,
   * and swallows keys: the stop's only effect on the process is the signals it sends.
   */
  const listing = (pid: number, ws: string, sessionId: string): Cmux => ({
    ...fake(),
    agents: async () => [{ pid, sessionId, workspaceId: ws, lifecycle: "idle" }] as never,
    sendKey: async () => {},
    send: async () => "sent" as const,
  });
  /** Makes `pid` survive every signal a stop sends (signal 0 still tells it is alive). */
  const surviveSignals = (pid: number) => {
    const realKill = process.kill.bind(process);
    return vi.spyOn(process, "kill").mockImplementation(((p: number, signal?: string | number) => {
      if (p === pid && signal !== 0 && signal !== undefined) return true;
      return realKill(p, signal as never);
    }) as typeof process.kill);
  };

  it("a failed stop of another Claude is dropped, and a newer successful stop ends the run as the hub's stop at its time (#2441)", async () => {
    const kept: (HubStop | null)[] = [];
    const dropped: HubStop[] = [];
    const { h, c, seat } = await seatRun({
      keepHubStop: (s) => kept.push(s),
      dropHubStop: (s) => dropped.push(s),
    });
    const stubborn = sleeper();
    const other = sleeper();
    const spy = surviveSignals(stubborn.pid as number);
    try {
      expect(
        await stopSeatClaude(
          listing(stubborn.pid as number, seat, "s-1"),
          seat,
          stubborn.pid as number,
          {
            graceMs: 50,
            runId: "run-a",
            sessionId: "s-1",
            reason: "its session closed",
          },
        ),
      ).toBe(false);
      // the stop was saved as it began, and the failure drops that exact stop
      expect(kept).toEqual([expect.objectContaining({ runId: "run-a", pid: stubborn.pid })]);
      expect(dropped).toEqual([kept[0]]);
      spy.mockRestore();
      const before = Date.now();
      expect(
        await stopSeatClaude(listing(other.pid as number, seat, "s-2"), seat, other.pid as number, {
          graceMs: 100,
          runId: "run-a",
          sessionId: "s-2",
          reason: "its session closed",
        }),
      ).toBe(true);
      // the newer stop is the one kept, and it is the one the run ends as
      const newer = kept[1] as HubStop;
      expect(newer).toMatchObject({ pid: other.pid });
      expect(newer.at).toBeGreaterThanOrEqual(before);
      expect(dropped).toHaveLength(1);
      c.kill("SIGKILL");
      await wait(() => h.events.some((e) => e.kind === "exit"));
      expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
        reason: CMUX_STOPPED_BY_HUB,
        at: newer.at,
      });
    } finally {
      spy.mockRestore();
      stubborn.kill("SIGKILL");
      other.kill("SIGKILL");
    }
  }, 30_000);

  it("with only a failed stop of another Claude, the run's own exit later is still a crash (#2441)", async () => {
    const dropped: HubStop[] = [];
    const { h, c, seat } = await seatRun({ dropHubStop: (s) => dropped.push(s) });
    const stubborn = sleeper();
    const spy = surviveSignals(stubborn.pid as number);
    try {
      expect(
        await stopSeatClaude(
          listing(stubborn.pid as number, seat, "s-1"),
          seat,
          stubborn.pid as number,
          {
            graceMs: 50,
            runId: "run-a",
            sessionId: "s-1",
            reason: "its session closed",
          },
        ),
      ).toBe(false);
      expect(dropped).toHaveLength(1);
      spy.mockRestore();
      c.kill("SIGKILL");
      await wait(() => h.events.some((e) => e.kind === "exit"));
      expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ reason: CMUX_ENDED });
    } finally {
      spy.mockRestore();
      stubborn.kill("SIGKILL");
    }
  }, 30_000);

  it("a Claude another run's stop named is still a crash for this run (#2441)", async () => {
    const { h, c, seat } = await seatRun();
    // the hub stopped this pid for another run: its session did not match, so nothing was stopped
    await stopSeatClaude(fake(), seat, c.pid as number, {
      graceMs: 100,
      runId: "run-b",
      sessionId: "another-session",
      reason: "run-b's workspace is closed",
    });
    c.kill("SIGKILL");
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ reason: CMUX_ENDED });
  });

  it("a run's own close keeps its stop through the run's end, and a hub restarted before that end ends the run as the stop (#2441)", async () => {
    const kept: (HubStop | null)[] = [];
    const { h, c, seat } = await seatRun({ keepHubStop: (s) => kept.push(s) });
    const before = Date.now();
    const closing = h.session.close();
    await wait(() => (state().sent ?? []).some((m: { text: string }) => m.text === "/exit"));
    // kept as the close's stop begins, for a hub that goes down before the run's end
    expect(kept).toEqual([
      expect.objectContaining({ runId: "run-a", pid: c.pid, workspace: seat }),
    ]);
    const stop = kept[0] as HubStop;
    expect(stop.at).toBeGreaterThanOrEqual(before);
    c.kill("SIGKILL");
    await closing;
    // never dropped: the run's end (the supervisor's removeRunFiles) forgets it
    expect(kept).toHaveLength(1);

    // the hub went down after the Claude was gone, before the run's end was recorded
    const again = attachCmuxSession({
      cmux: fake(),
      name: "writer-1 · repo#1",
      cwd: root,
      command: "claude",
      args: [],
      env: {},
      dir: join(root, "again"),
      transcriptPath: join(root, "again.jsonl"),
      cliSessionId: h.sessionId,
      runId: "run-a",
      messageDir: join(root, "m"),
      workspace: seat,
      seatWorkspace: seat,
      pid: stop.pid,
      ...(stop.pidStart === undefined ? {} : { pidStart: stop.pidStart }),
      source: null,
      pollMs: 20,
      hubStop: stop,
    });
    const events: SessionEvent[] = [];
    again.on((e) => events.push(e));
    await wait(() => events.some((e) => e.kind === "exit"));
    const exit = events.find((e) => e.kind === "exit");
    expect(exit).not.toMatchObject({ reason: CMUX_ENDED });
    expect(exit).toMatchObject({ reason: CMUX_STOPPED_BY_HUB, at: stop.at });
  });

  it("a stop another caller makes while the run's own close is held is kept for a restart (#2441)", async () => {
    const kept: (HubStop | null)[] = [];
    const c = sleeper();
    patch((s) => {
      s.claudePid = c.pid as number;
    });
    const base = fake({ findWaitMs: 2000 });
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let closeCalled = false;
    const cmux: Cmux = {
      ...base,
      close: async (...a: Parameters<Cmux["close"]>) => {
        closeCalled = true;
        await held;
        return base.close(...a);
      },
    };
    const h = start({ cmux, runId: "run-a", keepHubStop: (s) => kept.push(s) });
    await h.session.ready;
    const ws = state().workspaces[0].id;
    // close() has set closing and waits on cmux to close the workspace
    const closing = h.session.close();
    await wait(() => closeCalled);
    try {
      const before = Date.now();
      expect(
        await stopSeatClaude(fake(), ws, c.pid as number, {
          graceMs: 100,
          runId: "run-a",
          sessionId: h.sessionId,
          reason: "its run's workspace is closed",
        }),
      ).toBe(true);
      // the other caller's stop is kept though close() is under way
      expect(kept).toEqual([
        expect.objectContaining({ runId: "run-a", pid: c.pid, workspace: ws }),
      ]);
      expect((kept[0] as HubStop).at).toBeGreaterThanOrEqual(before);
    } finally {
      release();
      await closing;
      c.kill("SIGKILL");
    }
    // close keeps its normal exit: not a crash, not the stop's own end
    expect(h.events.find((e) => e.kind === "exit")).not.toMatchObject({ reason: CMUX_ENDED });
  });

  it("an attach after a restart, given the earlier hub's stop of its gone Claude, ends as that stop at its time (#2441)", async () => {
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    patch((s) => {
      s.workspaces = [{ id: seat, ref: "workspace:1", name: "writer-1 · o/repo", cwd: root }];
    });
    const c = sleeper();
    const pid = c.pid as number;
    c.kill("SIGKILL");
    await wait(() => gonePid(pid));
    const session = attachCmuxSession({
      cmux: fake(),
      name: "writer-1 · repo#1",
      cwd: root,
      command: "claude",
      args: [],
      env: {},
      dir: join(root, "run"),
      transcriptPath: join(root, "run.jsonl"),
      cliSessionId: "11111111-1111-4111-8111-111111111111",
      runId: "run-a",
      messageDir: join(root, "m"),
      workspace: seat,
      seatWorkspace: seat,
      pid,
      source: null,
      pollMs: 20,
      hubStop: { pid, at: 1_000 },
    });
    const events: SessionEvent[] = [];
    session.on((e) => events.push(e));
    await wait(() => events.some((e) => e.kind === "exit"));
    expect(events.find((e) => e.kind === "exit")).toMatchObject({
      reason: CMUX_STOPPED_BY_HUB,
      at: 1_000,
    });
  });

  it("stopSeatClaude types /exit, then kills a Claude that will not quit", async () => {
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const c = sleeper();
    // cmux lists it as the workspace's only Claude: /exit reaches it and no other
    patch((s) => {
      s.workspaces = [{ id: seat, ref: "workspace:1", name: "writer-1", cwd: root }];
      s.sessions = [
        {
          session_id: "a-session",
          lifecycle: "idle",
          pid: c.pid as number,
          workspace_id: seat,
          transcript_path: join(root, "a.jsonl"),
        },
      ];
    });
    expect(
      await stopSeatClaude(fake(), seat, c.pid as number, { graceMs: 100, sessionId: "a-session" }),
    ).toBe(true);
    expect(gonePid(c.pid as number)).toBe(true);
    expect(state().sent.map((m) => [m.ws, m.text])).toEqual([[seat, "/exit"]]);
    // never the hub itself
    expect(await stopSeatClaude(fake(), seat, process.pid, { graceMs: 100 })).toBe(true);
  });

  it("ending run A while run B starts in the seat's workspace never stops B's Claude (#2381)", async ({
    skip,
  }) => {
    skip(noPs, NO_PS);
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const a = sleeper();
    const b = sleeper();
    try {
      // B's Claude is the one in the seat's shell now; A's is still going
      patch((s) => {
        s.workspaces = [{ id: seat, ref: "workspace:1", name: "flight-1", cwd: root }];
        s.sessions = [
          {
            session_id: "b-session",
            lifecycle: "idle",
            pid: b.pid as number,
            workspace_id: seat,
            transcript_path: join(root, "b.jsonl"),
          },
        ];
      });
      const logged: string[] = [];
      // A's Claude is its own by the start time A saved: cmux lists it nowhere
      await wait(() => processInfo(a.pid as number) !== null);
      const stopped = await stopSeatClaude(fake(), seat, a.pid as number, {
        graceMs: 100,
        runId: "run-a",
        sessionId: "a-session",
        pidStart: processInfo(a.pid as number)?.startedAt as number,
        reason: "its run ended",
        log: (m) => logged.push(m),
      });
      expect(stopped).toBe(true);
      expect(gonePid(a.pid as number)).toBe(true);
      // nothing typed: a /exit would reach B's Claude, not A's
      expect((state().sent ?? []).map((m) => m.text)).not.toContain("/exit");
      expect(gonePid(b.pid as number)).toBe(false);
      // the stop says whose Claude, which pid and why
      expect(
        logged.some(
          (m) => m.includes("run-a") && m.includes(`pid ${a.pid}`) && m.includes("its run ended"),
        ),
      ).toBe(true);
    } finally {
      a.kill("SIGKILL");
      b.kill("SIGKILL");
    }
  });

  it("run A's late stop on its saved pid, now reused by run B's Claude, stops nothing (#2381)", async () => {
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const b = sleeper();
    try {
      // A's Claude is gone; the system gave its pid to B's, the one Claude in the seat's shell
      patch((s) => {
        s.workspaces = [{ id: seat, ref: "workspace:1", name: "flight-1", cwd: root }];
        s.sessions = [
          {
            session_id: "b-session",
            lifecycle: "idle",
            pid: b.pid as number,
            workspace_id: seat,
            transcript_path: join(root, "b.jsonl"),
          },
        ];
      });
      const logged: string[] = [];
      const stopped = await stopSeatClaude(fake(), seat, b.pid as number, {
        graceMs: 100,
        runId: "run-a",
        sessionId: "a-session",
        reason: "its run ended",
        log: (m) => logged.push(m),
      });
      // A's Claude is gone, so the stop is done; B's is untouched
      expect(stopped).toBe(true);
      expect((state().sent ?? []).map((m) => m.text)).not.toContain("/exit");
      expect(gonePid(b.pid as number)).toBe(false);
      expect(
        logged.some(
          (m) =>
            m.includes("not stopping run-a") &&
            m.includes(`pid ${b.pid}`) &&
            m.includes("b-session"),
        ),
      ).toBe(true);
      // the same pid with its own session is stopped as before
      expect(
        await stopSeatClaude(fake(), seat, b.pid as number, {
          graceMs: 100,
          sessionId: "b-session",
        }),
      ).toBe(true);
      expect(gonePid(b.pid as number)).toBe(true);
    } finally {
      b.kill("SIGKILL");
    }
  });

  it("with cmux unable to list, run A's stop on a pid now B's stops nothing unless its start time proves it A's (#2381)", async ({
    skip,
  }) => {
    skip(noPs, NO_PS);
    const seat = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const b = sleeper();
    try {
      await wait(() => processInfo(b.pid as number) !== null);
      patch((s) => {
        s.workspaces = [{ id: seat, ref: "workspace:1", name: "flight-1", cwd: root }];
        s.sessionsFailUntil = Date.now() + 60_000;
      });
      const logged: string[] = [];
      const stop = (extra: { pidStart?: number; sessionId?: string }) =>
        stopSeatClaude(fake(), seat, b.pid as number, {
          graceMs: 100,
          runId: "run-a",
          reason: "its run ended",
          log: (m) => logged.push(m),
          ...extra,
        });
      // a record with neither session nor start time (saved before either was kept) stops nothing
      expect(await stop({})).toBe(false);
      expect(gonePid(b.pid as number)).toBe(false);
      expect(logged.some((m) => m.includes("no session is saved"))).toBe(true);
      // cmux's agents() throws, so A's session cannot be matched: it stops nothing and says so,
      // so the close or start retries
      expect(await stop({ sessionId: "a-session" })).toBe(false);
      expect(gonePid(b.pid as number)).toBe(false);
      expect(
        logged.some((m) => m.includes("not stopping run-a") && m.includes("would not list")),
      ).toBe(true);
      // A's Claude started at another time: the pid is reused, A's is gone, B's stays
      expect(await stop({ sessionId: "a-session", pidStart: 0 })).toBe(true);
      expect(gonePid(b.pid as number)).toBe(false);
      expect((state().sent ?? []).map((m) => m.text)).not.toContain("/exit");
      // the start time A saved is this process's: it is A's, and it is stopped by signal
      const started = processInfo(b.pid as number)?.startedAt as number;
      expect(await stop({ sessionId: "a-session", pidStart: started })).toBe(true);
      expect(gonePid(b.pid as number)).toBe(true);
    } finally {
      b.kill("SIGKILL");
    }
  });

  it("ends when Claude's process ends", async () => {
    const h = await bare();
    const c = sleeper();
    patch((s) => {
      s.screen = PROMPT_SCREEN;
    });
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${c.pid}\n`);
    await h.session.ready;
    c.kill("SIGKILL");
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({ reason: CMUX_ENDED });
    expect(h.events.find((e) => e.kind === "exit")).not.toHaveProperty("startFailed");
  });

  it("a start that runs out of time stops the Claude it launched and is marked a failed start", async ({
    skip,
  }) => {
    skip(noPs, NO_PS);
    const logged: string[] = [];
    const h = await bare({ startWaitMs: 300, runId: "run-a", log: (m) => logged.push(m) });
    const c = sleeper();
    // up, but never at a prompt the hub knows, and never writing its transcript
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${c.pid}\n`);
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
      reason: CMUX_START_FAILED,
      startFailed: true,
    });
    expect(gonePid(c.pid as number)).toBe(true);
    expect(state().closed).toHaveLength(1);
    expect(h.saved.at(-1)).toBeNull();
    // the stop names its run, pid and reason (#2381)
    expect(
      logged.some(
        (m) =>
          m.includes("stopping run-a's Claude") &&
          m.includes(`pid ${c.pid}`) &&
          m.includes(`its start failed: ${CMUX_START_FAILED}`) &&
          m.includes("SIGTERM"),
      ),
    ).toBe(true);
  });

  it("a Claude that quits before it is up is a failed start", async () => {
    const h = await bare();
    writeFileSync(join(root, "run", CMUX_PID_FILE), `${await deadPid()}\n`);
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
      reason: CMUX_QUIT_EARLY,
      startFailed: true,
    });
  });

  it("a workspace cmux will not open is a failed start", async () => {
    patch((s) => {
      s.denied = true;
    });
    const h = start();
    await wait(() => h.events.some((e) => e.kind === "exit"));
    expect(h.events.find((e) => e.kind === "exit")).toMatchObject({
      reason: CMUX_REFUSED_TEXT,
      startFailed: true,
    });
  });

  it("the hub's own close before the start is no failed start", async () => {
    const h = await bare();
    await h.session.close();
    expect(h.events.find((e) => e.kind === "exit")).not.toHaveProperty("startFailed");
  });
});

/** A CrewSession a test drives by hand: `emit` plays its events, `up` resolves its ready. */
function handSession() {
  const listeners = new Set<(e: SessionEvent) => void>();
  const sent: string[] = [];
  let alive = true;
  let up: () => void = () => {};
  const ready = new Promise<void>((r) => {
    up = r;
  });
  const session: CrewSession = {
    send: (t) => {
      sent.push(t);
    },
    control: () => Promise.resolve(undefined),
    close: async () => {
      alive = false;
      return null;
    },
    detach: () => {},
    on: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    get pid() {
      return 1;
    },
    get alive() {
      return alive;
    },
    ready,
    lines: 0,
    closeSent: Promise.resolve(),
  };
  return {
    session,
    sent,
    up,
    emit: (e: SessionEvent) => {
      if (e.kind === "exit") {
        alive = false;
        up();
      }
      for (const l of [...listeners]) l(e);
    },
  };
}

describe("withKeeperFallback", () => {
  it("a failed cmux start hands the run to a keeper, which gets the messages cmux never sent", async () => {
    const cmux = handSession();
    const keeper = handSession();
    const reasons: string[] = [];
    const s = withKeeperFallback(cmux.session, (reason) => {
      reasons.push(reason);
      return keeper.session;
    });
    const events: SessionEvent[] = [];
    s.on((e) => events.push(e));
    s.send("the brief");
    cmux.emit({
      kind: "exit",
      code: null,
      signal: null,
      reason: CMUX_START_FAILED,
      startFailed: true,
    });
    expect(reasons).toEqual([CMUX_START_FAILED]);
    expect(keeper.sent).toEqual(["the brief"]);
    // the failed start's exit is not the run's
    expect(events).toEqual([]);
    keeper.up();
    await s.ready;
    s.send("next");
    expect(keeper.sent).toEqual(["the brief", "next"]);
    keeper.emit({ kind: "result", isError: false, stopReason: "end_turn" });
    expect(events).toEqual([{ kind: "result", isError: false, stopReason: "end_turn" }]);
    expect(s.alive).toBe(true);
  });

  it("an exit once cmux's Claude is up is the run's, with no keeper", async () => {
    const cmux = handSession();
    let fellBack = false;
    const s = withKeeperFallback(cmux.session, () => {
      fellBack = true;
      return handSession().session;
    });
    const events: SessionEvent[] = [];
    s.on((e) => events.push(e));
    cmux.up();
    await s.ready;
    cmux.emit({ kind: "exit", code: null, signal: null, reason: CMUX_ENDED });
    expect(fellBack).toBe(false);
    expect(events).toMatchObject([{ kind: "exit", reason: CMUX_ENDED }]);
  });

  it("says when cmux's prompt took a line, and an early line only once the keeper took it (#2342)", async () => {
    const settled = (p: Promise<boolean> | undefined) => {
      const seen: { ok: boolean | null } = { ok: null };
      void p?.then((ok) => {
        seen.ok = ok;
      });
      return seen;
    };
    const failStart = (h: ReturnType<typeof handSession>) =>
      h.emit({
        kind: "exit",
        code: null,
        signal: null,
        reason: CMUX_START_FAILED,
        startFailed: true,
      });
    const cmux = handSession();
    const taken: ((ok: boolean) => void)[] = [];
    cmux.session.send = (t) => {
      cmux.sent.push(t);
      return new Promise<boolean>((r) => taken.push(r));
    };
    const keeperTaken: ((ok: boolean) => void)[] = [];
    const keeper = handSession();
    keeper.session.send = (t) => {
      keeper.sent.push(t);
      return new Promise<boolean>((r) => keeperTaken.push(r));
    };
    const s = withKeeperFallback(cmux.session, () => keeper.session);
    const early = s.send("the brief");
    expect(early).toBeInstanceOf(Promise);
    const first = settled(early ?? undefined);
    failStart(cmux);
    taken[0]?.(false); // the failed start drops its queue
    await new Promise((r) => setTimeout(r, 10));
    expect(keeper.sent).toEqual(["the brief"]);
    expect(first.ok).toBeNull(); // the keeper has not taken it yet
    keeperTaken[0]?.(true);
    expect(await early).toBe(true);

    // the keeper drops the early line: not taken
    const cmux2 = handSession();
    cmux2.session.send = () => new Promise<boolean>(() => {});
    const keeper2 = handSession();
    keeper2.session.send = () => new Promise<boolean>((r) => keeperTaken.push(r));
    const s2keep = withKeeperFallback(cmux2.session, () => keeper2.session);
    const dropped = s2keep.send("the brief");
    failStart(cmux2);
    keeperTaken[1]?.(false);
    expect(await dropped).toBe(false);

    // the keeper refuses the early line outright: not taken
    const cmux3 = handSession();
    cmux3.session.send = () => new Promise<boolean>(() => {});
    const keeper3 = handSession();
    keeper3.session.send = () => {
      throw new Error("session ended");
    };
    const s3 = withKeeperFallback(cmux3.session, () => keeper3.session);
    const refused = s3.send("the brief");
    failStart(cmux3);
    expect(await refused).toBe(false);

    // no keeper starts: not taken
    const cmux4 = handSession();
    cmux4.session.send = () => new Promise<boolean>(() => {});
    const s4 = withKeeperFallback(cmux4.session, () => {
      throw new Error("no keeper");
    });
    const lost = s4.send("the brief");
    failStart(cmux4);
    expect(await lost).toBe(false);

    const up = handSession();
    up.session.send = (t) => {
      up.sent.push(t);
      return new Promise<boolean>((r) => taken.push(r));
    };
    const s2 = withKeeperFallback(up.session, () => handSession().session);
    up.up();
    await s2.ready;
    const line = s2.send("next");
    taken[1]?.(false);
    expect(await line).toBe(false);
  });

  it("a keeper that will not start ends the run with both reasons", async () => {
    const cmux = handSession();
    const s = withKeeperFallback(cmux.session, () => {
      throw new Error("no keeper");
    });
    const events: SessionEvent[] = [];
    s.on((e) => events.push(e));
    cmux.emit({
      kind: "exit",
      code: null,
      signal: null,
      reason: CMUX_START_FAILED,
      startFailed: true,
    });
    await s.ready;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "exit" });
    expect(events[0]).not.toHaveProperty("startFailed");
    expect((events[0] as { reason: string }).reason).toContain("no keeper");
  });
});

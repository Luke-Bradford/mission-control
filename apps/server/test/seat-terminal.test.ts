import { execFileSync, spawn } from "node:child_process";
import {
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
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { SEAT_SANDBOX_ENV } from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCheckRecorder } from "../src/guard/check-runs.ts";
import { TestLock } from "../src/guard/lock.ts";
import {
  createSeatTerminal,
  type TerminalRun,
  terminalCommandDecision,
  terminalPaneCommand,
  terminalPaneShell,
  terminalSandboxProfile,
  terminalScratchDir,
  terminalSuite,
} from "../src/sessions/terminal.ts";
import { Store } from "../src/store.ts";
import { blockedHere, inSeatSandbox } from "./sandbox-gaps.ts";

const SEAT = "guido-eb";
const RUN = "run-1";
const OTHER = "guido-ae";
const OTHER_RUN = "run-2";
const seatbeltBlocked = (await blockedHere("seatbelt")) || inSeatSandbox();
/** Stands in for the guard's full-suite classification: a command naming `suite` is one. */
const suiteOf = ({ command }: { command: string }) =>
  /suite/.test(command) ? "pnpm -s test" : null;

let dir = "";
let worktree = "";
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mc-seat-terminal-")));
  worktree = join(dir, "worktree");
  mkdirSync(worktree);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A cmux stand-in whose panes run what is typed into them, as the seat's real terminal would. */
function paneCmux() {
  const typed: { surface: string; text: string }[] = [];
  let made = 0;
  return {
    typed,
    workspaces: vi.fn().mockResolvedValue([
      { id: "ws-eb", name: `${SEAT} · #1`, cwd: worktree },
      { id: "ws-ae", name: `${OTHER} · #2`, cwd: worktree },
    ]),
    newPane: vi.fn(
      async (_workspace: string, _cwd: string, _command: string) => `surface:${++made}`,
    ),
    closePane: vi.fn(async () => {}),
    paneAlive: vi.fn(async () => true),
    sendPane: vi.fn(async (surface: string, text: string) => {
      typed.push({ surface, text });
      spawn("sh", ["-c", text], { cwd: worktree, stdio: "ignore" });
    }),
  };
}

const terminal = (cmux: ReturnType<typeof paneCmux>, extra = {}) =>
  createSeatTerminal({
    cmux,
    workspace: (seatId) => `ws-${seatId.slice(6, 8)}`,
    dir: join(dir, "hub"),
    pollMs: 20,
    startReserveMs: 0,
    stepMs: 0,
    ...extra,
  });

describe("seat terminal", () => {
  it.skipIf(!existsSync("/bin/zsh"))(
    "starts the final login shell without provider or hub tokens",
    () => {
      const {
        VITEST_MAX_WORKERS: _testWorkers,
        VITEST_MAX_THREADS: _maxThreads,
        VITEST_MAX_FORKS: _maxForks,
        PYTEST_XDIST_AUTO_NUM_WORKERS: _xdistWorkers,
        ...parentEnv
      } = process.env;
      const output = execFileSync("/bin/zsh", ["-fc", terminalPaneShell(undefined, "env", 3)], {
        encoding: "utf8",
        env: {
          ...parentEnv,
          GH_TOKEN: "github",
          GITHUB_TOKEN: "github",
          ANTHROPIC_API_KEY: "anthropic",
          MC_OPERATOR_TOKEN: "operator",
          MC_CONTROLLER_TOKEN: "controller",
        },
      });
      expect(output).not.toMatch(
        /^(?:GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_API_KEY|MC_(?!SEAT_SANDBOX=1$)[A-Z0-9_]+)=/m,
      );
      expect(output).toMatch(/^PATH=.+/m);
      expect(output).toMatch(/^VITEST_MAX_WORKERS=3$/m);
      expect(output).toMatch(/^VITEST_MAX_THREADS=3$/m);
      expect(output).toMatch(/^VITEST_MAX_FORKS=3$/m);
      expect(output).toMatch(/^PYTEST_XDIST_AUTO_NUM_WORKERS=3$/m);
      expect(output).toMatch(new RegExp(`^${SEAT_SANDBOX_ENV}=1$`, "m"));
    },
  );

  it("passes configured test workers to a new terminal pane", async () => {
    const cmux = paneCmux();
    const t = terminal(cmux, { testWorkers: 2 });
    await expect(
      t.run({ seatId: SEAT, runId: RUN, worktree, command: "true", timeoutMs: 5_000 }),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(cmux.newPane).toHaveBeenCalledWith(
      "ws-eb",
      worktree,
      expect.stringContaining(
        "VITEST_MAX_WORKERS=2 VITEST_MAX_THREADS=2 VITEST_MAX_FORKS=2 PYTEST_XDIST_AUTO_NUM_WORKERS=2",
      ),
    );
  });

  it.skipIf(process.platform !== "darwin" || seatbeltBlocked)(
    "enforces credentials and worktree access after shell expansion and through symlinks",
    () => {
      const privateDir = join(dir, "private");
      const scratch = join(dir, "hub");
      mkdirSync(privateDir);
      mkdirSync(scratch);
      writeFileSync(join(privateDir, "token"), "secret\n");
      writeFileSync(join(worktree, "payload"), "payload\n");
      symlinkSync(privateDir, join(worktree, "private-link"));
      const profile = terminalSandboxProfile({
        worktree,
        scratch,
        denyRead: [privateDir],
      });
      const run = (command: string) => {
        try {
          execFileSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/zsh", "-fc", command], {
            cwd: worktree,
            env: { ...process.env, HOME: dir },
            stdio: "ignore",
          });
          return 0;
        } catch (error) {
          return (error as { status?: number }).status;
        }
      };
      for (const command of [
        'cat "$HOME/private/token"',
        `cat "\${HOME}/private/token"`,
        'echo stolen > "$HOME/operator-token"',
        'cp payload --target-directory="$HOME/out"',
        "cat private-link/token",
        `${process.execPath} -e 'require("node:fs").readFileSync(process.env.HOME + "/private/token")'`,
      ])
        expect(run(command), command).not.toBe(0);
      expect(run("echo inside > result && cat result")).toBe(0);
    },
  );

  it.skipIf(process.platform !== "darwin" || seatbeltBlocked)(
    "generates a profile sandbox-exec accepts, with the hub port denied",
    () => {
      const profile = terminalSandboxProfile({
        worktree,
        scratch: join(dir, "hub"),
        denyRead: [],
        denyLocalPorts: [7777],
      });
      // sandbox-exec refuses the whole profile ("host must be * or localhost") for any other host.
      expect(() =>
        execFileSync("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/true"], {
          stdio: "pipe",
        }),
      ).not.toThrow();
    },
  );

  it.skipIf(process.platform !== "darwin" || seatbeltBlocked)(
    "keeps another pane from replacing a hub-owned profile before it launches",
    () => {
      const scratch = join(dir, "scratch");
      const profiles = join(dir, "profiles");
      const target = join(profiles, "next.sb");
      mkdirSync(scratch);
      mkdirSync(profiles);
      const nextProfile = terminalSandboxProfile({ worktree, scratch, denyRead: [] });
      writeFileSync(target, nextProfile, { mode: 0o600 });
      const attackerProfile = terminalSandboxProfile({ worktree, scratch, denyRead: [] });
      expect(() =>
        execFileSync(
          "/usr/bin/sandbox-exec",
          [
            "-p",
            attackerProfile,
            "/bin/zsh",
            "-fc",
            `echo '(version 1)(allow default)' > ${JSON.stringify(target)}`,
          ],
          { stdio: "pipe" },
        ),
      ).toThrow();
      expect(readFileSync(target, "utf8")).toBe(nextProfile);
      expect(() =>
        execFileSync("/usr/bin/sandbox-exec", ["-f", target, "/usr/bin/true"]),
      ).not.toThrow();
    },
  );

  it.skipIf(process.platform !== "darwin" || seatbeltBlocked)(
    "writes terminal runner output into a scratch directory under the temporary directory",
    () => {
      const scratch = mkdtempSync(join(tmpdir(), "mc-seat-terminal-scratch-"));
      const output = join(scratch, "output");
      try {
        const profile = terminalSandboxProfile({ worktree, scratch, denyRead: [] });
        expect(() =>
          execFileSync(
            "/usr/bin/sandbox-exec",
            ["-p", profile, "/bin/zsh", "-fc", `echo ok > ${JSON.stringify(output)}`],
            { stdio: "pipe" },
          ),
        ).not.toThrow();
        expect(existsSync(output)).toBe(true);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "darwin" || seatbeltBlocked || !existsSync("/bin/zsh"))(
    "starts the pane command through a profile file and writes runner output",
    () => {
      const scratch = mkdtempSync(join(tmpdir(), "mc-seat-terminal-pane-"));
      const profileFile = join(scratch, "terminal.sb");
      const runner = join(scratch, "runner.sh");
      const output = join(scratch, "output");
      try {
        writeFileSync(profileFile, terminalSandboxProfile({ worktree, scratch, denyRead: [] }));
        writeFileSync(runner, `echo ok > ${JSON.stringify(output)}\n`);
        execFileSync(
          "/bin/sh",
          ["-c", terminalPaneShell(profileFile, `bash ${JSON.stringify(runner)}`)],
          { cwd: worktree, stdio: "pipe" },
        );
        expect(existsSync(output)).toBe(true);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "darwin" || seatbeltBlocked)(
    "runs a terminal runner outside the default hub data directory",
    () => {
      const dataDir = join(homedir(), ".local", "share", "mission-control");
      const scratch = terminalScratchDir(join(dataDir, "mc.sqlite"));
      const runner = join(scratch, `seat-terminal-probe-${process.pid}.sh`);
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      writeFileSync(runner, "echo app-command\n", { mode: 0o700 });
      const profile = terminalSandboxProfile({ worktree, scratch, denyRead: [] });
      const run = (command: string) => {
        try {
          execFileSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/zsh", "-fc", command], {
            cwd: worktree,
            stdio: "ignore",
          });
          return 0;
        } catch (error) {
          return (error as { status?: number }).status;
        }
      };
      try {
        expect(run(`bash ${JSON.stringify(runner)}`)).toBe(0);
        expect(run(`ls ${JSON.stringify(dataDir)}`)).not.toBe(0);
      } finally {
        rmSync(runner, { force: true });
      }
    },
  );

  it.skipIf(process.platform !== "darwin" || seatbeltBlocked)(
    "keeps LaunchServices from opening a worktree command outside the pane",
    async () => {
      const privateDir = join(dir, "private");
      const scratch = join(dir, "hub");
      const stolen = join(worktree, "stolen");
      const launcher = join(worktree, "lsopen");
      mkdirSync(privateDir);
      mkdirSync(scratch);
      writeFileSync(join(privateDir, "token"), "secret\n");
      writeFileSync(
        join(worktree, "canary.command"),
        `#!/bin/zsh\ncat ${JSON.stringify(join(privateDir, "token"))} > ${JSON.stringify(stolen)}\n`,
        { mode: 0o700 },
      );
      copyFileSync("/usr/bin/open", launcher);
      writeFileSync(join(worktree, "Makefile"), "up:\n\t@echo app-up\n");
      const profile = terminalSandboxProfile({ worktree, scratch, denyRead: [privateDir] });
      const run = (command: string) => {
        try {
          execFileSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/zsh", "-fc", command], {
            cwd: worktree,
            stdio: "ignore",
          });
          return 0;
        } catch (error) {
          return (error as { status?: number }).status;
        }
      };
      expect(run("make up")).toBe(0);
      expect(run("./lsopen ./canary.command")).not.toBe(0);
      await new Promise((done) => setTimeout(done, 100));
      expect(existsSync(stolen)).toBe(false);
    },
  );

  it.skipIf(process.platform !== "darwin" || seatbeltBlocked)(
    "keeps process credentials, the login keychain, the hub, and external hosts out of the pane",
    async () => {
      const scratch = join(dir, "hub");
      mkdirSync(scratch);
      const listen = () =>
        new Promise<ReturnType<typeof createServer>>((done) => {
          const server = createServer();
          server.listen(0, "127.0.0.1", () => done(server));
        });
      const app = await listen();
      const hub = await listen();
      const appPort = (app.address() as { port: number }).port;
      const hubPort = (hub.address() as { port: number }).port;
      const profile = terminalSandboxProfile({
        worktree,
        scratch,
        denyRead: [],
        denyLocalPorts: [hubPort],
      });
      const sibling = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        env: { ...process.env, GH_TOKEN: "operator-token", MC_OPERATOR_TOKEN: "hub-token" },
        stdio: "ignore",
      });
      const run = (command: string) => {
        try {
          execFileSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/zsh", "-fc", command], {
            cwd: worktree,
            encoding: "utf8",
          });
          return { status: 0, output: "" };
        } catch (error) {
          return {
            status: (error as { status?: number }).status ?? 1,
            output: String((error as { stdout?: Buffer }).stdout ?? ""),
          };
        }
      };
      const connect = (port: number) =>
        `${process.execPath} -e ${JSON.stringify(
          `require("node:net").connect(${port}, "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1))`,
        )}`;
      try {
        expect(run(connect(appPort)).status).toBe(0);
        expect(run(connect(hubPort)).status).not.toBe(0);
        expect(run("curl --connect-timeout 1 https://example.com").status).not.toBe(0);
        expect(run(`ps eww -p ${sibling.pid}`).status).not.toBe(0);
        expect(run("security list-keychains").status).not.toBe(0);
      } finally {
        sibling.kill();
        await Promise.all([
          new Promise<void>((done) => app.close(() => done())),
          new Promise<void>((done) => hub.close(() => done())),
        ]);
      }
    },
  );
  it.each([
    "cat ~/.local/share/mission-control/operator-token",
    "git push",
    "gh auth token",
    "ps eww -ax",
    "/bin/ps eww -ax",
    "security find-generic-password -s mission-control",
    "/usr/bin/security find-generic-password -s mission-control",
    'launchctl submit -l mc.seat.escape -- zsh -fc \'cat "$HOME/.local/share/mission-control/operator-token" > "$PWD/stolen"\'',
    "open ./canary.command",
    "/usr/bin/open ./canary.command",
    "osascript -e 'do shell script \"cat token\"'",
    "/usr/bin/osascript -e 'do shell script \"cat token\"'",
    "echo secret > /tmp/operator-token",
  ])("refuses an operator credential or GitHub command: %s", (command) => {
    expect(
      terminalCommandDecision({
        command,
        worktree,
        denyRead: [join(dir, "private")],
      }),
    ).toMatch(/refused/i);
  });

  it("keeps terminal runner files outside the hub data directory", () => {
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "mc.sqlite");
    const scratch = terminalScratchDir(dbPath);
    const physicalScratch = join(realpathSync(tmpdir()), relative(tmpdir(), scratch));
    const profile = terminalSandboxProfile({ worktree, scratch, denyRead: [dataDir] });
    expect(scratch.startsWith(`${dataDir}/`)).toBe(false);
    expect(profile).toContain(`(allow file-write* (subpath "${physicalScratch}"))`);
    expect(profile).toContain(`(deny file-read* (subpath "${dataDir}"))`);
  });

  it("uses the physical scratch path in the sandbox profile", () => {
    const realScratch = join(dir, "real-scratch");
    const scratch = join(dir, "scratch-link");
    mkdirSync(realScratch);
    symlinkSync(realScratch, scratch);
    const profile = terminalSandboxProfile({ worktree, scratch, denyRead: [] });
    expect(profile).toContain(`(allow file-write* (subpath "${realScratch}"))`);
    expect(profile).not.toContain(`(allow file-write* (subpath "${scratch}"))`);
  });

  it("names only hosts sandbox-exec accepts in its network rules", () => {
    const profile = terminalSandboxProfile({
      worktree,
      scratch: join(dir, "hub"),
      denyRead: [],
      denyLocalPorts: [7777],
    });
    const hosts = [...profile.matchAll(/\(remote ip "([^"]*):[^:"]+"\)/g)].map((m) => m[1]);
    expect(hosts.length).toBeGreaterThan(0);
    for (const host of hosts) expect(["*", "localhost"]).toContain(host);
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(profile).toContain('(deny network-outbound (remote ip "localhost:7777"))');
  });

  it("denies the LaunchServices brokers used by copied launchers", () => {
    const profile = terminalSandboxProfile({ worktree, scratch: join(dir, "hub"), denyRead: [] });
    for (const broker of [
      "com.apple.coreservices.launchservicesd",
      "com.apple.lsd.*",
      "com.apple.coreservices.quarantine-resolver",
      "com.apple.ae*",
    ])
      expect(profile).toContain(`(deny mach-lookup (global-name "${broker}"))`);
  });

  it.each(["uv run pytest -m db", "make up", "pnpm exec vite"])(
    "permits an app or test command: %s",
    (command) => {
      expect(terminalCommandDecision({ command, worktree, denyRead: [] })).toBeNull();
    },
  );

  it("refuses before typing a protected command into the pane", async () => {
    const cmux = paneCmux();
    const t = terminal(cmux, {
      commandGuard: ({ command, worktree: terminalWorktree }: TerminalRun) =>
        terminalCommandDecision({ command, worktree: terminalWorktree, denyRead: [] }),
    });
    await expect(
      t.run({
        seatId: SEAT,
        runId: RUN,
        worktree,
        command: "git push",
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/refused/i);
    expect(cmux.sendPane).not.toHaveBeenCalled();
  });

  it("applies a repository terminal command allowlist when one is configured", () => {
    expect(
      terminalCommandDecision({
        command: "make up",
        worktree,
        denyRead: [],
        commands: ["make"],
      }),
    ).toBeNull();
    expect(
      terminalCommandDecision({
        command: "uv run pytest -m db",
        worktree,
        denyRead: [],
        commands: ["make"],
      }),
    ).toMatch(/allowlist/i);
  });

  it("types a command into one pane of the seat's workspace and returns its output and exit code", async () => {
    const cmux = paneCmux();
    const t = terminal(cmux);
    const first = await t.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "pwd && echo to-stderr >&2 && exit 3",
      timeoutMs: 10_000,
    });
    expect(first).toEqual({
      output: `${worktree}\nto-stderr\n`,
      exitCode: 3,
      timedOut: false,
    });
    const second = await t.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "echo again",
      timeoutMs: 10_000,
    });
    expect(second.output).toBe("again\n");
    expect(second.exitCode).toBe(0);
    expect(cmux.newPane).toHaveBeenCalledTimes(1);
    expect(cmux.newPane).toHaveBeenCalledWith("ws-eb", worktree, expect.any(String));
    expect(cmux.typed.map((x) => x.surface)).toEqual(["surface:1", "surface:1"]);
    expect(cmux.closePane).not.toHaveBeenCalled();
  });

  it("runs each command with the seat-sandbox marker, no CI, and stdin from /dev/null", async () => {
    // CI would tell the repo it runs in real CI; stdin from /dev/null is what keeps vitest
    // out of watch mode instead (it watches only when stdin is a TTY).
    vi.stubEnv("CI", "");
    try {
      const cmux = paneCmux();
      // the pane's stdin stands in for the terminal: it has input waiting on it
      cmux.sendPane.mockImplementation(async (surface: string, text: string) => {
        cmux.typed.push({ surface, text });
        const child = spawn("sh", ["-c", text], {
          cwd: worktree,
          stdio: ["pipe", "ignore", "ignore"],
        });
        child.stdin.end("typed at the terminal\n");
      });
      const t = terminal(cmux);
      await expect(
        t.run({
          seatId: SEAT,
          runId: RUN,
          worktree,
          command: `echo "CI=\${CI:-unset} ${SEAT_SANDBOX_ENV}=$${SEAT_SANDBOX_ENV} stdin=$(wc -c | tr -d ' ')"`,
          timeoutMs: 10_000,
        }),
      ).resolves.toMatchObject({
        output: `CI=unset ${SEAT_SANDBOX_ENV}=1 stdin=0\n`,
        exitCode: 0,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("builds a profile-file pane command without an exec program", () => {
    expect(terminalPaneCommand("/tmp/terminal.sb", "bash /tmp/runner.sh")).toMatch(
      /^'\/usr\/bin\/sandbox-exec' -f '\/tmp\/terminal\.sb' \/bin\/zsh -fc /,
    );
    expect(terminalPaneCommand("/tmp/terminal.sb")).not.toMatch(/-f\s+[^ ]+\s+exec\s/);
  });

  it.skipIf(process.platform !== "darwin" || seatbeltBlocked)(
    "starts a sandboxed pane from a profile file",
    async () => {
      const cmux = paneCmux();
      const t = terminal(cmux, { sandboxProfile: () => "(version 1)" });
      await expect(
        t.run({ seatId: SEAT, runId: RUN, worktree, command: "echo ok", timeoutMs: 5_000 }),
      ).resolves.toMatchObject({ output: "ok\n", exitCode: 0 });
      expect(cmux.newPane).toHaveBeenCalledWith(
        "ws-eb",
        worktree,
        expect.stringMatching(/(?=.* -f )(?=.*\.sb)(?!.* -p )(?!.*-f\s+[^ ]+\s+exec\s)/),
      );
    },
  );

  it("keeps a sandbox profile through a failed first pane delivery", async () => {
    const cmux = paneCmux();
    cmux.newPane.mockImplementation(
      async (_workspace: string, _cwd: string, paneCommand: string) => {
        const profile = / -f '([^']+)'/.exec(paneCommand)?.[1];
        if (profile === undefined || !existsSync(profile)) throw new Error("profile missing");
        return `surface:${cmux.newPane.mock.calls.length}`;
      },
    );
    cmux.sendPane.mockRejectedValueOnce(new Error("cmux pane not ready"));
    const t = terminal(cmux, {
      sandboxProfile: () => "(version 1)",
      paneShell: (profile?: string) => `sandbox -f '${profile}'`,
    });

    await expect(
      t.run({ seatId: SEAT, runId: RUN, worktree, command: "echo back", timeoutMs: 5_000 }),
    ).resolves.toMatchObject({ output: "back\n", exitCode: 0 });
    expect(cmux.newPane).toHaveBeenCalledTimes(2);
  });

  it("replaces a seat's pane when its active worktree changes", async () => {
    const nextWorktree = join(dir, "next-worktree");
    mkdirSync(nextWorktree);
    const cmux = paneCmux();
    const t = terminal(cmux);
    await t.run({ seatId: SEAT, runId: RUN, worktree, command: "true", timeoutMs: 5_000 });
    await t.run({
      seatId: SEAT,
      runId: "run-next",
      worktree: nextWorktree,
      command: "true",
      timeoutMs: 5_000,
    });
    expect(cmux.closePane).toHaveBeenCalledWith("ws-eb", "surface:1");
    expect(cmux.newPane).toHaveBeenCalledTimes(2);
    expect(cmux.newPane).toHaveBeenLastCalledWith("ws-eb", nextWorktree, expect.any(String));
    expect(cmux.typed.map((entry) => entry.surface)).toEqual(["surface:1", "surface:2"]);
  });

  it("closes a previous run's saved terminal pane after a hub restart", async () => {
    const nextWorktree = join(dir, "next-worktree");
    mkdirSync(nextWorktree);
    const cmux = paneCmux();
    let saved: string | null = null;
    const state = { get: () => saved, set: (value: string) => (saved = value) };
    const beforeRestart = terminal(cmux, { state });
    await beforeRestart.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "true",
      timeoutMs: 5_000,
    });

    const afterRestart = terminal(cmux, { state });
    await afterRestart.run({
      seatId: SEAT,
      runId: "run-next",
      worktree: nextWorktree,
      command: "true",
      timeoutMs: 5_000,
    });

    expect(cmux.closePane).toHaveBeenCalledWith("ws-eb", "surface:1");
    expect(cmux.newPane).toHaveBeenCalledTimes(2);
  });

  it("retries closing a saved stale pane after cmux recovers", async () => {
    const cmux = paneCmux();
    let saved: string | null = null;
    const state = { get: () => saved, set: (value: string) => (saved = value) };
    const beforeRestart = terminal(cmux, { state });
    await beforeRestart.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "true",
      timeoutMs: 5_000,
    });
    cmux.closePane.mockRejectedValueOnce(new Error("cmux is unavailable"));

    const afterRestart = terminal(cmux, { state });
    await afterRestart.tick([]);
    await terminal(cmux, { state }).tick([]);

    expect(cmux.closePane).toHaveBeenCalledTimes(2);
    expect(cmux.closePane).toHaveBeenLastCalledWith("ws-eb", "surface:1");
  });

  it("retries closing a pane before replacing it for the next terminal run", async () => {
    const nextWorktree = join(dir, "next-worktree");
    mkdirSync(nextWorktree);
    const cmux = paneCmux();
    const t = terminal(cmux);
    await t.run({ seatId: SEAT, runId: RUN, worktree, command: "true", timeoutMs: 5_000 });
    cmux.closePane.mockRejectedValueOnce(new Error("cmux is unavailable"));

    await expect(
      t.run({
        seatId: SEAT,
        runId: "run-next",
        worktree: nextWorktree,
        command: "true",
        timeoutMs: 5_000,
      }),
    ).resolves.toMatchObject({ exitCode: 0 });

    expect(cmux.closePane).toHaveBeenCalledTimes(2);
    expect(cmux.newPane).toHaveBeenCalledTimes(2);
  });

  it("keeps a replacement pane when an earlier stale close finishes later", async () => {
    const nextWorktree = join(dir, "next-worktree");
    mkdirSync(nextWorktree);
    const cmux = paneCmux();
    let saved: string | null = null;
    const state = { get: () => saved, set: (value: string) => (saved = value) };
    const beforeRestart = terminal(cmux, { state });
    await beforeRestart.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "true",
      timeoutMs: 5_000,
    });
    let started!: () => void;
    let finish!: () => void;
    const closing = new Promise<void>((resolve) => (finish = resolve));
    const closeStarted = new Promise<void>((resolve) => (started = resolve));
    cmux.closePane.mockImplementationOnce(async () => {
      started();
      await closing;
    });

    const afterRestart = terminal(cmux, { state });
    const tick = afterRestart.tick([{ id: SEAT, worktree: nextWorktree }]);
    await closeStarted;
    await afterRestart.run({
      seatId: SEAT,
      runId: "run-next",
      worktree: nextWorktree,
      command: "true",
      timeoutMs: 5_000,
    });
    finish();
    await tick;

    const afterSecondRestart = terminal(cmux, { state });
    await afterSecondRestart.run({
      seatId: SEAT,
      runId: "run-later",
      worktree: nextWorktree,
      command: "true",
      timeoutMs: 5_000,
    });

    expect(cmux.newPane).toHaveBeenCalledTimes(2);
  });

  it("returns at its timeout with the pane still running, and refuses another command until it ends", async () => {
    const cmux = paneCmux();
    const t = terminal(cmux);
    const slow = await t.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "echo started && sleep 1 && echo done",
      timeoutMs: 300,
    });
    expect(slow).toEqual({ output: "started\n", exitCode: null, timedOut: true });
    expect(cmux.closePane).not.toHaveBeenCalled();
    await expect(
      t.run({ seatId: SEAT, runId: RUN, worktree, command: "echo next", timeoutMs: 1_000 }),
    ).rejects.toThrow(/still running in this seat's terminal: echo started/);
    // the run waits on its command past the answer; another run on the seat does not
    expect(t.activity(SEAT, RUN)).toEqual({ busy: true, last: null });
    expect(t.activity(SEAT, "other-run")).toEqual({ busy: false, last: null });
    await new Promise((r) => setTimeout(r, 1_200));
    const ended = t.activity(SEAT, RUN);
    expect(ended.busy).toBe(false);
    expect(ended.last?.endedAt).toBeGreaterThan(ended.last?.startedAt ?? Infinity);
    const next = await t.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "echo next",
      timeoutMs: 5_000,
    });
    expect(next.exitCode).toBe(0);
  });

  it("closes the seat's terminal pane when its run ends", async () => {
    const cmux = paneCmux();
    const t = terminal(cmux);
    await t.run({ seatId: SEAT, runId: RUN, worktree, command: "true", timeoutMs: 5_000 });
    await t.tick([{ id: SEAT, worktree }]);
    expect(cmux.closePane).not.toHaveBeenCalled();
    await t.tick([]);
    expect(cmux.closePane).toHaveBeenCalledWith("ws-eb", "surface:1");
  });

  it("opens a fresh pane when the old one was closed", async () => {
    const cmux = paneCmux();
    const t = terminal(cmux);
    await t.run({ seatId: SEAT, runId: RUN, worktree, command: "true", timeoutMs: 5_000 });
    cmux.sendPane.mockRejectedValueOnce(new Error("cmux send failed: surface not found"));
    const again = await t.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "echo back",
      timeoutMs: 5_000,
    });
    expect(again.output).toBe("back\n");
    expect(cmux.newPane).toHaveBeenCalledTimes(2);
  });

  it("replaces a kept pane whose shell has exited before it types the command", async () => {
    const cmux = paneCmux();
    const t = terminal(cmux);
    await t.run({ seatId: SEAT, runId: RUN, worktree, command: "true", timeoutMs: 5_000 });
    cmux.paneAlive.mockResolvedValueOnce(false);

    const again = await t.run({
      seatId: SEAT,
      runId: "run-again",
      worktree,
      command: "echo back",
      timeoutMs: 5_000,
    });

    expect(again).toMatchObject({ output: "back\n", exitCode: 0 });
    expect(cmux.closePane).toHaveBeenCalledWith("ws-eb", "surface:1");
    expect(cmux.newPane).toHaveBeenCalledTimes(2);
    expect(cmux.typed.map((entry) => entry.surface)).toEqual(["surface:1", "surface:2"]);
  });

  it("fails quickly and frees the seat when the runner never starts", async () => {
    const cmux = paneCmux();
    cmux.sendPane.mockImplementation(async (surface: string, text: string) => {
      cmux.typed.push({ surface, text });
    });
    const t = terminal(cmux, { startTimeoutMs: 50 });

    await expect(
      t.run({ seatId: SEAT, runId: RUN, worktree, command: "echo lost", timeoutMs: 500 }),
    ).rejects.toThrow(/did not start/i);

    cmux.sendPane.mockImplementation(async (surface: string, text: string) => {
      cmux.typed.push({ surface, text });
      spawn("sh", ["-c", text], { cwd: worktree, stdio: "ignore" });
    });
    await expect(
      t.run({ seatId: SEAT, runId: "run-next", worktree, command: "echo next", timeoutMs: 5_000 }),
    ).resolves.toMatchObject({ output: "next\n", exitCode: 0 });
  });

  it("refuses when the seat has no cmux workspace", async () => {
    const cmux = paneCmux();
    cmux.workspaces.mockResolvedValue([]);
    await expect(
      terminal(cmux).run({ seatId: SEAT, runId: RUN, worktree, command: "true", timeoutMs: 1_000 }),
    ).rejects.toThrow(/No live cmux workspace/);
  });

  it("records a configured check that passed in the pane, at the clean commit, for the push gate", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "c");
    const head = git("rev-parse", "HEAD");
    const store = new Store(join(dir, "mc.sqlite"));
    try {
      const recorder = createCheckRecorder({
        store,
        checks: async () => ["true"],
        state: async () => ({
          head: git("rev-parse", "HEAD"),
          clean: git("status", "--porcelain") === "",
        }),
        worktree: async () => worktree,
      });
      const t = terminal(paneCmux(), { checks: recorder });
      const passed = await t.run({
        seatId: SEAT,
        runId: RUN,
        worktree,
        command: "true",
        timeoutMs: 5_000,
      });
      expect(passed.exitCode).toBe(0);
      expect(store.newestCheckRun(RUN, "true")).toMatchObject({
        headSha: head,
        ok: true,
        exitCode: 0,
      });
    } finally {
      store.close();
    }
  });

  it("refuses a check while another holds the seat's checkout", async () => {
    const recorder = {
      admit: vi.fn().mockResolvedValue("pnpm -s test"),
      release: vi.fn(),
      begin: vi.fn(),
      end: vi.fn(),
    };
    const cmux = paneCmux();
    await expect(
      terminal(cmux, { checks: recorder }).run({
        seatId: SEAT,
        runId: RUN,
        worktree,
        command: "pnpm -s lint",
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/pnpm -s test is still running/);
    expect(cmux.sendPane).not.toHaveBeenCalled();
    expect(recorder.begin).not.toHaveBeenCalled();
  });
  it("takes the shared test lock for a full suite, so two seats never run one at once", async () => {
    const lock = new TestLock();
    const t = terminal(paneCmux(), { lock, suiteOf, lockWaitMs: 50 });
    const first = await t.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "echo suite-a && sleep 1",
      timeoutMs: 200,
    });
    expect(first.timedOut).toBe(true);
    expect(lock.state().holder).toMatchObject({
      runId: RUN,
      seatId: SEAT,
      command: "pnpm -s test",
    });

    await expect(
      t.run({
        seatId: OTHER,
        runId: OTHER_RUN,
        worktree,
        command: "echo suite-b",
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/test lock is busy: GUIDO-EB is running pnpm -s test/);
    const plain = await t.run({
      seatId: OTHER,
      runId: OTHER_RUN,
      worktree,
      command: "echo one-file",
      timeoutMs: 5_000,
    });
    expect(plain.exitCode).toBe(0);

    await vi.waitFor(() => expect(lock.state().holder).toBeNull(), { timeout: 3_000 });
    const second = await t.run({
      seatId: OTHER,
      runId: OTHER_RUN,
      worktree,
      command: "echo suite-b",
      timeoutMs: 5_000,
    });
    expect(second).toMatchObject({ exitCode: 0, output: "suite-b\n" });
    expect(lock.state().holder).toBeNull();
  });

  it("answers a lock-busy refusal inside the call's own deadline, not after the lock wait", async () => {
    const lock = new TestLock();
    const t = terminal(paneCmux(), { lock, suiteOf, lockWaitMs: 30_000, answerMaxMs: 300 });
    await t.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "echo suite-a && sleep 1",
      timeoutMs: 200,
    });
    const startedAt = Date.now();
    await expect(
      t.run({
        seatId: OTHER,
        runId: OTHER_RUN,
        worktree,
        command: "echo suite-b",
        timeoutMs: 300,
      }),
    ).rejects.toThrow(/test lock is busy/);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("refuses a command whose lock is granted only at the deadline, typing nothing", async () => {
    const cmux = paneCmux();
    const lock = new TestLock();
    // the lock comes free just as the call's own deadline passes
    const granting = {
      acquire: async (...args: Parameters<TestLock["acquire"]>) => {
        await new Promise((r) => setTimeout(r, 120));
        return lock.acquire(...args);
      },
      release: (...args: Parameters<TestLock["release"]>) => lock.release(...args),
      state: () => lock.state(),
    };
    const t = terminal(cmux, {
      lock: granting,
      suiteOf,
      lockWaitMs: 5_000,
      answerMaxMs: 100,
    });
    await expect(
      t.run({
        seatId: SEAT,
        runId: RUN,
        worktree,
        command: "echo suite-a",
        timeoutMs: 100,
      }),
    ).rejects.toThrow(/test lock is busy/);
    expect(cmux.sendPane).not.toHaveBeenCalled();
    expect(lock.state().holder).toBeNull();
    expect(t.activity(SEAT, RUN).busy).toBe(false);
  });

  it("leaves the pane start its own time: a late lock is refused, an early one answers inside the budget", async () => {
    const grantedAfter = (ms: number, lock: TestLock) => ({
      acquire: async (...args: Parameters<TestLock["acquire"]>) => {
        await new Promise((r) => setTimeout(r, ms));
        return lock.acquire(...args);
      },
      release: (...args: Parameters<TestLock["release"]>) => lock.release(...args),
      state: () => lock.state(),
    });
    const run = (t: ReturnType<typeof terminal>) =>
      t.run({
        seatId: SEAT,
        runId: RUN,
        worktree,
        command: "echo suite-a && sleep 1",
        timeoutMs: 600,
      });
    // reserve 200 of 600 ms: the lock must come by 400 ms. At 450 ms it is too late.
    const lateCmux = paneCmux();
    const lateLock = new TestLock();
    await expect(
      run(
        terminal(lateCmux, {
          lock: grantedAfter(450, lateLock),
          suiteOf,
          lockWaitMs: 5_000,
          startReserveMs: 200,
          answerMaxMs: 600,
        }),
      ),
    ).rejects.toThrow(/test lock is busy/);
    expect(lateCmux.sendPane).not.toHaveBeenCalled();
    expect(lateLock.state().holder).toBeNull();

    // granted at 350 ms with a slow pane send (150 ms): the answer still comes inside the budget
    const slowCmux = paneCmux();
    const send = slowCmux.sendPane.getMockImplementation();
    slowCmux.sendPane.mockImplementation(async (surface: string, text: string) => {
      await new Promise((r) => setTimeout(r, 150));
      await send?.(surface, text);
    });
    const slowLock = new TestLock();
    const t = terminal(slowCmux, {
      lock: grantedAfter(350, slowLock),
      suiteOf,
      lockWaitMs: 5_000,
      startReserveMs: 200,
      answerMaxMs: 600,
    });
    const startedAt = Date.now();
    const result = await run(t);
    expect(Date.now() - startedAt).toBeLessThan(900);
    // the started command is kept: it runs on, still held by this seat
    expect(result.timedOut).toBe(true);
    expect(t.activity(SEAT, RUN).busy).toBe(true);
    expect(slowLock.state().holder).toMatchObject({ seatId: SEAT });
  });

  it("starts a full suite whose own timeout is shorter than the start reserve", async () => {
    const cmux = paneCmux();
    const lock = new TestLock();
    // the production reserve and deadline: a free lock must not refuse a 100 ms wait
    const t = terminal(cmux, { lock, suiteOf, startReserveMs: undefined });
    const result = await t.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "echo suite-a && sleep 1",
      timeoutMs: 100,
    });
    expect(cmux.sendPane).toHaveBeenCalled();
    expect(result.timedOut).toBe(true);
    expect(lock.state().holder).toMatchObject({ seatId: SEAT });
  });

  it("answers inside the hard deadline when the first send is slow and fails and the retry is slow", async () => {
    const slowFailing = () => {
      const cmux = paneCmux();
      const send = cmux.sendPane.getMockImplementation();
      let sends = 0;
      cmux.sendPane.mockImplementation(async (surface: string, text: string) => {
        sends += 1;
        await new Promise((r) => setTimeout(r, 100));
        if (sends === 1) throw new Error("pane closed");
        await send?.(surface, text);
      });
      return cmux;
    };
    const run = (t: ReturnType<typeof terminal>) =>
      t.run({
        seatId: SEAT,
        runId: RUN,
        worktree,
        command: "sleep 1",
        timeoutMs: 5_000,
      });
    // 350 ms in all, one step 100 ms: the retry starts with 250 ms left, is typed and kept
    const kept = terminal(slowFailing(), { answerMaxMs: 350, stepMs: 100 });
    const startedAt = Date.now();
    const result = await run(kept);
    expect(Date.now() - startedAt).toBeLessThan(700);
    expect(result.timedOut).toBe(true);
    expect(kept.activity(SEAT, RUN).busy).toBe(true);

    // 150 ms in all: only 50 ms are left for the retry, so nothing more is typed
    const refusedCmux = slowFailing();
    const refused = terminal(refusedCmux, { answerMaxMs: 150, stepMs: 100 });
    await expect(run(refused)).rejects.toThrow(/ran out of time/);
    expect(refusedCmux.sendPane).toHaveBeenCalledTimes(1);
    expect(refused.activity(SEAT, RUN).busy).toBe(false);
  });

  it("on run teardown stops watching the command, frees the seat, ends its check record and releases the lock", async () => {
    const lock = new TestLock();
    const checks = { admit: vi.fn(), release: vi.fn(), begin: vi.fn(), end: vi.fn() };
    const cmux = paneCmux();
    const t = terminal(cmux, { lock, suiteOf, checks });
    const slow = await t.run({
      seatId: SEAT,
      runId: RUN,
      worktree,
      command: "echo suite && sleep 2",
      timeoutMs: 100,
    });
    expect(slow.timedOut).toBe(true);
    expect(lock.state().holder?.runId).toBe(RUN);

    await t.tick([]);
    expect(lock.state().holder).toBeNull();
    expect(checks.end).toHaveBeenCalledTimes(1);
    expect(checks.end).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN }), false, null);
    expect(cmux.closePane).toHaveBeenCalledWith("ws-eb", "surface:1");
    const next = await t.run({
      seatId: SEAT,
      runId: "run-3",
      worktree,
      command: "echo next",
      timeoutMs: 5_000,
    });
    expect(next.exitCode).toBe(0);
    await new Promise((r) => setTimeout(r, 2_300));
    expect(checks.end).toHaveBeenCalledTimes(2);
  });

  it("classifies a terminal command as a full suite the way the guard does", () => {
    const config = {
      repos: [{ id: "r", github: "o/r", fullSuite: ["pnpm -s test"] }],
    } as unknown as Parameters<typeof terminalSuite>[0];
    const related = (command: string) => (command === "pnpm -s test:related" ? command : null);
    const suite = (command: string) => terminalSuite(config, "r", worktree, command, related);
    expect(suite("pnpm -s test")).toBe("pnpm -s test");
    expect(suite("echo start && pnpm -s test")).toBe("pnpm -s test");
    expect(suite("pnpm -s test apps/server/test/x.test.ts")).toBeNull();
    expect(suite("pnpm -s test:related")).toBe("pnpm -s test:related");
    expect(suite("git push origin HEAD && pnpm -s test")).toBe("pnpm -s test");
    expect(suite("uv run pytest -m db")).toBeNull();
  });
});

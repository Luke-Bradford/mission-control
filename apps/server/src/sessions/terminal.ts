/**
 * A crew seat's terminal pane: one pane in the seat's own cmux workspace, opened in its worktree,
 * where the hub types the commands the seat's sandbox cannot run (the stack, migrations, database
 * tests). It runs as the operator, outside the seat sandbox. Each command's output and exit code
 * go to files the hub reads; the pane stays open for the operator to watch.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  CHECK_BASH_TIMEOUT_MS,
  guardDecision,
  type HubToolActivity,
  type HubToolSpan,
  LOCK_WAIT_MS,
  lockBusyText,
  SEAT_SANDBOX_ENV,
  seatCallSign,
  splitCommands,
} from "@mc/core";
import { type CcConfig, DEFAULT_TEST_WORKERS } from "../config.ts";
import type { CallKey, CheckRecorder } from "../guard/check-runs.ts";
import { crewGuardDecision } from "../guard/decision.ts";
import type { TestLock } from "../guard/lock.ts";
import { type Cmux, shellQuote } from "../runtime/cmux.ts";
import { seatWorkspace } from "./apps.ts";

/**
 * What the lock wait leaves of a call's answer budget for starting the pane: paneAlive, closing
 * a stale pane, the workspace lookup, newPane and sendPane (cmux's 20 s each) and the 30 s wait
 * for the runner's output file come to about 130 s.
 */
export const TERMINAL_START_RESERVE_MS = 150_000;
/** How long `terminal_run` waits by default before it answers with the output so far. */
export const TERMINAL_TIMEOUT_DEFAULT_MS = 9 * 60_000;
/**
 * The hard deadline of one `terminal_run` call, whatever `timeoutSeconds` says: the client's 600 s
 * cutoff less a 60 s margin. The hub runs a run's mc calls one at a time, so a later answer would
 * hold every later call of that run. A started command keeps running in the pane past it.
 */
export const TERMINAL_ANSWER_MAX_MS = 600_000 - 60_000;
/** The longest one cmux call may take: no pane step starts with less than this left. */
export const TERMINAL_STEP_MS = 20_000;
/** A pane runner must create its output file promptly or no command was started. */
export const TERMINAL_START_TIMEOUT_MS = 30_000;
/** The most of a command's output one answer carries: its end. */
export const TERMINAL_OUTPUT_MAX = 64 * 1024;
/** Durable record of the terminal panes the hub owns in seat workspaces. */
export const CREW_TERMINAL_STATE_SETTING = "crew-terminal-panes";

export interface TerminalResult {
  output: string;
  /** Null while the command still runs (it passed its timeout). */
  exitCode: number | null;
  timedOut: boolean;
}

export interface TerminalRun {
  seatId: string;
  runId: string;
  worktree: string;
  command: string;
  timeoutMs: number;
}

export interface TerminalCommandInput {
  command: string;
  worktree: string;
  /** Extra operator folders which no terminal command may read. */
  denyRead: readonly string[];
  /** When present, each command must start with one of these plain prefixes. */
  commands?: readonly string[];
}

const TERMINAL_CREDENTIAL_FOLDERS = [
  ".local/share/mission-control",
  "Library/Application Support/eBull",
  ".ssh",
  ".config/gh",
  ".git-credentials",
  ".netrc",
  "Library/Keychains",
] as const;

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** A private temporary folder for pane scripts; it must never live beside hub credentials. */
export const terminalScratchDir = (dbPath: string) =>
  join(
    tmpdir(),
    "mission-control-seat-terminal",
    createHash("sha256").update(resolve(dbPath)).digest("hex").slice(0, 16),
  );

/** Hub-owned Seatbelt profiles stay outside every terminal pane's writable scratch directory. */
export const terminalProfileDir = (dbPath: string) =>
  join(
    tmpdir(),
    "mission-control-seat-terminal-profiles",
    createHash("sha256").update(resolve(dbPath)).digest("hex").slice(0, 16),
  );

const sandboxPath = (path: string) => {
  if (
    [...path].some(
      (character) =>
        character === '"' ||
        character === "\\" ||
        character.charCodeAt(0) < 32 ||
        character.charCodeAt(0) === 127,
    )
  )
    throw new Error("Terminal sandbox path contains an unsafe character.");
  return `"${path}"`;
};

/** Seatbelt matches physical paths, so resolve temporary-directory symlinks before writing rules. */
const sandboxRealpath = (path: string) => {
  let existing = resolve(path);
  const missing: string[] = [];
  while (!existsSync(existing)) {
    missing.unshift(basename(existing));
    const parent = dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  try {
    return join(realpathSync(existing), ...missing);
  } catch {
    // A credential directory may already be unreadable to the hub process. Keep its lexical path
    // in the deny rule rather than preventing every terminal from starting.
    return resolve(path);
  }
};

/**
 * Seatbelt confines every process the terminal pane starts. Unlike command inspection, this
 * resolves shell expansions, symlinks and interpreter-controlled file access at execution time.
 */
export function terminalSandboxProfile(input: {
  worktree: string;
  scratch: string;
  denyRead: readonly string[];
  /** The hub's loopback port remains private while other local development services work. */
  denyLocalPorts?: readonly number[];
}): string {
  const denied = [
    ...TERMINAL_CREDENTIAL_FOLDERS.map((folder) => join(homedir(), folder)),
    ...input.denyRead,
  ];
  return [
    "(version 1)",
    "(allow default)",
    // A pane may use development services on the local machine, but not the hub or the internet.
    "(deny network-outbound)",
    // sandbox-exec accepts only `*` or `localhost` as the host; localhost covers 127.0.0.1 and ::1.
    '(allow network-outbound (remote ip "localhost:*"))',
    ...(input.denyLocalPorts ?? []).map(
      (port) => `(deny network-outbound (remote ip "localhost:${port}"))`,
    ),
    // Process environments carry the operator's inherited credentials. Keychain APIs use
    // securityd rather than the keychain files, so deny that service as well.
    "(deny process-info*)",
    '(deny mach-lookup (global-name "com.apple.securityd"))',
    '(deny mach-lookup (global-name "com.apple.securityd.xpc"))',
    '(deny mach-lookup (global-name "com.apple.launchd"))',
    '(deny mach-lookup (global-name "com.apple.launchd.*"))',
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd"))',
    '(deny mach-lookup (global-name "com.apple.lsd.*"))',
    '(deny mach-lookup (global-name "com.apple.coreservices.quarantine-resolver"))',
    '(deny mach-lookup (global-name "com.apple.ae*"))',
    '(deny process-exec (literal "/bin/launchctl"))',
    '(deny process-exec (literal "/usr/bin/open"))',
    '(deny process-exec (literal "/usr/bin/osascript"))',
    "(deny file-write*)",
    `(allow file-write* (subpath ${sandboxPath(sandboxRealpath(input.worktree))}))`,
    `(allow file-write* (subpath ${sandboxPath(sandboxRealpath(input.scratch))}))`,
    ...denied.map((path) => `(deny file-read* (subpath ${sandboxPath(sandboxRealpath(path))}))`),
  ].join("\n");
}

const localHost = (value: string) => {
  try {
    const url = new URL(value);
    return ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  } catch {
    return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?:]|$)/.test(value);
  }
};

const outsideWorktree = (path: string, worktree: string) => {
  const absolute =
    path === "~" || path.startsWith("~/")
      ? join(homedir(), path.slice(2))
      : resolve(worktree, path);
  const root = resolve(worktree);
  return !(absolute === root || absolute.startsWith(`${root}/`));
};

/**
 * The pane runs with the operator's authority. Apply the normal writer guard to every parsed
 * command, then reject paths and network calls which the sandbox would otherwise contain.
 */
export function terminalCommandDecision(input: TerminalCommandInput): string | null {
  const denied = [
    ...TERMINAL_CREDENTIAL_FOLDERS.map((folder) => join(homedir(), folder)),
    ...input.denyRead,
  ].map((path) => resolve(path));
  const pathDecision = (arg: string) => {
    if (!/^(?:\/|~(?:\/|$)|\.\.\/)/.test(arg)) return null;
    const path =
      arg === "~" || arg.startsWith("~/")
        ? join(homedir(), arg.slice(2))
        : resolve(input.worktree, arg);
    if (denied.some((folder) => path === folder || path.startsWith(`${folder}/`)))
      return "Terminal command refused: it reads an operator credential folder.";
    if (outsideWorktree(arg, input.worktree))
      return "Terminal command refused: paths outside the seat worktree are not available in the terminal.";
    return null;
  };
  for (const redirect of input.command.matchAll(/(?:^|[^\\])(?:>>?|<)\s*([^\s;&|]+)/g)) {
    const refused = pathDecision(redirect[1] ?? "");
    if (refused !== null) return refused;
  }
  const commands = splitCommands(input.command);
  for (const argv of commands) {
    const command = argv.join(" ");
    const verdict = guardDecision(
      { tool: "Bash", input: { command } },
      { mode: "writer", repo: "dev", flightPowers: "standard", fullSuite: [] },
    );
    if (verdict.kind === "deny") return `Terminal command refused: ${verdict.text}`;
    if (
      input.commands &&
      !input.commands.some((prefix) => command === prefix || command.startsWith(`${prefix} `))
    )
      return "Terminal command refused: it is outside this repository's terminal_commands allowlist.";
    const [program, ...args] = argv;
    const executable = basename(program ?? "");
    if (["ps", "pgrep", "top", "lsof", "vmmap", "sample", "leaks"].includes(executable))
      return "Terminal command refused: process inspection can expose operator credentials.";
    if (executable === "security")
      return "Terminal command refused: credential-service access is not available in the terminal.";
    if (["launchctl", "open", "osascript"].includes(executable))
      return "Terminal command refused: session launchers are not available in the terminal.";
    if (["curl", "wget"].includes(program ?? "")) {
      const targets = args.filter((arg) =>
        /^(?:https?:\/\/|localhost(?::\d+)?(?:[/?:]|$)|127\.0\.0\.1(?::\d+)?(?:[/?:]|$)|\[::1\])/.test(
          arg,
        ),
      );
      if (targets.length === 0 || targets.some((target) => !localHost(target)))
        return "Terminal command refused: curl and wget may only reach a local host.";
    }
    for (const arg of args) {
      const refused = pathDecision(arg);
      if (refused !== null) return refused;
    }
  }
  return null;
}

/** Resolve terminal policy from the live repository configuration at the command boundary. */
export function terminalCommandPolicy(
  config: CcConfig,
  repoId: string,
  worktree: string,
  command: string,
): string | null {
  return terminalCommandDecision({
    command,
    worktree,
    denyRead: config.crew?.denyRead ?? [],
    commands: config.repos.find((repo) => repo.id === repoId)?.terminalCommands,
  });
}

interface SeatTerminalDeps {
  cmux: Pick<Cmux, "workspaces" | "newPane" | "sendPane" | "closePane" | "paneAlive">;
  /** The hub-owned durable cmux workspace for each seat. */
  workspace(seatId: string): string | null;
  /** Where the hub keeps each command's script, output and exit code. */
  dir: string;
  /** Where the hub keeps Seatbelt profiles, outside terminal-writable scratch space. */
  profileDir?: string;
  /** The push gate's recorder: a configured check that passes here counts at push. */
  checks?: Pick<CheckRecorder, "admit" | "release" | "begin" | "end">;
  /** The shared test lock: a full suite typed here waits its turn like one run in the sandbox. */
  lock?: Pick<TestLock, "acquire" | "release" | "state">;
  /** The full suite `command` runs, by the guard's classification, or null when it runs none. */
  suiteOf?: (run: TerminalRun) => string | null;
  lockWaitMs?: number;
  /** Time the lock wait leaves for the pane start; defaults to TERMINAL_START_RESERVE_MS. */
  startReserveMs?: number;
  /** The hard deadline of one call; defaults to TERMINAL_ANSWER_MAX_MS. */
  answerMaxMs?: number;
  /** The longest one cmux call takes; defaults to TERMINAL_STEP_MS. */
  stepMs?: number;
  pollMs?: number;
  /** How long to wait for the runner to create its output file. */
  startTimeoutMs?: number;
  /** Refuses a command before it is typed into the operator's pane. */
  commandGuard?: (input: TerminalRun) => string | null;
  /** Seatbelt profile for the pane; absent only in isolated unit fixtures. */
  sandboxProfile?: (worktree: string) => string;
  /** Pane command builder; isolated fixtures can avoid requiring macOS sandbox-exec. */
  paneShell?: (profileFile?: string, testWorkers?: number) => string;
  /** Test-runner CPU workers in this pane. */
  testWorkers?: number;
  /** Durable terminal-pane state, so a restarted hub can close the panes it opened. */
  state?: { get(): string | null; set(value: string): void };
  log?(message: string): void;
}

export interface SeatTerminalSeat {
  id: string;
  worktree: string;
}

export interface SeatTerminal {
  run(input: TerminalRun): Promise<TerminalResult>;
  /** Closes the panes of seats whose run has ended, and ends any command they left running. */
  tick(liveSeats: readonly SeatTerminalSeat[]): Promise<void>;
  /** Whether `runId` has a command running on `seatId`, and its last command that ended. */
  activity(seatId: string, runId: string): HubToolActivity;
}

/** The pane keeps the operator's toolchain, but never the hub or provider credentials. */
const terminalLogin = (command: string | undefined, testWorkers: number) =>
  `unset GH_TOKEN GITHUB_TOKEN ANTHROPIC_API_KEY; for name in \${(k)parameters}; do [[ $name == MC_* ]] && unset "$name"; done; export ${SEAT_SANDBOX_ENV}=1 VITEST_MAX_WORKERS=${testWorkers} VITEST_MAX_THREADS=${testWorkers} VITEST_MAX_FORKS=${testWorkers} PYTEST_XDIST_AUTO_NUM_WORKERS=${testWorkers}; exec "\${SHELL:-/bin/zsh}" -l${command === undefined ? "" : ` -c ${shellQuote(command)}`}`;

export function terminalPaneCommand(
  profileFile: string,
  command?: string,
  testWorkers = DEFAULT_TEST_WORKERS,
): string {
  const login = terminalLogin(command, testWorkers);
  const shell = `/bin/zsh -fc ${shellQuote(login)}`;
  return `${shellQuote(SANDBOX_EXEC)} -f ${shellQuote(profileFile)} ${shell}`;
}

/** The pane keeps the operator's toolchain, but never the hub or provider credentials. */
export function terminalPaneShell(
  profileFile?: string,
  command?: string,
  testWorkers = DEFAULT_TEST_WORKERS,
): string {
  if (profileFile === undefined) {
    const login = terminalLogin(command, testWorkers);
    return `exec /bin/zsh -fc ${shellQuote(login)}`;
  }
  if (!existsSync(SANDBOX_EXEC)) throw new Error("Seat terminal requires macOS sandbox-exec.");
  return terminalPaneCommand(profileFile, command, testWorkers);
}

const tail = (text: string) =>
  text.length <= TERMINAL_OUTPUT_MAX ? text : text.slice(-TERMINAL_OUTPUT_MAX);

/**
 * The full suite a terminal command runs, by the same classification as a guarded shell call (the
 * guard's verdict, then the related-tests check), or null. A line the writer guard would refuse
 * still runs here, outside the sandbox, so each of its commands is classified on its own.
 */
export function terminalSuite(
  config: CcConfig,
  repoId: string,
  worktree: string,
  command: string,
  lockedBy: (command: string) => string | null,
): string | null {
  const suite = (line: string) => {
    const event = { tool: "Bash", input: { command: line } };
    const verdict = crewGuardDecision(config, repoId, "writer", event, undefined, [], worktree);
    return verdict.kind === "lock" ? verdict.command : lockedBy(line);
  };
  const whole = suite(command);
  if (whole !== null) return whole;
  for (const part of command.split(/&&|\|\||[;|\n]/)) {
    const found = part.trim() === "" ? null : suite(part.trim());
    if (found !== null) return found;
  }
  return null;
}

/** The call's hard deadline came too near to start another pane step: nothing was typed. */
class OutOfTime extends Error {
  constructor() {
    super("Terminal command did not start: the call ran out of time before the pane was ready.");
  }
}

export function createSeatTerminal(deps: SeatTerminalDeps): SeatTerminal {
  const pollMs = deps.pollMs ?? 500;
  const profileDir = deps.profileDir ?? `${deps.dir}-profiles`;
  const panes = new Map<string, { surface: string; worktree: string; workspace: string }>();
  const save = () =>
    deps.state?.set(JSON.stringify([...panes].map(([seat, pane]) => ({ seat, ...pane }))));
  try {
    const saved = JSON.parse(deps.state?.get() ?? "[]") as unknown;
    if (Array.isArray(saved))
      for (const entry of saved) {
        if (typeof entry !== "object" || entry === null) continue;
        const { seat, surface, worktree, workspace } = entry as Record<string, unknown>;
        if (
          typeof seat === "string" &&
          typeof surface === "string" &&
          typeof worktree === "string" &&
          typeof workspace === "string"
        )
          panes.set(seat, { surface, worktree, workspace });
      }
  } catch {
    // A malformed prior record must never prevent a seat from using its terminal.
  }
  /** The command each seat has running, until it ends or its run is torn down. */
  const busy = new Map<
    string,
    { command: string; runId: string; startedAt: number; cancel: () => Promise<void> }
  >();
  /** Each seat's last command that ended, with its run. */
  const lastEnded = new Map<string, HubToolSpan & { runId: string }>();
  const free = (seatId: string) => {
    const held = busy.get(seatId);
    if (held === undefined) return;
    busy.delete(seatId);
    lastEnded.set(seatId, { runId: held.runId, startedAt: held.startedAt, endedAt: Date.now() });
  };

  const closePane = async (
    seatId: string,
    pane: { surface: string; worktree: string; workspace: string },
  ) => {
    await deps.cmux.closePane(pane.workspace, pane.surface);
    if (panes.get(seatId) === pane) {
      panes.delete(seatId);
      save();
    }
  };

  const paneOf = async (
    seatId: string,
    worktree: string,
    fresh: boolean,
    gate: () => void,
    profileFile?: string,
  ) => {
    const kept = panes.get(seatId);
    gate();
    if (kept !== undefined && !fresh && kept.worktree === worktree) {
      if (await deps.cmux.paneAlive(kept.workspace, kept.surface)) return kept.surface;
    }
    if (kept !== undefined) {
      gate();
      await closePane(seatId, kept);
    }
    gate();
    const workspace = await seatWorkspace(deps.cmux, deps.workspace(seatId));
    if (workspace === null) throw new Error("No live cmux workspace for this seat.");
    gate();
    const surface = await deps.cmux.newPane(
      workspace,
      worktree,
      deps.paneShell?.(profileFile, deps.testWorkers) ??
        terminalPaneShell(profileFile, undefined, deps.testWorkers),
    );
    panes.set(seatId, { surface, worktree, workspace });
    save();
    return surface;
  };

  const type = async (
    seatId: string,
    worktree: string,
    text: string,
    gate: () => void,
    profileFile?: string,
  ) => {
    try {
      const surface = await paneOf(seatId, worktree, false, gate, profileFile);
      gate();
      await deps.cmux.sendPane(surface, text);
    } catch (error) {
      if (error instanceof Error && /No live cmux workspace/.test(error.message)) throw error;
      if (error instanceof OutOfTime) throw error;
      // the operator closed the pane: open a fresh one and type once more
      const surface = await paneOf(seatId, worktree, true, gate, profileFile);
      gate();
      await deps.cmux.sendPane(surface, text);
    }
    if (profileFile !== undefined) await rm(profileFile, { force: true });
  };

  return {
    async run({ seatId, runId, worktree, command, timeoutMs }) {
      // one deadline for the whole call: the lock wait, the pane start and the command wait share it
      const callStart = Date.now();
      // the hard deadline of the whole call, whatever timeoutMs asks: the answer is back by then
      const hardDeadline = callStart + (deps.answerMaxMs ?? TERMINAL_ANSWER_MAX_MS);
      // timeoutMs only limits how long the call waits for the command's output
      const deadline = Math.min(callStart + timeoutMs, hardDeadline);
      // the lock is only taken while the pane can still start before the hard deadline
      const lockDeadline = hardDeadline - (deps.startReserveMs ?? TERMINAL_START_RESERVE_MS);
      // no pane step starts with less than one cmux call's time left
      const gate = () => {
        if (hardDeadline - Date.now() < (deps.stepMs ?? TERMINAL_STEP_MS)) throw new OutOfTime();
      };
      const refused = deps.commandGuard?.({ seatId, runId, worktree, command, timeoutMs });
      if (refused !== null && refused !== undefined) throw new Error(refused);
      const held = busy.get(seatId);
      if (held !== undefined)
        throw new Error(`A command is still running in this seat's terminal: ${held.command}`);
      const key: CallKey = { runId, toolUseId: `terminal-${randomUUID()}` };
      const holder = await deps.checks?.admit?.(key, command);
      if (holder) throw new Error(`${holder} is still running in this seat's checkout.`);
      const suite = deps.lock
        ? (deps.suiteOf?.({ seatId, runId, worktree, command, timeoutMs }) ?? null)
        : null;
      if (suite !== null && deps.lock) {
        let granted = false;
        try {
          granted = await deps.lock.acquire(
            key,
            seatId,
            suite,
            Math.min(deps.lockWaitMs ?? LOCK_WAIT_MS, Math.max(0, lockDeadline - Date.now())),
            new AbortController().signal,
          );
        } catch (error) {
          deps.checks?.release?.(key);
          throw error;
        }
        if (!granted) {
          deps.checks?.release?.(key);
          const h = deps.lock.state().holder;
          throw new Error(
            lockBusyText(h === null ? "another seat" : seatCallSign(h.seatId), h?.command ?? suite),
          );
        }
      }
      // a lock granted with no time left: refuse before anything is written or typed
      if (suite !== null && deps.lock && Date.now() >= lockDeadline) {
        deps.lock.release(key);
        deps.checks?.release?.(key);
        throw new Error(lockBusyText("another seat", suite));
      }
      const unlock = () => {
        if (suite !== null) deps.lock?.release(key);
      };

      const base = join(deps.dir, key.toolUseId);
      const files = {
        command: `${base}.command.sh`,
        runner: `${base}.sh`,
        profile: join(profileDir, `${key.toolUseId}.sb`),
        out: `${base}.out`,
        exit: `${base}.exit`,
      };
      const remove = () =>
        Promise.all(
          [...Object.values(files), `${files.exit}.tmp`].map((f) => rm(f, { force: true })),
        ).catch(() => {});
      let answered = false;
      let cancelled = false;
      let checkBegun = false;
      let watched: Promise<unknown> = Promise.resolve();
      busy.set(seatId, {
        command,
        runId,
        startedAt: Date.now(),
        // the run ended: stop watching, free the seat, close the check record and the lock now
        cancel: async () => {
          cancelled = true;
          await watched;
        },
      });
      try {
        await mkdir(deps.dir, { recursive: true, mode: 0o700 });
        await chmod(deps.dir, 0o700);
        if (deps.sandboxProfile !== undefined) {
          await mkdir(profileDir, { recursive: true, mode: 0o700 });
          await chmod(profileDir, 0o700);
          await writeFile(files.profile, deps.sandboxProfile(worktree), { mode: 0o600 });
        }
        // No CI: a repo may read it as real CI (with its services) and fail checks that pass locally
        await writeFile(
          files.command,
          `cd ${shellQuote(worktree)} || exit 1\nexport ${SEAT_SANDBOX_ENV}=1\n${command}\n`,
        );
        // bash, whatever the pane's shell: PIPESTATUS keeps the command's own exit code past tee.
        // stdin from /dev/null: the pane is a terminal, and a bare `vitest` watches when stdin is a TTY
        await writeFile(
          files.runner,
          [
            `bash ${shellQuote(files.command)} < /dev/null 2>&1 | tee ${shellQuote(files.out)}`,
            `echo "\${PIPESTATUS[0]}" > ${shellQuote(`${files.exit}.tmp`)}`,
            `mv ${shellQuote(`${files.exit}.tmp`)} ${shellQuote(files.exit)}`,
            "",
          ].join("\n"),
        );
        await deps.checks?.begin(key, command, [], { timeoutMs: CHECK_BASH_TIMEOUT_MS });
        checkBegun = true;
        await type(
          seatId,
          worktree,
          `bash ${shellQuote(files.runner)}`,
          gate,
          deps.sandboxProfile === undefined ? undefined : files.profile,
        );
        // typed: from here the command is never dropped, only answered 'keeps running'
        const startedAt = Date.now();
        while (
          !existsSync(files.out) &&
          Date.now() - startedAt < (deps.startTimeoutMs ?? TERMINAL_START_TIMEOUT_MS) &&
          Date.now() < hardDeadline
        )
          await new Promise((r) => setTimeout(r, pollMs));
        if (!existsSync(files.out) && Date.now() < hardDeadline)
          throw new Error("Terminal command did not start: its runner wrote no output file.");
      } catch (error) {
        busy.delete(seatId);
        await remove();
        deps.checks?.release?.(key);
        unlock();
        if (checkBegun) await deps.checks?.end(key, false, null);
        throw error;
      }

      const output = async () => tail(await readFile(files.out, "utf8").catch(() => ""));
      const exitCode = async () => {
        const said = await readFile(files.exit, "utf8").catch(() => null);
        return said === null ? null : Number.parseInt(said.trim(), 10);
      };
      // watches the command to its end, up to the check limit, even after the answer went back
      const watch = (async () => {
        const startedAt = Date.now();
        let code: number | null = null;
        while (!cancelled && Date.now() - startedAt < CHECK_BASH_TIMEOUT_MS) {
          code = await exitCode();
          if (code !== null) break;
          await new Promise((r) => setTimeout(r, pollMs));
        }
        const ended = !cancelled && code !== null && !Number.isNaN(code) ? code : null;
        await deps.checks?.end(key, ended === 0, ended);
        unlock();
        free(seatId);
        if (cancelled) deps.log?.(`${seatId}'s run ended while its terminal command ran.`);
        else if (ended === null) deps.log?.(`${seatId}'s terminal command passed the check limit.`);
        // its answer went back at the timeout: nobody reads these files now
        if (answered || cancelled) await remove();
        return ended;
      })();
      watched = watch;
      const timedOut = Symbol("timedOut");
      let timer: NodeJS.Timeout | undefined;
      const ended = await Promise.race([
        watch,
        new Promise<typeof timedOut>((r) => {
          timer = setTimeout(() => r(timedOut), Math.max(0, deadline - Date.now()));
        }),
      ]);
      clearTimeout(timer);
      if (ended === timedOut) {
        answered = true;
        return { output: await output(), exitCode: null, timedOut: true };
      }
      const result = { output: await output(), exitCode: ended, timedOut: false };
      await remove();
      return result;
    },
    activity(seatId, runId) {
      const ended = lastEnded.get(seatId);
      return {
        busy: busy.get(seatId)?.runId === runId,
        last:
          ended?.runId === runId ? { startedAt: ended.startedAt, endedAt: ended.endedAt } : null,
      };
    },
    async tick(liveSeats) {
      const live = new Map(liveSeats.map((seat) => [seat.id, seat.worktree]));
      for (const [seatId, running] of busy) if (!live.has(seatId)) await running.cancel();
      for (const [seatId, pane] of panes) {
        if (live.get(seatId) === pane.worktree) continue;
        await closePane(seatId, pane).catch((error) => deps.log?.(String(error)));
      }
    },
  };
}

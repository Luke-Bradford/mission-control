/**
 * The Update button: brings the hub's own checkout to the latest `main` and restarts the hub.
 *
 * `version()` reads the checkout (branch, uncommitted changes) and how far the SHA the hub started
 * on is behind origin/main, fetching at most once per VERSION_CHECK_MS. `update()` re-checks
 * everything, then runs a fixed command list in the checkout: `git pull --ff-only origin main`,
 * `pnpm install --frozen-lockfile`, and a web build into `apps/web/dist-next` beside the live
 * `dist`, which is swapped in only once the build has succeeded. Any failure leaves the old `dist`
 * serving and the hub running. Counting from the start SHA, not HEAD, means an update that pulled
 * and then failed is not "up to date": the next one skips the pull (unless main has moved again)
 * and installs, builds, swaps and restarts. On success the route starts `restart()` before it
 * answers 202, so a disconnected caller cannot leave the old hub running. `restart()` hands over to
 * the hub's shutdown (crew first, then exit 0); launchd's KeepAlive starts it again.
 *
 * When every path changed since the running code is under `apps/web/` or `docs/`, nothing a seat
 * depends on changed: Update skips the crew refusals, swaps the page in and answers `{ swapped }`
 * (200) without restarting; the running SHA becomes the new HEAD.
 *
 * FLIGHT's own call (`update({ refuseUnsafe: true })`) refuses a change that adds a symlink or
 * gitlink and pulls exactly the commit it checked; `createQuietGate` holds new runs while it waits
 * for running turns to end.
 *
 * No command takes request input. git runs with hooks and fsmonitor off and none of the server's
 * `GIT_*` settings, like every other git call the server makes.
 */
import { spawn } from "node:child_process";
import { access, appendFile, chmod, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  counted,
  errorText as errText,
  globMatches,
  PNPM_STORE_ENV,
  PREVIEW_SERVER,
  type SeatSessionRow,
  seatCallSign,
  UP_TO_DATE_MAIN,
  type VersionInfo,
} from "@mc/core";
import type { ChangeBus } from "./bus.ts";
import type { CliHold } from "./cli/update.ts";
import { type CcConfig, configuredAgents } from "./config.ts";
import { parseJson, rethrowJson } from "./json.ts";
import { cleanText } from "./repo/clean.ts";
import { gitEnv } from "./repo/files.ts";
import { installEnv } from "./runtime/checkouts.ts";
import { SAFE_CONFIG } from "./runtime/git.ts";
import type { Supervisor } from "./runtime/supervisor.ts";
import type { Store } from "./store.ts";

/** How long `GET /api/version` reuses a `git fetch origin main`. */
export const VERSION_CHECK_MS = 10 * 60_000;
/** The least time between two fetch attempts for `POST /api/version/check`. */
export const VERSION_CHECK_FLOOR_MS = 15_000;
/** How long an automatic hub Update may wait before it checks main again. */
export const AUTO_UPDATE_INTERVAL_MS = 2 * 60_000;
/** Every command Update runs (its checks included) is cut off after this. */
export const UPDATE_STEP_TIMEOUT_MS = 5 * 60_000;
/** After restart is scheduled, how long before the hub shuts down. */
export const UPDATE_EXIT_DELAY_MS = 500;
/** If the shutdown did not happen this long after it was due, allow another Update attempt. */
export const UPDATE_RESTART_GRACE_MS = 5_000;
/** Beside the database: `{MC_DB dir}/update.log`, rewritten by each update, mode 0600. */
export const UPDATE_LOG = "update.log";
/** The most of update.log the page is shown, in bytes: its end, where a failed step says why. */
export const UPDATE_LOG_SHOWN_BYTES = 64 * 1024;

/**
 * A log tail cut at a byte offset, from its first whole line (the caller keeps a tail that starts
 * on a line already). With no newline at all, the leading run of token characters goes, so a
 * credential cut in half (its prefix lost) is not shown without its redaction.
 */
export function fromWholeLine(tail: string): string {
  // a cut inside a multi-byte character decodes as U+FFFD at the start: drop it with the line
  const nl = tail.indexOf("\n");
  if (nl >= 0) return tail.slice(nl + 1);
  return tail.replace(/^[\uFFFD]*[A-Za-z0-9_\-.=+/]*/, "");
}
/** The web build's output beside the live `dist`, through `MC_WEB_OUTDIR` (apps/web/vite.config.ts). */
export const WEB_OUTDIR_NEXT = "dist-next";
const WEB_OUTDIR = "dist";
const WEB_OUTDIR_PREV = "dist-prev";
const MAIN = "main";
/** A change only under these needs no hub restart: the server serves `apps/web/dist` from disk. */
const WEB_ONLY_PREFIXES = ["apps/web/", "docs/"];
export const UPDATE_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * The only paths `updates.hub: auto` applies without a person: the page's source and assets, and
 * docs. Everything else (server and core code, roles,
 * any package.json, lockfiles, workspace and build config at any depth) is held for the operator or the controller session to run Update.
 */
export const AUTO_UPDATE_PATHS = [
  "apps/web/src/**",
  "apps/web/public/**",
  "apps/web/index.html",
  "docs/**",
] as const;

/** Whether auto-Update may apply a change to `path`. */
export const autoUpdatePath = (path: string): boolean =>
  !path.split("/").some((part) => part === ".." || part === "." || part === "") &&
  !path.includes("/fixtures/") &&
  AUTO_UPDATE_PATHS.some((g) => globMatches(g, path));

/** What auto-Update held: the commits and the paths in them it will not apply. */
export interface HeldRange {
  commits: string[];
  paths: string[];
  /** Symlinks and gitlinks, regardless of their path. */
  unsafePaths?: string[];
}
/**
 * The one item for a range auto-Update holds. FLIGHT runs it in a quiet moment while it is seated
 * and on a superuser repo (hud/hud.ts keeps it FLIGHT's while FLIGHT is triaging); otherwise it is
 * the operator's.
 */
export const HUB_UPDATE_HELD_KEY = "hub-update-held";
/** An Update only a person can run (a shortcut in the change, pnpm, a checkout off main): the operator's at once. */
export const HUB_UPDATE_PERSON_KEY = "hub-update-person";
/** Setting: when the current held Update was first held. Kept and cleared with the note; FLIGHT's wake reads it (heldUpdateSince). */
export const HUB_UPDATE_HELD_SINCE = "hub-update-held-since";
/** A held Update that has not been handled in this time wakes FLIGHT once more. */
export const FLIGHT_UPDATE_WAKE_MS = 5 * 60_000;
/** Setting: the tickets the Update hold refused to start while this Update waits (a JSON list). Cleared with the note. */
export const HUB_UPDATE_HELD_STARTS = "hub-update-held-starts";
/** Setting: the `at` of the held note FLIGHT was woken for, so a hub restart does not wake it again. Cleared with the note. */
export const HUB_UPDATE_WOKEN = "hub-update-woken";

/**
 * The seat whose work stops an Update from FLIGHT (a seat or RETRO working, other than FLIGHT's
 * own seat), or undefined when the crew is idle. `POST /api/update` and FLIGHT's wake share it.
 */
export const updateBlockedBy = <T extends { seatId: string }>(
  busy: readonly T[],
  actorSeatId: string | undefined,
): T | undefined => busy.find((b) => b.seatId !== actorSeatId);

/**
 * When this wait for an Update began: HUB_UPDATE_HELD_SINCE, which a range that grows leaves
 * alone, else the note's own time (a store from before the setting was kept).
 */
export const heldUpdateSince = (store: Pick<Store, "getSetting">, note: { at: number }): number => {
  const since = Number(store.getSetting(HUB_UPDATE_HELD_SINCE));
  return Number.isFinite(since) && since > 0 ? since : note.at;
};

/** The tickets the Update hold has refused to start while this Update waits. */
export const heldStarts = (store: Pick<Store, "getSetting">): string[] => {
  const kept = parseJson<unknown>(store.getSetting(HUB_UPDATE_HELD_STARTS), []);
  return Array.isArray(kept) ? kept.filter((x): x is string => typeof x === "string") : [];
};

/** Counts a start the Update hold refused; each ticket once. */
export function recordHeldStart(
  store: Pick<Store, "getSetting" | "setSetting">,
  ref: string,
): void {
  const refs = heldStarts(store);
  if (!refs.includes(ref)) store.setSetting(HUB_UPDATE_HELD_STARTS, JSON.stringify([...refs, ref]));
}

/** The wake fact for a held Update: how many starts it has refused. */
export const startsHeldText = (n: number): string => `${n} ${n === 1 ? "start" : "starts"} held`;
/** The 409 `update({ auto: true })` answers for a range that is not all on the allowlist. */
export const HUB_CODE_NEEDS_PERSON =
  "main changes more than the page and docs; a person runs this Update";
/** The 409 `update({ refuseUnsafe: true })` answers when the change adds a symlink or gitlink. */
export const HUB_UNSAFE_NEEDS_PERSON =
  "the change adds a shortcut or submodule; a person runs this Update";
/** Update refuses rather than letting pnpm remove the running hub's modules directory. */
export const HUB_INSTALL_NEEDS_PERSON =
  "Update waits for you: pnpm needs to rebuild node_modules. The running hub will not purge its modules; stop the hub and run pnpm install --frozen-lockfile from an interactive shell, then start it again.";
/** The part of the shortcut variant's words that marks it, so a later plain range can replace it. */
const UNSAFE_PHRASE = "adds a shortcut to another file or folder";
/** The held-Update alert in plain words: how much main changed, never the commits or paths. */
export const hubCodeHeldText = (held: HeldRange): string => {
  const beyond = heldPaths(held).length;
  const size = `${counted(held.commits.length, "change", "changes")} touching ${counted(held.paths.length, "file", "files")}, ${beyond} of them beyond the page and docs`;
  return held.unsafePaths !== undefined && held.unsafePaths.length > 0
    ? `A new version of Mission Control is waiting for you: ${size}. One of the changes ${UNSAFE_PHRASE}, which automatic updating never applies and FLIGHT does not run. Check it, then run Update yourself; nothing changes until you do.`
    : `A new version of Mission Control is waiting: ${size}. Automatic updating leaves changes beyond the page and docs to FLIGHT or you. FLIGHT runs Update in a quiet moment; if you are reading this it has not yet, so run Update when you are ready. Nothing changes until it runs.`;
};
/** Auto-Update's refusal when the checkout's HEAD is not on origin/main's history. */
export const HUB_HEAD_OFF_MAIN =
  "the checkout's HEAD is not on origin/main's history; a person runs this Update";

/** The words for an Update only a person can run, by the refusal that says so. */
export const updatePersonText = (reason: string): string =>
  reason === HUB_INSTALL_NEEDS_PERSON
    ? "A new version of Mission Control is waiting for you, and only you can run it: pnpm needs to rebuild node_modules, and the running hub will not purge its own. Stop the hub, run pnpm install --frozen-lockfile in a terminal, then start it again."
    : reason === HUB_HEAD_OFF_MAIN
      ? "A new version of Mission Control is waiting for you, and only you can run it: the hub's copy of the code has drifted off main's history, so Update will not run by itself. Look at the checkout, then run Update."
      : `A new version of Mission Control is waiting for you, and only you can run it: ${reason}`;

/** Makes the note under `key` read `want` (null: none). Returns whether anything changed. */
function syncNote(store: Store, key: string, want: string | null, at: number): boolean {
  const open = store.notes().find((n) => n.key === key);
  if (want === (open?.text ?? null)) return false;
  if (open !== undefined) store.clearNote(key, at);
  if (want !== null) {
    store.raiseNote({
      key,
      kind: "blocked",
      runId: null,
      seatId: null,
      repoId: null,
      text: want,
      at,
    });
  }
  return true;
}

/** Raises the operator's item for an Update only a person can run (a refusal's `message`). */
export function raiseUpdatePersonNote(store: Store, bus: ChangeBus, reason: string): void {
  const at = Date.now();
  if (!syncNote(store, HUB_UPDATE_PERSON_KEY, updatePersonText(reason), at)) return;
  if (store.getSetting(HUB_UPDATE_HELD_SINCE) === null)
    store.setSetting(HUB_UPDATE_HELD_SINCE, String(at));
  bus.emit("attention");
}

/**
 * Keeps the held Update note current, notifying Needs you only when it changes. A range that adds
 * a shortcut goes under the person key (the operator's at once); a plain one under the held key
 * (FLIGHT's to run while it can). A person note about something else (pnpm, a checkout off main)
 * stays until the range is current.
 */
export function createHeldUpdateNote(
  store: Store,
  bus: ChangeBus,
  enabled = true,
): AutoUpdateDeps["held"] {
  const held: AutoUpdateDeps["held"] = (range) => {
    const text = range === null ? null : hubCodeHeldText(range);
    const unsafe = range !== null && (range.unsafePaths?.length ?? 0) > 0;
    const person = store.notes().find((n) => n.key === HUB_UPDATE_PERSON_KEY);
    const wantPerson = unsafe
      ? text
      : range !== null && person !== undefined && !person.text.includes(UNSAFE_PHRASE)
        ? person.text
        : null;
    const at = Date.now();
    const changed = [
      syncNote(store, HUB_UPDATE_HELD_KEY, range !== null && !unsafe ? text : null, at),
      syncNote(store, HUB_UPDATE_PERSON_KEY, wantPerson, at),
    ].some(Boolean);
    if (range === null) {
      // the Update has run (or is gone): its held starts and its wake go with it
      store.deleteSetting(HUB_UPDATE_HELD_SINCE);
      store.deleteSetting(HUB_UPDATE_HELD_STARTS);
      store.deleteSetting(HUB_UPDATE_WOKEN);
    } else if (changed && store.getSetting(HUB_UPDATE_HELD_SINCE) === null)
      store.setSetting(HUB_UPDATE_HELD_SINCE, String(at));
    if (changed) bus.emit("attention");
  };
  // The scheduler runs no tick when updates.hub is off; clear a persisted note now.
  if (!enabled) held(null);
  return held;
}

const heldPaths = (range: HeldRange): string[] =>
  range.paths.filter((p) => !autoUpdatePath(p) || range.unsafePaths?.includes(p));

export const NOT_ON_MAIN = "not on main";
export const UNCOMMITTED_CHANGES = "the checkout has uncommitted changes";
export const UPDATE_RUNNING = "an update is already running";
export const CREW_STATE_UNREADABLE = "could not read the crew's state";
/** An update that failed outside any named step. */
export const UPDATE_FAILED = "update failed; see update.log";
/** `call` is the seat's call sign (`seatCallSign`). */
export const seatStarting = (call: string) => `${call} is starting`;

/** The reason line of a failed fetch: git's message starts with the command line, then its own advice. */
export const fetchFailureReason = (error: string | null): string | null => {
  const lines = (error ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return (
    lines.findLast((line) => line.startsWith("fatal:")) ??
    lines.find((line) => !line.startsWith("Command failed")) ??
    null
  );
};

/**
 * What a check answers (502) when origin cannot be fetched; `checkedAt` is the last good fetch.
 * `reason` is the fetch's own error: a local failure such as `spawn EBADF` must not read as a network one.
 */
export const originUnreachable = (checkedAt: number | null, reason: string | null = null) =>
  `${reason ? `Could not fetch origin: ${reason}` : "Could not reach origin"}; ${checkedAt === null ? "no earlier check" : `last checked ${new Date(checkedAt).toISOString()}`}.`;

export type UpdateStep = "fetch" | "pull" | "install" | "build" | "swap";
export const updateFailed = (step: UpdateStep) => `update failed at ${step}; see update.log`;

export class UpdateError extends Error {
  readonly status: 409 | 500 | 502;
  /** A 502 from check(): when origin was last fetched, null if never. */
  readonly checkedAt?: number | null;
  /** A 502 from check(): the failed fetch's own reason (`spawn EBADF`, git's `fatal:` line). */
  readonly fetchError?: string | null;
  /** A 409 from an auto update: the range it left for a person. */
  readonly held?: HeldRange;
  /** Raised after update.log was started, which then says why: the page may show the log. */
  logged = false;
  constructor(
    status: 409 | 500 | 502,
    message: string,
    options?: {
      cause?: unknown;
      checkedAt?: number | null;
      fetchError?: string | null;
      held?: HeldRange;
    },
  ) {
    super(message, options);
    this.checkedAt = options?.checkedAt;
    this.fetchError = options?.fetchError;
    this.held = options?.held;
    this.name = "UpdateError";
    this.status = status;
  }
}

/** Runs `file args` (no shell) and resolves its output; rejects on a non-zero exit or the timeout. */
export type Exec = (
  file: string,
  args: readonly string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>;

/** On a timeout the step's group gets SIGTERM, then SIGKILL this long after. */
export const UPDATE_KILL_GRACE_MS = 2_000;

/** After a step's process has exited, how long a pipe held open by a stray descendant is waited on. */
export const UPDATE_PIPE_GRACE_MS = 500;

/** Pids of the steps running now; each leads its own process group (`detached`). */
const liveSteps = new Set<number>();
export const liveStepPids = (): number[] => [...liveSteps];

/**
 * SIGKILL every running step's group. `detached` puts a step in a new session, so the terminal's
 * or launchd's signal to the hub no longer reaches it; the hub's exit does this instead.
 */
export function killLiveSteps(): void {
  for (const pid of liveSteps) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // the group is already gone
    }
  }
}
// synchronous, and also run by the process.exit() calls in shutdown.ts
process.on("exit", killLiveSteps);

/**
 * Like `execFile`, but the step leads its own process group, and a timeout (or an output past
 * UPDATE_MAX_BUFFER) signals that whole group, so a grandchild such as a vite or esbuild worker
 * goes with it. Only `-pid` is ever signalled, and only while the step's process is alive (plus one
 * SIGKILL in its exit handler when it was being killed), so a group id that may have been reused is
 * never signalled. A descendant that left the group but kept the output pipes open is not ours to
 * kill: once the step has exited the pipes are destroyed after UPDATE_PIPE_GRACE_MS so the call
 * still settles. Rejects with `stdout`, `stderr` and `killed`, like execFile.
 */
export const realExec: Exec = (file, args, o) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      cwd: o.cwd,
      env: o.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (pid !== undefined) liveSteps.add(pid);
    let stdout = "";
    let stderr = "";
    let size = 0;
    let killed = false;
    let exited = false;
    let done = false;
    let signalError: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let pipeTimer: NodeJS.Timeout | undefined;

    const signalGroup = (signal: NodeJS.Signals) => {
      if (exited || pid === undefined || pid <= 1) return;
      try {
        process.kill(-pid, signal);
      } catch (e) {
        // kept for the step's close: the leader may still run, so the call must not settle yet
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") signalError ??= e as Error;
      }
    };
    const terminate = () => {
      if (killed) return;
      killed = true;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), UPDATE_KILL_GRACE_MS);
    };
    const timer = setTimeout(terminate, o.timeoutMs);

    const collect = (which: "out" | "err") => (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > UPDATE_MAX_BUFFER) return terminate();
      if (which === "out") stdout += chunk;
      else stderr += chunk;
    };
    child.stdout?.setEncoding("utf8").on("data", collect("out"));
    child.stderr?.setEncoding("utf8").on("data", collect("err"));

    function finish(fail: Error | null) {
      if (done) return; // an ENOENT emits error, then close
      done = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(pipeTimer);
      if (fail === null) return resolve({ stdout, stderr });
      reject(Object.assign(fail, { stdout, stderr, killed }));
    }
    child.on("error", (e) => finish(e));
    child.on("exit", () => {
      clearTimeout(killTimer);
      // the leader is gone but a grandchild may have outlived its SIGTERM; this is the last signal
      if (killed) signalGroup("SIGKILL");
      exited = true;
      if (pid !== undefined) liveSteps.delete(pid);
      pipeTimer = setTimeout(
        // after any read already queued has been delivered
        () =>
          setImmediate(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
          }),
        UPDATE_PIPE_GRACE_MS,
      );
    });
    child.on("close", (code, signal) => {
      if (signalError) return finish(signalError);
      if (code === 0 && !killed) return finish(null);
      const why = killed ? "timed out or output too large" : `exited ${code ?? signal}`;
      finish(new Error(`Command failed: ${[file, ...args].join(" ")} (${why})`));
    });
  });

export interface UpdaterDeps {
  /** The hub's own checkout (`findHubRoot()`). */
  root: string;
  /** HEAD when the hub started (`headSha`): the code running. null: unreadable, HEAD is used. */
  startSha: string | null;
  /** `{MC_DB dir}/update.log`. */
  logPath: string;
  /** Port ≠ DEFAULT_PORT, or `MC_NO_LOOP_WRITES=1`. */
  preview: boolean;
  /** Why the crew blocks an update (a seat starting), or null; never throws. */
  crewRefusal: () => string | null;
  /** The hub's shutdown: stops the crew, the scheduler and the server, then exits 0. */
  exit: () => void;
  /** Default: `realExec`. Tests fake pnpm here. */
  exec?: Exec;
  now?: () => number;
}

/** `version()` reuses its last answer this long: the page polls it, and each answer spawns git. */
export const VERSION_INFO_TTL_MS = 5000;

export interface Updater {
  version(): Promise<VersionInfo>;
  /** `version()` after a fetch now (shared with one in flight; none inside the floor). */
  check(): Promise<VersionInfo>;
  /**
   * Resolves `{ upToDate }`, `{ restarting }` (then call `restart()`) or `{ swapped }` (a change
   * under apps/web/ and docs/ only: the new page is live, nothing restarts); throws UpdateError.
   */
  update(opts?: {
    auto?: boolean;
    /** Refuse (409, `held` set) a change that adds a symlink or gitlink, and pull exactly the commit checked. */
    refuseUnsafe?: boolean;
  }): Promise<{ upToDate: true } | { restarting: true } | { swapped: true }>;
  /**
   * The commits (`<sha> <subject>`) and changed paths from the running code to origin/main, as of
   * the last fetch; null when they cannot be read.
   */
  changes(): Promise<HeldRange | null>;
  /** Schedules the exit; the route calls it once the successful update flow has completed. */
  restart(): void;
  /**
   * update.log made safe to show (`cleanText`); a longer one keeps the whole lines in its last
   * `UPDATE_LOG_SHOWN_BYTES` bytes, after "…". null before any update; another read error throws.
   */
  log(): Promise<string | null>;
}

/**
 * `{CALL} is starting` for the first crew seat (config order) that is starting; null when none is.
 * A seat mid-turn does not refuse: its CLI runs under a keeper and keeps working through the
 * restart, and the new hub attaches to it. A start that is still in its checkout or install has no
 * keeper yet, so it does. What the supervisor holds in memory (`busy()`) counts first; the seat
 * rows are read only on a server that holds the crew lock, since another server's seats are not
 * this one's to wait for. Never throws, so `/api/version` never fails on the crew: a row read that
 * fails refuses with CREW_STATE_UNREADABLE.
 */
export function crewRefusal(
  config: CcConfig,
  supervisor: Pick<Supervisor, "status" | "busy">,
  seat: (seatId: string) => SeatSessionRow | null,
): string | null {
  try {
    const busy = new Map(supervisor.busy().map((b) => [b.seatId, b.state]));
    const enabled = supervisor.status().enabled;
    for (const a of configuredAgents(config)) {
      if (a.kind !== "crew") continue;
      const state = busy.get(a.id) ?? (enabled ? seat(a.id)?.state : undefined);
      if (state === "starting") return seatStarting(seatCallSign(a.id));
    }
    return null;
  } catch {
    return CREW_STATE_UNREADABLE;
  }
}

/** Who holds new runs while FLIGHT's Update waits for running turns (a `CliHold` owner). */
export const UPDATE_HOLD_OWNER = "hub-update";
/** What one FLIGHT call to Update waits for the running turns to end. */
export const UPDATE_QUIET_WAIT_MS = 2 * 60_000;
/** How often the wait looks at the crew. */
export const UPDATE_QUIET_POLL_MS = 1_000;
/** The hold on new runs lets go after this unless FLIGHT calls again: a missed call never stalls the crew. */
export const UPDATE_HOLD_MAX_MS = 15 * 60_000;
/**
 * Once FLIGHT has waited this long, its next call runs Update even with seats mid-turn: a
 * mid-turn seat keeps working under its keeper through the restart, so only a seat that is
 * starting still refuses (`crewRefusal`). A long turn can never keep an Update held for good. A
 * Claude keeper whose link drops in the restart is dialled again and never ended while it runs. A
 * Codex seat whose reattach is not confirmed in time is resumed, not failed.
 */
export const UPDATE_FORCE_AFTER_MS = 10 * 60_000;
/** The reason shown while new runs are held for Update. */
export const UPDATE_HOLD_TEXT =
  "Update is waiting for running turns to end; new runs start again as soon as it has run";

/** Holds new runs so FLIGHT's Update finds a quiet gap on a busy crew. */
export interface QuietGate {
  /**
   * Null once no seat but `except` is mid-turn or starting (the hold on new runs stays until
   * `release`); else, after at most UPDATE_QUIET_WAIT_MS, why Update must wait: the seat still
   * working. Each call re-arms the hold's lapse.
   */
  wait(busy: () => { seatId: string }[], except: string): Promise<string | null>;
  /** Ends the hold now and drops its lapse timer. */
  release(): void;
}

export function createQuietGate(
  hold: Pick<CliHold, "hold" | "release">,
  opts: { waitMs?: number; pollMs?: number; maxHoldMs?: number; forceAfterMs?: number } = {},
): QuietGate {
  const { waitMs = UPDATE_QUIET_WAIT_MS, pollMs = UPDATE_QUIET_POLL_MS } = opts;
  const maxHoldMs = opts.maxHoldMs ?? UPDATE_HOLD_MAX_MS;
  const forceAfterMs = opts.forceAfterMs ?? UPDATE_FORCE_AFTER_MS;
  let lapse: NodeJS.Timeout | undefined;
  /** When FLIGHT first had to wait, and its latest call; kept through a lapse so the bound holds. */
  let waitingSince: number | undefined;
  let lastCallAt = 0;
  const endHold = () => {
    clearTimeout(lapse);
    lapse = undefined;
    hold.release(UPDATE_HOLD_OWNER);
  };
  const release = () => {
    endHold();
    waitingSince = undefined;
  };
  return {
    release,
    async wait(busy, except) {
      const others = () => busy().filter((b) => b.seatId !== except);
      if (others().length === 0) return null;
      const at = Date.now();
      // a call long after the last one is a new Update, not the same wait
      if (waitingSince === undefined || at - lastCallAt > 2 * maxHoldMs) waitingSince = at;
      lastCallAt = at;
      if (at - waitingSince >= forceAfterMs) {
        // the hold now lasts until the route releases it (or the hub exits): an earlier call's
        // lapse must not end it while the pull, install and build run
        hold.hold(UPDATE_HOLD_TEXT, UPDATE_HOLD_OWNER);
        clearTimeout(lapse);
        lapse = undefined;
        return null;
      }
      hold.hold(UPDATE_HOLD_TEXT, UPDATE_HOLD_OWNER);
      clearTimeout(lapse);
      lapse = setTimeout(endHold, maxHoldMs);
      lapse.unref();
      const deadline = Date.now() + waitMs;
      for (;;) {
        const working = others()[0];
        if (working === undefined) return null;
        if (Date.now() >= deadline)
          return `${seatCallSign(working.seatId)} is still working: new runs are held until it ends (at most ${Math.round(maxHoldMs / 60_000)} minutes). Run Update again.`;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    },
  };
}

export interface AutoUpdateDeps {
  /** `updates.hub` is `auto`. */
  enabled: boolean;
  updater: Pick<Updater, "check" | "update" | "restart" | "changes">;
  /** Raises (a range) or clears (null) the Needs-you item for a range auto-Update holds. */
  held: (range: HeldRange | null) => void;
  /** Raises the operator's item for an Update only a person can run (pnpm needs a person, HEAD off main). */
  person?: (reason: string) => void;
  /** Why the hub may not restart now (a seat starting, the test lock held), or null. */
  blocked: () => string | null;
  /** The test lock is held (why), or null. */
  locked: () => string | null;
  /** HEAD of the checkout once Update has pulled. */
  headSha: () => Promise<string | null>;
  /** Writes the Activity line. */
  record: (text: string) => void;
}

export type AutoUpdateResult = "off" | "current" | "waiting" | "updated";

/**
 * `updates.hub: auto`: one check, run by the scheduler every VERSION_CHECK_MS. It applies only a
 * range whose every path is on AUTO_UPDATE_PATHS (the page and docs); anything else is held, with one
 * Needs-you item (`held`), for a person to run Update. `update({ auto: true })` checks the range
 * again after its own fetch and pulls exactly the commit it checked. When origin/main is
 * ahead and nothing Update refuses on applies (the check answers canUpdate; a busy crew is no
 * refusal for a web-only change), and the test lock is free, it runs the same `update()` the route does. The pull, install and build take minutes, so a
 * turn may have started meanwhile: the restart (and the `Updated to <sha> (auto)` line) waits, off
 * the tick, until `blocked()` is null, rechecked every VERSION_CHECK_FLOOR_MS. Anything that stops it (a refusal, the lock, an unreachable origin, a
 * failed step) is "waiting": the next check tries again. Never forces, never throws.
 */
export function createAutoUpdate(deps: AutoUpdateDeps): () => Promise<AutoUpdateResult> {
  return async () => {
    if (!deps.enabled) {
      deps.held(null);
      return "off";
    }
    try {
      const v = await deps.updater.check();
      if (!v.canUpdate && v.reason === UP_TO_DATE_MAIN) {
        deps.held(null);
        return "current";
      }
      if (!v.canUpdate && !(v.behind !== null && v.behind > 0)) return "waiting";
      // a preview, or a checkout Update would refuse anyway, raises nothing
      if (
        !v.canUpdate &&
        (v.reason === PREVIEW_SERVER ||
          v.reason === NOT_ON_MAIN ||
          v.reason === UNCOMMITTED_CHANGES)
      ) {
        // a preview never touches the live note; an off-main or dirty checkout can't be updated
        if (v.reason !== PREVIEW_SERVER) deps.held(null);
        return "waiting";
      }
      // only the allowlist goes live without a person; update() checks again after its own fetch
      const range = await deps.updater.changes();
      if (range === null) return "waiting";
      const held = heldPaths(range);
      if (held.length > 0) {
        deps.held({
          commits: range.commits,
          paths: held,
          ...(range.unsafePaths?.length ? { unsafePaths: range.unsafePaths } : {}),
        });
        return "waiting";
      }
      if (!v.canUpdate) return "waiting";
      if (deps.locked() !== null) return "waiting"; // update() itself refuses a busy crew unless the change is web-only
      let out: Awaited<ReturnType<Updater["update"]>>;
      try {
        out = await deps.updater.update({ auto: true }); // re-checks every refusal itself
      } catch (e) {
        if (e instanceof UpdateError && e.held !== undefined) deps.held(e.held);
        else if (
          e instanceof UpdateError &&
          (e.message === HUB_INSTALL_NEEDS_PERSON || e.message === HUB_HEAD_OFF_MAIN)
        )
          deps.person?.(e.message);
        throw e;
      }
      deps.held(null);
      if ("upToDate" in out) return "current";
      if ("swapped" in out) {
        deps.record(`Updated to ${(await deps.headSha()) ?? "main"} (auto, web only)`);
        return "updated";
      }
      const text = `Updated to ${(await deps.headSha()) ?? "main"} (auto)`;
      const go = () => {
        if (deps.blocked() !== null) {
          setTimeout(go, VERSION_CHECK_FLOOR_MS).unref();
          return;
        }
        deps.record(text);
        deps.updater.restart();
      };
      go();
      return "updated";
    } catch {
      return "waiting";
    }
  };
}

// no credential prompt: a remote that wants one fails instead of hanging until the timeout
const gitEnvironment = () => ({ ...gitEnv(process.env), GIT_TERMINAL_PROMPT: "0" });

/** Whether `ancestor` is in the history of `descendant` in `root`; false when either is unknown to git. */
export async function isAncestor(
  root: string,
  ancestor: string,
  descendant: string,
  exec: Exec = realExec,
): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/.test(ancestor) || !/^[0-9a-f]{40,64}$/.test(descendant)) return false;
  try {
    await exec("git", [...SAFE_CONFIG, "merge-base", "--is-ancestor", ancestor, descendant], {
      cwd: root,
      env: gitEnvironment(),
      timeoutMs: UPDATE_STEP_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

/** Every commit in the history of `head` in `root`, read once; null when git cannot list it. */
export async function commitsOf(
  root: string,
  head: string,
  exec: Exec = realExec,
): Promise<Set<string> | null> {
  if (!/^[0-9a-f]{40,64}$/.test(head)) return null;
  try {
    const out = await exec("git", [...SAFE_CONFIG, "rev-list", head], {
      cwd: root,
      env: gitEnvironment(),
      timeoutMs: UPDATE_STEP_TIMEOUT_MS,
    });
    return new Set(out.stdout.split("\n").filter((l) => l !== ""));
  } catch {
    return null;
  }
}

/** HEAD of `root` through the same safe git as Update (main.ts reads it once, at startup). */
export async function headSha(root: string, exec: Exec = realExec): Promise<string | null> {
  try {
    const r = await exec("git", [...SAFE_CONFIG, "rev-parse", "HEAD"], {
      cwd: root,
      env: gitEnvironment(),
      timeoutMs: UPDATE_STEP_TIMEOUT_MS,
    });
    const sha = r.stdout.trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export function createUpdater(deps: UpdaterDeps): Updater {
  const { root, logPath } = deps;
  const exec = deps.exec ?? realExec;
  const now = deps.now ?? Date.now;
  const web = (dir: string) => join(root, "apps", "web", dir);
  /**
   * What `behind` counts from: the code running, not a HEAD a failed update moved. A web-only
   * update does not restart the hub, so it moves this to the new head.
   */
  let running = deps.startSha;
  const base = () => running ?? "HEAD";

  /** Set from the start of an update until it fails; after a success the hub is going down. */
  let updating = false;
  let restartRecovery: NodeJS.Timeout | null = null;
  let fetchTriedAt: number | null = null;
  let checkedAt: number | null = null;
  /** Whether the last fetch attempt succeeded; null before any. */
  let fetchOk: boolean | null = null;
  /** The latest fetch error, retained so `/api/version` does not hide a local spawn failure. */
  let fetchError: string | null = null;
  let fetching: Promise<void> | null = null;

  const git = (args: string[]) =>
    exec("git", [...SAFE_CONFIG, ...args], {
      cwd: root,
      env: gitEnvironment(),
      timeoutMs: UPDATE_STEP_TIMEOUT_MS,
    });
  const gitOut = (args: string[]) => git(args).then((r) => r.stdout.trim());

  /** `git fetch origin main`; resolves whether it succeeded (and records when). */
  async function fetchMain(): Promise<{ ok: true } | { ok: false; error: unknown }> {
    fetchTriedAt = now();
    try {
      await git(["fetch", "origin", MAIN]);
      checkedAt = now();
      fetchOk = true;
      fetchError = null;
      return { ok: true };
    } catch (error) {
      fetchOk = false;
      fetchError = errText(error);
      return { ok: false, error };
    }
  }

  /** At most one fetch per VERSION_CHECK_MS; concurrent callers share one. */
  function cachedFetch(): Promise<void> {
    if (fetching) return fetching;
    if (updating) return Promise.resolve(); // see floorFetch
    if (fetchTriedAt !== null && now() - fetchTriedAt < VERSION_CHECK_MS) return Promise.resolve();
    fetching = fetchMain().then(() => {
      fetching = null;
    });
    return fetching;
  }

  /** A fetch now unless one is in flight (shared), too recent (the floor), or Update is running. */
  function floorFetch(): Promise<void> {
    if (fetching) return fetching;
    if (updating) return Promise.resolve(); // update() fetches for itself; no git beside the pull
    if (fetchTriedAt !== null && now() - fetchTriedAt < VERSION_CHECK_FLOOR_MS) {
      return Promise.resolve();
    }
    fetching = fetchMain().then(() => {
      fetching = null;
    });
    return fetching;
  }

  /**
   * The first reason Update may not run, or null. Reads the checkout; never fetches. `update()`
   * passes `self` because it has already claimed `updating`.
   */
  async function refusal(self = false, crew = true): Promise<string | null> {
    if (deps.preview) return PREVIEW_SERVER;
    if (updating && !self) return UPDATE_RUNNING;
    const branch = await gitOut(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => null);
    if (branch !== MAIN) return NOT_ON_MAIN;
    // untracked files count; a checkout that cannot report fails closed. No optional locks: a
    // status never takes index.lock in the live checkout (where the operator may be running git).
    const status = await gitOut(["--no-optional-locks", "status", "--porcelain"]).catch(() => null);
    if (status !== "") return UNCOMMITTED_CHANGES;
    return crew ? deps.crewRefusal() : null;
  }

  /** The commits and changed paths from the running code to `to`; null when git cannot say. */
  async function changes(to = `origin/${MAIN}`): Promise<HeldRange | null> {
    try {
      // -z and no renames: a file moved out of hub code names both its old and new path
      const [names, raw, log] = await Promise.all([
        git(["diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", base(), to]),
        git(["diff", "--raw", "-z", "--no-renames", "--ignore-submodules=none", base(), to]),
        gitOut(["log", "--format=%h %s", `${base()}..${to}`]),
      ]);
      const entries = raw.stdout.split("\0");
      const unsafePaths: string[] = [];
      for (let i = 0; i < entries.length - 1; i += 2) {
        const modes = entries[i]?.slice(1).split(" ").slice(0, 2) ?? [];
        const path = entries[i + 1];
        if (path !== undefined && modes.some((m) => m === "120000" || m === "160000")) {
          unsafePaths.push(path);
        }
      }
      return {
        commits: log.split("\n").filter((l) => l !== ""),
        paths: names.stdout.split("\0").filter((p) => p !== ""),
        ...(unsafePaths.length > 0 ? { unsafePaths } : {}),
      };
    } catch {
      return null;
    }
  }

  /** Whether every path changed from the running code to origin/main is web or docs; false if unreadable. */
  async function webOnly(to = `origin/${MAIN}`): Promise<boolean> {
    const range = await changes(to);
    if (range === null) return false;
    const { paths } = range;
    return paths.length > 0 && paths.every((p) => WEB_ONLY_PREFIXES.some((x) => p.startsWith(x)));
  }

  /** Commits on origin/main that `from` lacks; null when they cannot be counted. */
  async function behind(from: string): Promise<number | null> {
    try {
      const n = Number(await gitOut(["rev-list", "--count", `${from}..origin/${MAIN}`]));
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    } catch {
      return null;
    }
  }

  // update.log: a write that fails never stops the update
  const log = (text: string) => appendFile(logPath, text).catch(() => {});
  async function startLog(): Promise<void> {
    try {
      await writeFile(logPath, `update started ${new Date(now()).toISOString()}\n`, {
        mode: 0o600,
      });
      await chmod(logPath, 0o600); // tighten a log that already existed
    } catch {
      // see log()
    }
  }

  const outputOf = (e: unknown) => {
    const x = e as { stdout?: unknown; stderr?: unknown; killed?: boolean };
    return `${String(x?.stdout ?? "")}${String(x?.stderr ?? "")}${x?.killed ? "timed out\n" : ""}`;
  };

  /**
   * The hub's modules were normally installed from an operator shell, not from a crew checkout.
   * Reusing the crew's private store makes pnpm regard them as incompatible and offer to purge
   * them. `.modules.yaml` records the exact store pnpm used; its `storeDir` ends in `v<major>`,
   * while pnpm's setting names its parent directory.
   */
  async function hubInstallEnv(): Promise<NodeJS.ProcessEnv> {
    const env = installEnv(root);
    try {
      const modules = parseJson<unknown>(
        await readFile(join(root, "node_modules", ".modules.yaml"), "utf8"),
        undefined,
        rethrowJson,
      ) as { storeDir?: unknown };
      if (typeof modules.storeDir === "string" && /[/\\]v\d+$/.test(modules.storeDir)) {
        env[PNPM_STORE_ENV] = dirname(modules.storeDir);
      }
    } catch {
      // A first install has no modules metadata. pnpm uses its normal configured store.
      delete env[PNPM_STORE_ENV];
    }
    return env;
  }

  /** Runs one fixed command, logging it and its output; a failure becomes "update failed at …". */
  async function step(
    name: UpdateStep,
    file: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    const shown = file === "git" ? args.slice(SAFE_CONFIG.length) : args;
    await log(`\n$ ${[file, ...shown].join(" ")}\n`);
    try {
      const r = await exec(file, args, { cwd: root, env, timeoutMs: UPDATE_STEP_TIMEOUT_MS });
      await log(r.stdout + r.stderr);
    } catch (e) {
      await log(`${outputOf(e)}failed: ${errText(e)}\n`);
      throw new UpdateError(500, updateFailed(name), { cause: e });
    }
  }

  async function build(): Promise<void> {
    const next = web(WEB_OUTDIR_NEXT);
    await rm(next, { recursive: true, force: true });
    try {
      await step("build", "pnpm", ["--filter", "@mc/web", "build"], {
        ...installEnv(root),
        MC_WEB_OUTDIR: WEB_OUTDIR_NEXT,
      });
      try {
        await access(join(next, "index.html"));
      } catch (e) {
        await log(`failed: the build wrote no ${WEB_OUTDIR_NEXT}/index.html\n`);
        throw new UpdateError(500, updateFailed("build"), { cause: e });
      }
    } catch (e) {
      await rm(next, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }

  /** dist → dist-prev, dist-next → dist, then dist-prev removed; put back if the second fails. */
  async function swap(): Promise<void> {
    const [dist, next, prev] = [web(WEB_OUTDIR), web(WEB_OUTDIR_NEXT), web(WEB_OUTDIR_PREV)];
    await log(`\nswap ${WEB_OUTDIR_NEXT} into ${WEB_OUTDIR}\n`);
    try {
      await rm(prev, { recursive: true, force: true });
      let moved = false;
      try {
        await rename(dist, prev);
        moved = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; // no dist yet
      }
      try {
        await rename(next, dist);
      } catch (e) {
        if (moved) {
          await rename(prev, dist).catch((x: unknown) =>
            log(`could not put ${WEB_OUTDIR_PREV} back as ${WEB_OUTDIR}: ${errText(x)}\n`),
          );
        }
        throw e;
      }
    } catch (e) {
      await log(`failed: ${errText(e)}\n`);
      throw new UpdateError(500, updateFailed("swap"), { cause: e });
    }
    // the new dist is in place: a leftover dist-prev is only untidy (the next swap clears it)
    await rm(prev, { recursive: true, force: true }).catch((e: unknown) =>
      log(`could not remove ${WEB_OUTDIR_PREV}: ${errText(e)}\n`),
    );
  }

  /** The last answer `version()` gave and when; `check()` and `update()` drop it. */
  let shown: { at: number; checkedAt: number | null; value: Promise<VersionInfo> } | null = null;

  /** `info()`, remembered for `version()`. */
  function read(): Promise<VersionInfo> {
    const value = info();
    shown = { at: now(), checkedAt, value };
    value.catch(() => {
      if (shown?.value === value) shown = null;
    });
    return value;
  }

  /**
   * What `version()` and `check()` answer, without fetching. Refusals come first (preview,
   * running, branch, dirty, crew); only a hub free to update reads as up to date: nothing behind
   * on origin/main and HEAD still the SHA it started on (no pulled-but-unrestarted update).
   */
  async function info(): Promise<VersionInfo> {
    const [sha, n, other, head] = await Promise.all([
      running ?? gitOut(["rev-parse", "HEAD"]).catch(() => ""),
      behind(base()),
      refusal(false, false),
      running === null ? Promise.resolve(null) : gitOut(["rev-parse", "HEAD"]).catch(() => null),
    ]);
    // a web-only change waits for no seat
    const reason = other ?? ((await webOnly()) ? null : deps.crewRefusal());
    const current = n === 0 && (running === null || head === running);
    const why =
      reason ??
      (fetchOk === false
        ? originUnreachable(checkedAt, fetchFailureReason(fetchError))
        : current
          ? UP_TO_DATE_MAIN
          : null);
    return { sha, behind: n, checkedAt, canUpdate: why === null, reason: why };
  }

  return {
    async version() {
      if (!deps.preview) await cachedFetch();
      // the page polls this: answer from the last read inside the window, so it spawns no git
      if (shown !== null && now() - shown.at < VERSION_INFO_TTL_MS && shown.checkedAt === checkedAt)
        return shown.value;
      return read();
    },

    async check() {
      shown = null;
      if (!deps.preview) {
        await floorFetch();
        // while an update runs nothing was fetched, and the answer is UPDATE_RUNNING anyway
        if (fetchOk === false && !updating) {
          const reason = fetchFailureReason(fetchError);
          throw new UpdateError(502, originUnreachable(checkedAt, reason), {
            checkedAt,
            fetchError: reason,
          });
        }
      }
      return read();
    },

    changes: () => changes(),

    async update(opts) {
      shown = null;
      if (updating) throw new UpdateError(409, UPDATE_RUNNING);
      updating = true;
      let logStarted = false;
      try {
        const reason = await refusal(true, false); // the crew's turn comes once the change is known
        if (reason !== null) throw new UpdateError(409, reason);
        await startLog();
        logStarted = true;
        if (fetching) await fetching; // a version() fetch in flight: never two at once
        await log(`\n$ git fetch origin ${MAIN}\n`);
        const fetched = await fetchMain();
        if (!fetched.ok) {
          await log(`${outputOf(fetched.error)}failed: ${errText(fetched.error)}\n`);
          throw new UpdateError(500, updateFailed("fetch"), { cause: fetched.error });
        }
        // from the code running, and from the checkout (a failed update may have pulled already)
        const [sinceStart, toPull, head] = await Promise.all([
          behind(base()),
          behind("HEAD"),
          gitOut(["rev-parse", "HEAD"]).catch(() => null),
        ]);
        if (sinceStart === null || toPull === null) {
          await log(`failed: cannot count the commits on origin/${MAIN}\n`);
          throw new UpdateError(500, updateFailed("fetch"));
        }
        const pulledNotRestarted = running !== null && head !== running;
        if (sinceStart === 0 && !pulledNotRestarted) {
          await log("up to date\n");
          updating = false;
          return { upToDate: true };
        }
        // auto: what was fetched is checked, and exactly that commit is pulled below
        let checked: string | null = null;
        if (opts?.auto === true) {
          const tip = await gitOut(["rev-parse", `origin/${MAIN}`]).catch(() => null);
          if (tip === null || !/^[0-9a-f]{40,64}$/.test(tip)) {
            throw new UpdateError(409, HUB_CODE_NEEDS_PERSON);
          }
          const [range, local, ancestor] = await Promise.all([
            changes(tip),
            changes("HEAD"),
            git(["merge-base", "--is-ancestor", "HEAD", tip]).then(
              () => true,
              () => false,
            ),
          ]);
          if (range === null || local === null) {
            await log("failed: cannot read the range auto-Update would apply\n");
            throw new UpdateError(409, HUB_CODE_NEEDS_PERSON);
          }
          const held = [...new Set([...heldPaths(range), ...heldPaths(local)])];
          const unsafe = [...new Set([...(range.unsafePaths ?? []), ...(local.unsafePaths ?? [])])];
          if (held.length > 0) {
            await log(`held for a person: ${held.join(", ")}\n`);
            throw new UpdateError(409, HUB_CODE_NEEDS_PERSON, {
              held: {
                commits: [...new Set([...range.commits, ...local.commits])],
                paths: held,
                ...(unsafe.length > 0 ? { unsafePaths: unsafe } : {}),
              },
            });
          }
          // HEAD on tip's history and both ranges checked: a retry after a failed install or build
          // (HEAD already pulled, not yet restarted) goes through
          if (!ancestor) {
            await log("failed: HEAD is not on origin/main's history\n");
            throw new UpdateError(409, HUB_HEAD_OFF_MAIN);
          }
          checked = tip;
        } else if (opts?.refuseUnsafe === true) {
          // FLIGHT's run: only a person applies a shortcut, so check what was fetched and pull that commit
          const tip = await gitOut(["rev-parse", `origin/${MAIN}`]).catch(() => null);
          if (tip === null || !/^[0-9a-f]{40,64}$/.test(tip)) {
            throw new UpdateError(409, HUB_CODE_NEEDS_PERSON);
          }
          const [range, local] = await Promise.all([changes(tip), changes("HEAD")]);
          if (range === null || local === null) {
            await log("failed: cannot read the range Update would apply\n");
            throw new UpdateError(409, HUB_CODE_NEEDS_PERSON);
          }
          const unsafe = [...new Set([...(range.unsafePaths ?? []), ...(local.unsafePaths ?? [])])];
          if (unsafe.length > 0) {
            await log(`held for a person: a shortcut or submodule at ${unsafe.join(", ")}\n`);
            throw new UpdateError(409, HUB_UNSAFE_NEEDS_PERSON, {
              held: {
                commits: [...new Set([...range.commits, ...local.commits])],
                paths: [...new Set([...range.paths, ...local.paths])],
                unsafePaths: unsafe,
              },
            });
          }
          // the same guard as auto: a checkout off main's history fails the pull, so say why instead
          const ancestor = await git(["merge-base", "--is-ancestor", "HEAD", tip]).then(
            () => true,
            () => false,
          );
          if (!ancestor) {
            await log("failed: HEAD is not on origin/main's history\n");
            throw new UpdateError(409, HUB_HEAD_OFF_MAIN);
          }
          checked = tip;
        }
        // a web-only change leaves the seats alone: no wait for them, no restart
        const webChange = await webOnly(checked ?? `origin/${MAIN}`);
        if (!webChange) {
          const busy = deps.crewRefusal();
          if (busy !== null) throw new UpdateError(409, busy);
        }
        if (toPull > 0 && checked !== null) {
          // the commit that was checked, not whatever origin/main is by now
          const tip = await gitOut(["rev-parse", `origin/${MAIN}`]).catch(() => null);
          if (tip !== checked) {
            await log("failed: origin/main moved after the check\n");
            throw new UpdateError(409, HUB_CODE_NEEDS_PERSON);
          }
          await step("pull", "git", [...SAFE_CONFIG, "merge", "--ff-only", checked], {
            ...gitEnvironment(),
          });
        } else if (toPull > 0) {
          await step("pull", "git", [...SAFE_CONFIG, "pull", "--ff-only", "origin", MAIN], {
            ...gitEnvironment(),
          });
        } else {
          await log(`\nHEAD is already origin/${MAIN}'s; not restarted since: no pull\n`);
        }
        try {
          await step("install", "pnpm", ["install", "--frozen-lockfile"], await hubInstallEnv());
        } catch (e) {
          if (
            e instanceof UpdateError &&
            outputOf(e.cause).includes("ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY")
          ) {
            await log(`held for a person: pnpm asked to purge node_modules\n`);
            throw new UpdateError(409, HUB_INSTALL_NEEDS_PERSON, { cause: e });
          }
          throw e;
        }
        await build();
        await swap();
        if (webChange) {
          await log("\ndone; web-only update; not restarting\n");
          if (running !== null) {
            running = (await gitOut(["rev-parse", "HEAD"]).catch(() => null)) ?? running;
          }
          updating = false;
          return { swapped: true };
        }
        await log("\ndone; restarting\n");
        return { restarting: true };
      } catch (e) {
        updating = false;
        if (e instanceof UpdateError) {
          // after the log started, a refusal says why in it too, so the page can show the log
          if (logStarted) {
            if (e.status === 409) await log(`held: ${e.message}\n`);
            e.logged = true;
          }
          throw e;
        }
        await log(`failed: ${errText(e)}\n`);
        const failed = new UpdateError(500, UPDATE_FAILED, { cause: e });
        failed.logged = logStarted;
        throw failed;
      }
    },

    async log() {
      // only the file's end is read: a failed step's output can make the log tens of MB
      let fh: Awaited<ReturnType<typeof open>>;
      try {
        fh = await open(logPath, "r");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; // no update has run
        throw e;
      }
      try {
        const { size } = await fh.stat();
        if (size <= UPDATE_LOG_SHOWN_BYTES) {
          const all = Buffer.alloc(size);
          const { bytesRead } = await fh.read(all, 0, size, 0);
          return cleanText(all.subarray(0, bytesRead).toString("utf8"), UPDATE_LOG_SHOWN_BYTES);
        }
        // one byte more than shown: a newline there means the tail starts on a whole line
        const buf = Buffer.alloc(UPDATE_LOG_SHOWN_BYTES + 1);
        const { bytesRead } = await fh.read(buf, 0, buf.length, size - buf.length);
        // a log rewritten since the stat (a new update started) is shorter: show what was read
        const tail = buf.subarray(1, Math.max(1, bytesRead)).toString("utf8");
        const shown = buf[0] === 0x0a ? tail : fromWholeLine(tail);
        return `…\n${cleanText(shown, UPDATE_LOG_SHOWN_BYTES)}`;
      } finally {
        await fh.close();
      }
    },

    restart() {
      setTimeout(deps.exit, UPDATE_EXIT_DELAY_MS);
      if (restartRecovery !== null) return;
      restartRecovery = setTimeout(() => {
        restartRecovery = null;
        updating = false;
        void log(
          `restart did not stop the hub after ${UPDATE_EXIT_DELAY_MS + UPDATE_RESTART_GRACE_MS}ms; clearing update state\n`,
        );
      }, UPDATE_EXIT_DELAY_MS + UPDATE_RESTART_GRACE_MS);
      restartRecovery.unref();
    },
  };
}

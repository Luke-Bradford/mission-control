/**
 * The driver for one crew process: a long-lived `claude -p` speaking stream-json both ways (spike
 * docs/spikes/2026-10-20-runtime-stream-json.md). The CLI is owned by a keeper (`keeper.ts`), a
 * detached process that outlives the hub; this driver speaks to the keeper's socket, writes user
 * lines and control requests through it, and reports typed events from the stdout lines the keeper
 * numbers and replays. A crew process may misbehave (die mid-line, never answer, print junk):
 * nothing here throws from an event handler or leaves a promise pending once the process is gone.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import {
  CONTROL_TIMEOUT_MS,
  type ControlSubtype,
  isObj,
  MC_MCP_SERVER,
  type SessionEvent,
  STDERR_TEXT_MAX,
  STOP_GRACE_MS,
} from "@mc/core";
import { CLAUDE_COMMAND } from "../cli/version.ts";
import { parseJson, rethrowJson } from "../json.ts";
import { cleanText } from "../repo/clean.ts";
import { STREAM_EVENT_PREFIX } from "../run/streamjson.ts";
import { toolResultBytes } from "../telemetry/prompt-cost.ts";
import { sleep, str } from "../util.ts";
import {
  CLI_PID_FILE,
  endKeeper,
  KEEPER_LOG_FILE,
  KEEPER_PID_FILE,
  KEEPER_PROTOCOL_VERSION,
  KEEPER_SOCKET,
  KEEPER_SOCKET_PATH_MAX,
  KEEPER_SPEC_FILE,
  type KeeperExit,
  type KeeperHello,
  type KeeperSpec,
  pidAlive,
  processInfo,
  readKeeperExit,
  readKeeperSecret,
  readPidFile,
  readPidStamp,
} from "./keeper.ts";

export type { SessionEvent };

/** Whether an init line lists `mc` as still pending (it has not said whether its tools loaded). */
export function mcpLoadPending(ev: unknown): boolean {
  if (!isObj(ev) || ev.type !== "system" || ev.subtype !== "init") return false;
  return (
    Array.isArray(ev.mcp_servers) &&
    ev.mcp_servers.some((e) => isObj(e) && e.name === MC_MCP_SERVER && e.status === "pending")
  );
}

/**
 * The failed MCP servers an init line reports when `mc` is one of them (a Claude without its
 * `mc` tools cannot commit, test or report); null when `mc` loaded or the line is no init.
 * Reads `mcp_servers` entries with a failed status and a `failedMcpServers` list.
 */
export function mcpLoadFailure(ev: unknown): string[] | null {
  if (!isObj(ev) || ev.type !== "system" || ev.subtype !== "init") return null;
  const failed = new Set<string>();
  const entries = (v: unknown) => (Array.isArray(v) ? v : []);
  for (const e of entries(ev.mcp_servers)) {
    if (isObj(e) && e.status === "failed" && typeof e.name === "string") failed.add(e.name);
  }
  for (const e of entries(ev.failedMcpServers)) {
    if (isObj(e) && typeof e.name === "string") failed.add(e.name);
  }
  return failed.has(MC_MCP_SERVER) ? [...failed] : null;
}

/** How long `startSession` waits for the keeper it spawned to listen. */
export const KEEPER_CONNECT_MS = 10_000;
/** How long a connected keeper may take to send its hello. */
export const KEEPER_HELLO_MS = 5000;
/** How long `attachSession` tries to connect to a keeper whose pid is alive. */
const ATTACH_CONNECT_MS = 2000;
/** How long `attachSession` waits for the pids of a keeper that has exited to go. */
const EXITED_WAIT_MS = 5000;
const CONNECT_RETRY_MS = 25;
/** How many times one session takes back a socket its keeper dropped while the keeper still runs. */
export const KEEPER_REDIAL_MAX = 3;
/** A link that held this long starts the redial count over. */
const KEEPER_REDIAL_STABLE_MS = 60_000;

export interface SessionInput {
  /** Default `"claude"`; tests pass `process.execPath` with the fake CLI as the first argument. */
  command?: string;
  args: string[];
  cwd: string;
  /** Every stdout line is appended here by the keeper (mode 0600 when created). */
  transcriptPath: string;
  env?: NodeJS.ProcessEnv;
  /** Inherited by the keeper and CLI, never written into spec.json. */
  privateEnv?: Record<string, string>;
  /** The node that runs the keeper, and the keeper's entry file. */
  node: string;
  entry: string;
  /** The run's keeper folder: made here (mode 0700), emptied first. */
  dir: string;
  /** This keeper's id: the hub's cursor is only good for the keeper it was taken from. */
  spawn: string;
  /** The CLI's own session id (`--session-id` or `--resume`): `endKeeper` knows the CLI's process by it. */
  cliSessionId: string;
  /** Where `endKeeper` says which pids it left alone; default: nowhere. */
  log?: (msg: string) => void;
  /** Defaults CONTROL_TIMEOUT_MS and STOP_GRACE_MS; tests shorten them. */
  controlTimeoutMs?: number;
  stopGraceMs?: number;
  /** Default the module caps on a partial line; tests shrink them. */
  stdoutLineMax?: number;
  stderrLineMax?: number;
}

export class SessionControlError extends Error {
  readonly kind: "ended" | "timeout" | "refused";
  constructor(kind: "ended" | "timeout" | "refused", message: string) {
    super(message);
    this.name = "SessionControlError";
    this.kind = kind;
  }
}

export interface CrewSession {
  /**
   * Writes one user line; throws `session ended` once the process is gone or closing. A session
   * that types the line into a prompt later (cmux) returns a promise: true once it is typed, false
   * if the session ends first. One that returns nothing has handed the line to the CLI.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: the stream drivers return nothing, as before.
  send(text: string): Promise<boolean> | void;
  /** Resolves with the response; rejects a typed SessionControlError. onSuccess runs before resolution. */
  control(subtype: ControlSubtype, opts?: { onSuccess?: () => void }): Promise<unknown>;
  /**
   * Ends stdin; SIGTERM after the grace period, SIGKILL after a second one. Resolves with the exit
   * code (null when a signal ended it).
   */
  close(): Promise<number | null>;
  /**
   * Lets go of the keeper without ending the process: the socket is closed, pending controls are
   * rejected `session ended` and no event is emitted. The process keeps running.
   */
  detach(): void | Promise<void>;
  on(listener: (e: SessionEvent) => void): () => void;
  readonly pid: number | undefined;
  readonly alive: boolean;
  /** Resolves once the keeper answered (or the session ended without it): `alive` is then the truth. */
  readonly ready: Promise<void>;
  /** The keeper line this driver has read up to: the next one wanted. */
  readonly lines: number;
  /**
   * Resolves once the `close` line has been handed to the socket, or the session has ended or been
   * detached without sending one: a hub that is exiting waits on it, so a Stop is not lost.
   */
  readonly closeSent: Promise<void>;
}

type Json = Record<string, unknown>;

/** The keeper transport, shared by the Claude stream and Codex RPC drivers. */
export interface KeeperSession extends CrewSession {
  write(message: Json, user?: boolean, deliveryId?: string): void;
  onLine(listener: (line: string) => void): () => void;
}

export interface KeeperSessionInput extends SessionInput {
  turnEnd?: "claude" | "codex";
  marker?: string;
  /** Write private run files after the folder is made, before the keeper spawns. */
  prepare?: (dir: string) => void;
}

/**
 * The longest partial stdout line kept, in characters (not bytes); a longer one is dropped, never
 * half-written.
 */
const STDOUT_LINE_MAX = 64 * 1024 * 1024;
/** The longest partial stderr line kept, in characters (not bytes); only its last ones are. */
const STDERR_LINE_MAX = 64 * 1024;

interface Pending {
  onSuccess?: () => void;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** Splits a socket's data into lines; lines that come while no handler is set wait for the next one. */
function lineReader(sock: Socket) {
  let buf = "";
  let handler: ((line: string) => void) | null = null;
  const queued: string[] = [];
  sock.setEncoding("utf8");
  sock.on("data", (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (handler) handler(line);
      else queued.push(line);
    }
  });
  return {
    set(h: ((line: string) => void) | null) {
      handler = h;
      while (h && queued.length > 0 && handler === h) h(queued.shift() as string);
    },
  };
}
type LineReader = ReturnType<typeof lineReader>;

/** Whether the run folder's keeper process is still the keeper that owns this folder. */
function keeperRuns(dir: string): boolean {
  const stamp = readPidStamp(dir, KEEPER_PID_FILE);
  if (stamp === null || !pidAlive(stamp.pid)) return false;
  const info = processInfo(stamp.pid);
  return (
    info !== null &&
    info.startedAt <= stamp.mtimeMs &&
    info.command.includes("keeper-cli") &&
    info.command.includes(dir)
  );
}

/** Connects to the keeper's socket, retrying for ATTACH_CONNECT_MS; null when it never answers. */
async function dialKeeper(dir: string): Promise<Socket | null> {
  const socketPath = join(dir, KEEPER_SOCKET);
  let sock: Socket | null = null;
  for (const t0 = Date.now(); sock === null && Date.now() - t0 < ATTACH_CONNECT_MS; ) {
    sock = await new Promise<Socket | null>((resolve) => {
      const s = connect(socketPath);
      s.once("connect", () => resolve(s));
      s.once("error", () => {
        s.destroy();
        setTimeout(() => resolve(null), CONNECT_RETRY_MS);
      });
    });
  }
  return sock;
}

/** The first line `reader` gets within KEEPER_HELLO_MS; null when none comes. */
function firstLine(reader: LineReader): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      reader.set(null);
      resolve(null);
    }, KEEPER_HELLO_MS);
    reader.set((line) => {
      clearTimeout(timer);
      reader.set(null);
      resolve(line);
    });
  });
}

/** The first line of `reader` as a hello's version: null when it is not a hello (or not JSON). */
function parseHello(line: string): KeeperHello | { version: number | null } {
  try {
    const v: unknown = parseJson<unknown>(line, undefined, rethrowJson);
    if (isObj(v) && v.t === "hello") {
      const version = typeof v.version === "number" ? v.version : null;
      if (version === KEEPER_PROTOCOL_VERSION) {
        const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
        return {
          t: "hello",
          version,
          spawn: typeof v.spawn === "string" ? v.spawn : "",
          pid: n(v.pid),
          cliPid: typeof v.cliPid === "number" ? v.cliPid : null,
          lines: n(v.lines),
          awaiting: v.awaiting === true,
          parsedResults: v.parsedResults === true,
        };
      }
      return { version };
    }
  } catch {
    // not JSON
  }
  return { version: null };
}
const isHello = (h: KeeperHello | { version: number | null }): h is KeeperHello => "t" in h;

/** The session's state and events, over a keeper socket that `link` brings (or never does). */
function createDriver(i: {
  dir: string;
  controlTimeoutMs: number;
  stopGraceMs: number;
  /** Emit `attached` once the replay is in. */
  announce: boolean;
  raw?: boolean;
  /** The keeper's secret, said in the hello; null for an older keeper whose spec has none. */
  secret: string | null;
  log?: (msg: string) => void;
}) {
  const listeners = new Set<(e: SessionEvent) => void>();
  const pending = new Map<string, Pending>();
  const lineListeners = new Set<(line: string) => void>();
  let sock: Socket | null = null;
  let hello: KeeperHello | null = null;
  /** Messages for the keeper written before the socket is linked, and who is told when each is written. */
  const outbox: { obj: Json; done?: () => void }[] = [];
  let alive = true;
  let finished = false;
  let detached = false;
  let stdinEnded = false;
  let redialed = 0;
  /** When the socket in use was linked. */
  let linkedAt = 0;
  /** The keeper said a newer hub has replaced this one. */
  let handedOff = false;
  let inTurn = false;
  let announced = false;
  /** The next keeper line wanted. */
  let next = 0;
  let resolveExit: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((r) => {
    resolveExit = r;
  });
  let resolveReady: () => void = () => {};
  const ready = new Promise<void>((r) => {
    resolveReady = r;
  });
  let resolveCloseSent: () => void = () => {};
  const closeSent = new Promise<void>((r) => {
    resolveCloseSent = r;
  });

  const emit = (e: SessionEvent) => {
    if (detached) return;
    for (const fn of [...listeners]) {
      try {
        fn(e);
      } catch {
        // one broken listener must not stop the others, or the stream
      }
    }
  };

  /** Writes a line to the keeper; `done` is called once the socket has taken it (at once when it cannot). */
  const transmit = (obj: Json, done?: () => void) => {
    if (sock === null) outbox.push({ obj, done });
    else if (sock.destroyed || !sock.writable || sock.writableEnded) done?.();
    else sock.write(`${JSON.stringify(obj)}\n`, () => done?.());
  };

  const rejectPending = () => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new SessionControlError("ended", "session ended"));
    }
  };

  const stderrText = (text: string) => {
    const t = cleanText(text, STDERR_TEXT_MAX).trim();
    if (t !== "") emit({ kind: "stderr", text: t });
  };

  /** Reports the exit, once. A line cut off by the exit was kept by the keeper but never sent. */
  function end(info: { code: number | null; signal: string | null; retake?: true }): void {
    if (finished) return;
    finished = true;
    alive = false;
    rejectPending();
    resolveReady();
    resolveCloseSent();
    emit({
      kind: "exit",
      code: info.code,
      signal: info.signal,
      ...(info.retake ? { retake: true as const } : {}),
    });
    resolveExit(info.code);
  }

  function stdoutLine(line: string): void {
    emit({ kind: "output", at: Date.now() });
    if (i.raw) {
      for (const fn of [...lineListeners]) fn(line);
      return;
    }
    if (!line.startsWith("{") || line.startsWith(STREAM_EVENT_PREFIX)) return;
    let ev: unknown;
    try {
      ev = parseJson<unknown>(line, undefined, rethrowJson);
    } catch {
      return;
    }
    if (!isObj(ev)) return;
    if (ev.type === "system" && ev.subtype === "init") {
      const failed = mcpLoadFailure(ev);
      if (failed !== null) emit({ kind: "mcp-load-failed", servers: failed });
      else if (mcpLoadPending(ev)) emit({ kind: "mcp-load-pending" });
      const sessionId = str(ev.session_id);
      const model = str(ev.model);
      if (sessionId !== null) {
        emit({ kind: "init", sessionId, model: model === null ? null : cleanText(model, 200) });
      }
    } else if (ev.type === "assistant" || (ev.type === "tool_progress" && ev.heartbeat !== true)) {
      if (!inTurn) {
        inTurn = true;
        emit({ kind: "turn-start" });
      }
    } else if (ev.type === "user" && isObj(ev.message) && Array.isArray(ev.message.content)) {
      // a tool call has ended (the CLI echoes each tool_result as a user line)
      for (const c of ev.message.content) {
        const id = isObj(c) && c.type === "tool_result" ? str(c.tool_use_id) : null;
        if (id !== null) {
          emit({ kind: "tool-result", toolUseId: id, bytes: toolResultBytes(c.content) });
        }
      }
    } else if (ev.type === "result") {
      inTurn = false;
      const stopReason = str(ev.stop_reason);
      emit({
        kind: "result",
        isError: ev.is_error === true,
        stopReason: stopReason === null ? null : cleanText(stopReason, 200),
      });
    } else if (ev.type === "rate_limit_event") {
      const info = ev.rate_limit_info;
      const status = isObj(info) ? str(info.status) : null;
      if (isObj(info) && status !== null) {
        const resetsAt = info.resetsAt;
        emit({
          kind: "rate-limit",
          status: cleanText(status, 200),
          resetsAt:
            typeof resetsAt === "number" && Number.isFinite(resetsAt) ? resetsAt * 1000 : null,
        });
      }
    } else if (ev.type === "control_response" && isObj(ev.response)) {
      const r = ev.response;
      const id = str(r.request_id);
      const p = id === null ? undefined : pending.get(id);
      if (id === null || p === undefined) return;
      pending.delete(id);
      clearTimeout(p.timer);
      if (r.subtype === "success") {
        p.onSuccess?.();
        p.resolve(r.response);
      } else
        p.reject(
          new SessionControlError(
            "refused",
            cleanText(str(r.error) ?? "control request failed", 200),
          ),
        );
    }
  }

  const announceIfCaughtUp = () => {
    if (!i.announce || announced || hello === null || next < hello.lines) return;
    announced = true;
    emit({ kind: "attached", awaiting: hello.awaiting });
  };

  function onLine(text: string): void {
    if (finished || detached) return;
    let m: unknown;
    try {
      m = parseJson<unknown>(text, undefined, rethrowJson);
    } catch {
      return;
    }
    if (!isObj(m)) return;
    if (m.t === "out" && typeof m.n === "number" && typeof m.line === "string") {
      if (m.n < next) return; // a line already read
      next = m.n + 1;
      stdoutLine(m.line);
      announceIfCaughtUp();
    } else if (m.t === "err" && typeof m.text === "string") {
      stderrText(m.text);
    } else if (m.t === "handoff") {
      handedOff = true;
    } else if (m.t === "exit") {
      end({
        code: typeof m.code === "number" ? m.code : null,
        signal: typeof m.signal === "string" ? m.signal : null,
      });
    }
  }

  /**
   * The keeper's socket closed without an `exit`. A newer hub that replaced us (`handoff`) owns the
   * keeper now: this session lets go and neither dials back nor ends anything. A keeper that still
   * runs and dropped us unexplained is dialled again, a few times in a row (the count starts over
   * after a link that held); if it will not take us back it is left alone, never ended: its CLI may
   * be mid-turn for another hub. Only a keeper that is gone is cleaned up by its pids (nothing may be
   * left running), and the exit it left is reported; with none left, the exit says the keeper was
   * lost, which the supervisor resumes instead of failing the run.
   *
   * It used to end the keeper on any close without an `exit`, alive or not (SIGTERM to the keeper
   * and the CLI: exit 143, "the keeper ended unexpectedly"). A forced Update ended INCO-1's mid-turn
   * run that way when its link dropped (#1912).
   */
  async function lost(): Promise<void> {
    if (finished || detached) return;
    if (handedOff) {
      session.detach();
      return;
    }
    if (keeperRuns(i.dir)) {
      if (Date.now() - linkedAt > KEEPER_REDIAL_STABLE_MS) redialed = 0;
      while (redialed < KEEPER_REDIAL_MAX) {
        redialed++;
        if (await redial()) return;
        if (finished || detached) return;
        if (handedOff) return session.detach();
        if (!keeperRuns(i.dir)) break;
      }
      if (keeperRuns(i.dir)) {
        i.log?.(`${i.dir}: the keeper runs but would not take the hub back; leaving it`);
        // The supervisor takes this session back. It can attach the still-running keeper again,
        // and, unlike a quiet detach, this wakes the engine if recovery must resume the run.
        end({ code: null, signal: null, retake: true });
        return;
      }
    }
    stderrText("the keeper ended unexpectedly");
    await endKeeper(i.dir, i.stopGraceMs, i.log);
    if (finished || detached) return;
    const e = readKeeperExit(i.dir);
    // The keeper may end before the socket hands over the CLI's last words; its exit file kept them.
    if (e?.lastStderr != null) stderrText(e.lastStderr);
    end({
      code: e?.code ?? null,
      signal: e?.signal ?? null,
      ...(e === null ? { retake: true as const } : {}),
    });
  }

  /** Dials the running keeper again and links the new socket; false when it cannot be taken back. */
  async function redial(): Promise<boolean> {
    // lines written meanwhile wait in the outbox for the new socket
    sock = null;
    const s = await dialKeeper(i.dir);
    if (s === null) return false;
    s.on("error", () => {});
    const reader = lineReader(s);
    const first = await firstLine(reader);
    if (finished || detached) {
      s.destroy();
      return true;
    }
    const h = first === null ? null : parseHello(first);
    if (h === null || !isHello(h)) {
      s.destroy();
      return false;
    }
    link(s, reader, h, next);
    return true;
  }

  /** The keeper's hello is in: say ours, send what waited, and read the rest. */
  function link(s: Socket, reader: LineReader, h: KeeperHello, from: number): void {
    sock = s;
    linkedAt = Date.now();
    hello = h;
    next = Math.min(Math.max(from, 0), h.lines);
    s.on("error", () => {});
    s.on("close", () => {
      if (!finished && !detached) void lost();
    });
    transmit({
      t: "hello",
      version: KEEPER_PROTOCOL_VERSION,
      from: next,
      ...(i.secret === null ? {} : { secret: i.secret }),
    });
    for (const m of outbox.splice(0)) transmit(m.obj, m.done);
    reader.set(onLine);
    resolveReady();
    // Later than the caller's own turn, so the caller's listeners hear it (a replay's lines come
    // from the socket, never before then).
    setImmediate(announceIfCaughtUp);
  }

  const writable = () => alive && !stdinEnded && !finished;

  const session: KeeperSession = {
    write(message, user = false, deliveryId) {
      if (!writable()) throw new SessionControlError("ended", "session ended");
      transmit({ t: "in", line: JSON.stringify(message), user, deliveryId });
    },
    onLine(listener) {
      lineListeners.add(listener);
      return () => {
        lineListeners.delete(listener);
      };
    },
    send(text) {
      if (!writable()) throw new SessionControlError("ended", "session ended");
      transmit({
        t: "in",
        line: JSON.stringify({ type: "user", message: { role: "user", content: text } }),
        user: true,
      });
      // The activity that follows a user line starts a turn, even mid-turn.
      inTurn = false;
    },
    control(subtype, opts) {
      if (!writable()) return Promise.reject(new SessionControlError("ended", "session ended"));
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new SessionControlError("timeout", "control timeout"));
        }, i.controlTimeoutMs);
        pending.set(id, { resolve, reject, timer, onSuccess: opts?.onSuccess });
        transmit({
          t: "in",
          line: JSON.stringify({
            type: "control_request",
            request_id: id,
            request: { subtype },
          }),
          user: false,
        });
      });
    },
    close() {
      if (!stdinEnded && !finished) {
        stdinEnded = true;
        transmit({ t: "close", graceMs: i.stopGraceMs }, resolveCloseSent);
      }
      return exited;
    },
    detach() {
      if (detached) return;
      rejectPending();
      detached = true;
      alive = false;
      listeners.clear();
      lineListeners.clear();
      sock?.destroy();
      // nobody is left waiting on a keeper this driver no longer follows
      resolveReady();
      resolveCloseSent();
      resolveExit(null);
    },
    on(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get pid() {
      return hello?.cliPid ?? undefined;
    },
    get alive() {
      return alive;
    },
    ready,
    get lines() {
      return next;
    },
    closeSent,
  };

  return {
    session,
    link,
    /** The keeper never came up: report what it left (or that it left nothing), then the exit. */
    failed(e: KeeperExit | null, why: string | null): void {
      if (finished || detached) return;
      const said = e?.lastStderr ?? why;
      if (said !== null) stderrText(said);
      end({ code: e?.code ?? null, signal: e?.signal ?? null });
    },
    isDone: () => finished || detached,
  };
}

/**
 * Starts a keeper for a new run (its folder emptied and made, its spec written), and drives it. The
 * keeper runs `claude` with `i.args`, `i.env` and `i.cwd`. Throws before anything is spawned when the
 * transcript cannot be opened or the folder's socket path is too long. The session is usable at once:
 * lines and controls sent before the keeper answers wait for it. A keeper that cannot start the CLI
 * (or never answers) ends the session with its stderr line and an exit.
 */
export function startSession(i: SessionInput): CrewSession {
  return startKeeperSession(i);
}

export function startKeeperSession(i: KeeperSessionInput): KeeperSession {
  const socketPath = join(i.dir, KEEPER_SOCKET);
  if (socketPath.length > KEEPER_SOCKET_PATH_MAX) {
    throw new Error(`the keeper's socket path is too long (${socketPath.length} characters)`);
  }
  // A transcript that cannot be opened throws here, before anything is spawned.
  closeSync(openSync(i.transcriptPath, "a", 0o600));
  const stopGraceMs = i.stopGraceMs ?? STOP_GRACE_MS;
  rmSync(i.dir, { recursive: true, force: true });
  mkdirSync(i.dir, { mode: 0o700 });
  i.prepare?.(i.dir);
  const secret = randomBytes(32).toString("hex");
  const spec: KeeperSpec = {
    runId: i.spawn,
    spawn: i.spawn,
    command: i.command ?? CLAUDE_COMMAND,
    args: i.args,
    cwd: i.cwd,
    env: Object.fromEntries(
      Object.entries(i.env ?? process.env).filter(
        (e): e is [string, string] => typeof e[1] === "string",
      ),
    ),
    privateEnvKeys: Object.keys(i.privateEnv ?? {}),
    transcriptPath: i.transcriptPath,
    stdoutLineMax: i.stdoutLineMax ?? STDOUT_LINE_MAX,
    stderrLineMax: i.stderrLineMax ?? STDERR_LINE_MAX,
    stopGraceMs,
    secret,
    cliSessionId: i.cliSessionId,
    turnEnd: i.turnEnd ?? "claude",
    marker: i.marker ?? i.cliSessionId,
  };
  writeFileSync(join(i.dir, KEEPER_SPEC_FILE), JSON.stringify(spec), { mode: 0o600 });
  const driver = createDriver({
    dir: i.dir,
    controlTimeoutMs: i.controlTimeoutMs ?? CONTROL_TIMEOUT_MS,
    stopGraceMs,
    announce: false,
    raw: i.turnEnd === "codex",
    secret,
    log: i.log,
  });
  const log = openSync(join(i.dir, KEEPER_LOG_FILE), "a", 0o600);
  let keeper: ChildProcess;
  try {
    keeper = spawn(i.node, ["--experimental-strip-types", i.entry, i.dir], {
      cwd: i.dir,
      detached: true,
      stdio: ["ignore", log, log],
      // the keeper needs none of the hub's environment; the CLI's is in the spec
      env: { PATH: process.env.PATH ?? "", ...i.privateEnv },
    });
  } finally {
    closeSync(log);
  }
  keeper.unref();
  let keeperGone = false;
  let spawnError: string | null = null;
  keeper.on("error", (e) => {
    spawnError = `could not start the CLI: ${e.message}`;
    keeperGone = true;
  });
  keeper.on("exit", () => {
    keeperGone = true;
  });

  const t0 = Date.now();
  const attempt = () => {
    if (driver.isDone()) return;
    if (keeperGone) {
      // the keeper left without listening: its exit file says why (a CLI that would not start)
      const e = readKeeperExit(i.dir);
      driver.failed(e, e === null ? (spawnError ?? "the keeper ended unexpectedly") : null);
      return;
    }
    if (Date.now() - t0 > KEEPER_CONNECT_MS) {
      void endKeeper(i.dir, stopGraceMs, i.log).then(() =>
        driver.failed(null, "could not start the CLI: the keeper did not answer"),
      );
      return;
    }
    const sock = connect(socketPath);
    sock.once("error", () => {
      sock.destroy();
      setTimeout(attempt, CONNECT_RETRY_MS);
    });
    sock.once("connect", () => {
      sock.removeAllListeners("error");
      sock.on("error", () => {});
      const reader = lineReader(sock);
      const timer = setTimeout(() => {
        sock.destroy();
        void endKeeper(i.dir, stopGraceMs, i.log).then(() =>
          driver.failed(null, "could not start the CLI: the keeper did not answer"),
        );
      }, KEEPER_HELLO_MS);
      reader.set((line) => {
        clearTimeout(timer);
        reader.set(null);
        const h = parseHello(line);
        if (isHello(h)) {
          driver.link(sock, reader, h, 0);
        } else {
          sock.destroy();
          void endKeeper(i.dir, stopGraceMs, i.log).then(() =>
            driver.failed(null, "could not start the CLI: the keeper spoke another version"),
          );
        }
      });
    });
  };
  attempt();
  return driver.session;
}

/** What `attachSession` found. */
export type Attached =
  | { kind: "attached"; session: KeeperSession; hello: KeeperHello }
  /** The CLI exited while no hub was attached. */
  | { kind: "exited"; exit: KeeperExit }
  /** No keeper to attach to (null), or one that speaks another version (its number). */
  | { kind: "gone"; version: number | null };

/** How far back `endsAtResult` reads a transcript for its last turn line. */
const TURN_TAIL_MAX_BYTES = 64 * 1024 * 1024;
const TURN_TAIL_CHUNK = 1024 * 1024;

/**
 * What a Claude stdout line says about the turn: "end" for a `result`, "turn" for a line only a
 * running turn prints (`assistant`, `user`, `stream_event`, `system/init`, a `tool_progress` that is
 * not a heartbeat), null for any other line (a control response, a keep-alive, a task notification,
 * a hook or status line) that may come between turns.
 */
function turnLine(m: unknown): "end" | "turn" | null {
  if (!isObj(m)) return null;
  switch (m.type) {
    case "result":
      return "end";
    case "assistant":
    case "user":
    case "stream_event":
      return "turn";
    case "system":
      return m.subtype === "init" ? "turn" : null;
    case "tool_progress":
      return m.heartbeat === true ? null : "turn";
    default:
      return null;
  }
}

/**
 * Whether a Claude transcript's last turn line is a `result`: the CLI is between turns, unless a
 * line was written that it has not answered yet (it prints `system/init` at once when it gets one).
 * Lines that may come between turns are skipped (see `turnLine`), and so is a complete line that is
 * not JSON. False for a transcript that cannot be read, one whose last line is cut off (no newline
 * yet, and not JSON), and one with no turn line in its last 64 MiB.
 */
export function endsAtResult(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const size = fstatSync(fd).size;
    let pos = size;
    // the bytes after the last newline found, in order: a line whose start is further back
    let pieces: Buffer[] = [];
    // the next segment taken is the file's last, which has no newline after it
    let last = true;
    /** The answer, or undefined to read on. */
    const judge = (segment: Buffer): boolean | undefined => {
      const final = last;
      last = false;
      const text = segment.toString("utf8").trim();
      if (text === "") return undefined;
      let m: unknown;
      try {
        m = parseJson<unknown>(text, undefined, rethrowJson);
      } catch {
        return final ? false : undefined;
      }
      const said = turnLine(m);
      return said === null ? undefined : said === "end";
    };
    while (pos > 0 && size - pos < TURN_TAIL_MAX_BYTES) {
      const len = Math.min(TURN_TAIL_CHUNK, pos);
      pos -= len;
      const chunk = Buffer.alloc(len);
      readSync(fd, chunk, 0, len, pos);
      let end = len;
      for (let nl = chunk.lastIndexOf(10, end - 1); nl >= 0; nl = chunk.lastIndexOf(10, end - 1)) {
        const tail = chunk.subarray(nl + 1, end);
        const said = judge(pieces.length === 0 ? tail : Buffer.concat([tail, ...pieces]));
        if (said !== undefined) return said;
        pieces = [];
        end = nl;
        if (end === 0) break;
      }
      if (end > 0) pieces.unshift(chunk.subarray(0, end));
    }
    // the file's first line, when all of it was read
    if (pos === 0 && pieces.length > 0) return judge(Buffer.concat(pieces)) ?? false;
    return false;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/**
 * Attaches to the keeper of a run folder that an earlier hub started. `from` says which keeper line
 * to replay from, given the keeper's hello; `awaiting`, when given, is what the hub takes the
 * hello's `awaiting` to be (the hello returned and the `attached` event carry it). Never throws.
 */
export async function attachSession(i: {
  dir: string;
  from: (h: KeeperHello) => number;
  awaiting?: (h: KeeperHello) => boolean;
  raw?: boolean;
  controlTimeoutMs?: number;
  stopGraceMs?: number;
  log?: (msg: string) => void;
}): Promise<Attached> {
  try {
    const exitedResult = async (): Promise<Attached | null> => {
      const exit = readKeeperExit(i.dir);
      if (exit === null) return null;
      const live = () =>
        [KEEPER_PID_FILE, CLI_PID_FILE].some((n) => {
          const pid = readPidFile(i.dir, n);
          return pid !== null && pidAlive(pid);
        });
      for (const t0 = Date.now(); live() && Date.now() - t0 < EXITED_WAIT_MS; ) await sleep(50);
      return { kind: "exited", exit };
    };
    const done = await exitedResult();
    if (done !== null) return done;
    const keeperPid = readPidFile(i.dir, KEEPER_PID_FILE);
    if (keeperPid === null || !pidAlive(keeperPid)) return { kind: "gone", version: null };

    const sock = await dialKeeper(i.dir);
    if (sock === null) {
      // the keeper may have finished between the checks
      return (await exitedResult()) ?? { kind: "gone", version: null };
    }
    const s = sock;
    s.on("error", () => {});
    const reader = lineReader(s);
    const first = await firstLine(reader);
    const said = first === null ? { version: null } : parseHello(first);
    if (!isHello(said)) {
      s.destroy();
      return { kind: "gone", version: said.version };
    }
    const h = i.awaiting === undefined ? said : { ...said, awaiting: i.awaiting(said) };
    const driver = createDriver({
      dir: i.dir,
      controlTimeoutMs: i.controlTimeoutMs ?? CONTROL_TIMEOUT_MS,
      stopGraceMs: i.stopGraceMs ?? STOP_GRACE_MS,
      announce: true,
      raw: i.raw,
      // an older keeper's spec has no secret, and that keeper asks for none
      secret: readKeeperSecret(i.dir),
      log: i.log,
    });
    driver.link(s, reader, h, i.from(h));
    return { kind: "attached", session: driver.session, hello: h };
  } catch {
    return { kind: "gone", version: null };
  }
}

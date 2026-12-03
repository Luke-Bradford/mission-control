import {
  type CrewVendor,
  cutAtWord,
  isObj,
  LIVE_COMMAND_MAX,
  LIVE_DETAIL_MAX,
  type LiveTask,
  leadSentence,
  MC_MCP_SERVER,
  NO_REPORT_REASON_MAX,
  NO_REPORT_TEXT_MAX,
  type Run,
  type RunDigest,
  SEAT_LAST_MESSAGE_MAX,
  STDERR_TEXT_MAX,
  type SubagentInfo,
  TIMELINE_TICKS_MAX,
  TIMELINE_WINDOW_MS,
  type TokenUsage,
  workSummary,
} from "@mc/core";
import { parseJson, rethrowJson } from "../json.ts";
import { cleanText } from "../repo/clean.ts";
import { codexPlan, codexTool, transcriptVendor } from "../transcript/codex-transcript.ts";
import { str } from "../util.ts";

export interface TranscriptFacts {
  latestPlan?: string;
  sessionId: string | null;
  model: string | null;
  permissionMode: string | null;
  branch: string | null;
  costUsd: number | null;
  tokens: TokenUsage;
  resultCount: number;
  isError: boolean;
  stopReason: string | null;
  resultSubtype: string | null;
  terminalReason: string | null;
  apiErrorStatus: number | null;
  numTurns: number | null;
  /** Whether the current turn has a result frame. */
  hasResult: boolean;
  error: string | null;
  lastAssistantText: string | null;
  rateLimits: { window: "5h" | "7d"; utilization: number; resetsAt: number; at: number }[];
  digest: RunDigest;
  /** GitHub PRs from `code_change_published`, each once, in first-seen order. */
  prs: Run["prs"];
  /** workSummary of the latest `result` line's text (a result without text keeps the last one). */
  summary: string | null;
}

// Token de-dup state (last-seen usage per message id). Kept out of the public facts shape so
// facts stay plain/serialisable; it travels with the facts object across incremental folds.
const seenUsage = new WeakMap<TranscriptFacts, Map<string, TokenUsage>>();
/** The sum of the `result` events' `usage.output_tokens` so far; absent until one carries a number. */
const resultOutput = new WeakMap<TranscriptFacts, number>();
/**
 * The latest `total_cost_usd` of each CLI session. A session's figure is cumulative, and a fresh
 * fix session (#1643) starts its own count, so the run's cost is the sum across sessions.
 */
const sessionCosts = new WeakMap<TranscriptFacts, Map<string, number>>();

// Where the current branch came from. `vcs_state_changed` is preferred; `code_change_published`
// is the fallback (studio fires never emit the former with a branch). Travels with the facts.
const branchSources = new WeakMap<
  TranscriptFacts,
  { vcs: string | null; published: string | null }
>();

const WINDOWS = { five_hour: "5h", seven_day: "7d" } as const;

const MC_TOOL_PREFIX = `mcp__${MC_MCP_SERVER}__`;
const MINUTE_MS = 60_000;
/** minuteTokens covers the two hours up to the newest event. */
const MINUTES_WINDOW_MS = 120 * MINUTE_MS;
const TURN_USAGE_KEEP = 60;
const DURATIONS_KEEP = 50;
/**
 * How a `stream_event` line starts (most of a TA transcript's bytes): every reader of a transcript
 * or a session's stdout skips it by this prefix, before JSON.parse.
 */
export const STREAM_EVENT_PREFIX = '{"type":"stream_event"';
/**
 * The field the cmux driver sets on the `system`/`init` line it writes into a run's transcript at an
 * operator's /clear: the new session's context is unknown until its first reply.
 */
export const CMUX_CLEAR_MARK = "mc_cmux_clear";
/**
 * `task_updated` / `task_notification` status → SubagentInfo status; others leave it unchanged.
 * Looked up with Object.hasOwn, so `__proto__` / `constructor` are just unknown statuses.
 */
const TASK_STATUS: Record<string, SubagentInfo["status"]> = {
  running: "running",
  completed: "completed",
  failed: "failed",
  killed: "stopped",
  stopped: "stopped",
};

/**
 * The digest's working state, kept out of the facts like the token de-dup state. Copied on every
 * fold (never mutated in place), so folding on from an earlier facts object stays correct.
 */
interface DigestState {
  vendor?: CrewVendor;
  codexSeen: Set<string>;
  codexMessage: Map<string, string>;
  /** Latest observed turn per thread, retained for usage arriving after completion. */
  codexTurns: Map<string, string>;
  tasks: Map<string, LiveTask>;
  taskPatches: Map<string, Json>;
  taskCalls: Map<string, { name: string; input: Json }>;
  appliedTasks: Set<string>;
  lastEventAt: number | null;
  lastOutputAt: number | null;
  contextTokens: number | null;
  /** Codex reports its context limit independently of a model name. */
  contextWindow: number | null;
  /** contextWindow per model from the latest `result` line. */
  windows: Record<string, number> | null;
  toolStarts: Map<string, number>;
  toolCalls: number;
  /**
   * Tool calls without a result yet (every frame): id → name, timestamp, and `live`: a top-level
   * call made since the latest `result` line, so it can be the live tool.
   */
  pending: Map<
    string,
    {
      name: string;
      at: number | null;
      live: boolean;
      detail: string | null;
      command?: string | null;
      repeating?: string | null;
      progress?: string[];
    }
  >;
  tools: RunDigest["tools"];
  /** Top-level message id → usage, in first-seen order. */
  turns: Map<string, { input: number; output: number; cacheRead: number }>;
  /** Every frame's message id → its minute bucket and tokens (input + output). */
  usage: Map<
    string,
    {
      minute: number | null;
      at: number | null;
      tokens: number;
      usage: TokenUsage;
      model: string | null;
    }
  >;
  minutes: Map<number, number>;
  subagents: Map<string, SubagentInfo>;
  /** Subagents whose task_notification (final numbers) has arrived. */
  finals: Set<string>;
  /** Tasks in flight (any task_type), in start order. */
  background: Map<string, RunDigest["background"][number]>;
  /** Top-level `compact_boundary` lines. */
  compactions: number;
  /** The run's working directory, from the `init` line. */
  cwd: string | null;
  /** leadSentence of the newest top-level assistant text block. */
  lastText: string | null;
  /** The newest top-level assistant message's text blocks joined, cut at SEAT_LAST_MESSAGE_MAX. */
  lastMessage: string | null;
  /** That message's id and its text blocks so far: a message can come over several lines. */
  lastMessageId: string | null;
  lastMessageParts: string[];
  /** `all` tokens at the latest `result` line with a numeric cost; null before one. */
  costTokens: number | null;
  /** The newest top-level `user` frame's time since the last top-level assistant message. */
  asked: number | null;
  /** Top-level message id → when it was asked, when its last frame came, its output tokens. */
  replies: Map<
    string,
    { asked: number; firstSeen: boolean; first: number | null; last: number | null; output: number }
  >;
}

const digestStates = new WeakMap<TranscriptFacts, DigestState>();

const emptyDigestState = (): DigestState => ({
  codexSeen: new Set(),
  codexMessage: new Map(),
  codexTurns: new Map(),
  tasks: new Map(),
  taskPatches: new Map(),
  taskCalls: new Map(),
  appliedTasks: new Set(),
  lastEventAt: null,
  lastOutputAt: null,
  contextTokens: null,
  contextWindow: null,
  windows: null,
  toolStarts: new Map(),
  toolCalls: 0,
  pending: new Map(),
  tools: Object.create(null),
  turns: new Map(),
  usage: new Map(),
  minutes: new Map(),
  subagents: new Map(),
  finals: new Set(),
  background: new Map(),
  compactions: 0,
  cwd: null,
  lastText: null,
  lastMessage: null,
  lastMessageId: null,
  lastMessageParts: [],
  costTokens: null,
  asked: null,
  replies: new Map(),
});

function copyDigestState(d: DigestState): DigestState {
  const tools: DigestState["tools"] = Object.create(null);
  for (const [name, t] of Object.entries(d.tools)) {
    tools[name] = { ...t, durationsMs: [...t.durationsMs] };
  }
  return {
    ...d,
    codexSeen: new Set(d.codexSeen),
    codexMessage: new Map(d.codexMessage),
    codexTurns: new Map(d.codexTurns),
    tasks: new Map([...d.tasks].map(([id, task]) => [id, { ...task }])),
    taskPatches: new Map(d.taskPatches),
    taskCalls: new Map(d.taskCalls),
    appliedTasks: new Set(d.appliedTasks),
    pending: new Map(d.pending),
    toolStarts: new Map(d.toolStarts),
    tools,
    turns: new Map(d.turns),
    usage: new Map(d.usage),
    minutes: new Map(d.minutes),
    subagents: new Map([...d.subagents].map(([id, s]) => [id, { ...s }])),
    finals: new Set(d.finals),
    background: new Map(d.background),
    replies: new Map([...d.replies].map(([id, r]) => [id, { ...r }])),
    lastMessageParts: [...d.lastMessageParts],
  };
}

export type Json = Record<string, unknown>;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const numOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
/** A transcript string made inert (see cleanText); null when absent or cleaned to nothing. */
const cleanStr = (v: unknown): string | null => {
  const s = str(v);
  return s === null ? null : str(cleanText(s));
};
const reasonStr = (v: unknown): string | null => {
  const s = str(v);
  return s === null ? null : str(cleanText(s, NO_REPORT_REASON_MAX));
};
/** A positive integer, from a number or a string of digits (`identifier` is a string). */
const prNumber = (v: unknown): number | null => {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
};
export const timeOf = (v: unknown): number | null => {
  const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(t) ? t : null;
};
/** A frame with no (or a null) parent_tool_use_id is the run's own; otherwise a subagent's. */
const isTopLevel = (ev: Json): boolean =>
  ev.parent_tool_use_id === null || ev.parent_tool_use_id === undefined;

function sumTokens(seen: Map<string, TokenUsage>): TokenUsage {
  const t: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
  for (const u of seen.values()) {
    t.input += u.input;
    t.output += u.output;
    t.cacheRead += u.cacheRead;
    t.cacheCreate += u.cacheCreate;
  }
  return t;
}

/** The first line of `s` that has anything on it, trimmed; "" when none. */
const firstLine = (s: string): string =>
  s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== "") ?? "";

/** A command without a leading `cd <cwd>` and its `&&`, `;` or line break, which says nothing about what it does. */
function withoutCd(command: string, cwd: string | null): string {
  if (cwd === null) return command;
  const dir = cwd.replace(/\/+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return command.replace(new RegExp(`^\\s*cd\\s+["']?${dir}/?["']?\\s*(?:&&|;|\\n)\\s*`), "");
}

/**
 * What a tool call touches, from its input: a Bash command's first line, a file tool's path
 * (relative to `cwd` when inside it), a search's pattern, an mc tool's own name; else null.
 */
function toolDetail(name: string, input: unknown, cwd: string | null): string | null {
  if (name.startsWith(MC_TOOL_PREFIX)) return str(name.slice(MC_TOOL_PREFIX.length));
  if (!isObj(input)) return null;
  let detail: string | null = null;
  if (name === "Bash") {
    const command = cleanStr(input.command);
    detail = command === null ? null : withoutCd(command, cwd);
  } else if (name === "Read" || name === "Edit" || name === "Write") {
    const path = cleanStr(input.file_path);
    const root = cwd === null ? null : `${cwd.replace(/\/+$/, "")}/`;
    detail =
      path !== null && root !== null && path.startsWith(root) ? path.slice(root.length) : path;
  } else if (name === "Agent" || name === "Task") {
    detail = cleanStr(input.subagent_type) ?? cleanStr(input.description);
  } else if (name === "Grep" || name === "Glob") {
    detail = cleanStr(input.pattern);
  }
  return detail === null ? null : str(cutAtWord(firstLine(detail), LIVE_DETAIL_MAX));
}

/** A Bash call's whole command, spaces folded, cut at LIVE_COMMAND_MAX (#2458). */
function toolCommand(name: string, input: unknown, cwd: string | null): string | null {
  if (name !== "Bash" || !isObj(input)) return null;
  const command = cleanStr(input.command);
  if (command === null) return null;
  return str(cutAtWord(withoutCd(command, cwd).replace(/\s+/g, " ").trim(), LIVE_COMMAND_MAX));
}

const SHELL_LOOP = /\b(until|while|sleep)\b/;
const REPEAT_RUN = 3;

/**
 * A `bash_progress` line of the CLI's own transcript: the output so far of an open call. When the
 * call is a shell loop and its last lines are one line over, that line is kept as `repeating`.
 */
function digestProgressOutput(d: DigestState, id: string, output: string): void {
  const use = d.pending.get(id);
  if (!use?.command || !SHELL_LOOP.test(use.command)) return;
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .map((l) => cleanText(l, LIVE_DETAIL_MAX));
  const progress = [...(use.progress ?? []), ...lines].slice(-REPEAT_RUN);
  const repeats = progress.length === REPEAT_RUN && progress.every((l) => l === progress[0]);
  d.pending.set(id, { ...use, progress, repeating: repeats ? (progress[0] ?? null) : null });
}

function digestProgress(d: DigestState, ev: Json): void {
  const data = isObj(ev.data) ? ev.data : null;
  const id = str(ev.parentToolUseID) ?? str(ev.toolUseID);
  if (data?.type !== "bash_progress" || id === null) return;
  const output = typeof data.fullOutput === "string" ? data.fullOutput : str(data.output);
  if (output !== null) digestProgressOutput(d, id, output);
}

function toolStats(d: DigestState, name: string) {
  let t = d.tools[name];
  if (!t) {
    t = { calls: 0, failed: 0, durationsMs: [] };
    d.tools[name] = t;
  }
  return t;
}

/** Task tools belong to the top-level plan, independently of background task notifications. */
function foldTasks(d: DigestState, ev: Json, content: unknown[]): void {
  const status = (v: unknown): LiveTask["status"] | null =>
    v === "completed" || v === "done" ? "done" : v === "in_progress" || v === "pending" ? v : null;
  for (const b of content) {
    if (!isObj(b)) continue;
    if (ev.type === "assistant" && b.type === "tool_use") {
      const id = str(b.id);
      if (id === null || d.appliedTasks.has(id) || !isObj(b.input)) continue;
      const input = b.input;
      if (b.name === "TaskCreate") {
        d.taskCalls.set(id, { name: "TaskCreate", input });
        continue;
      }
      if (b.name === "TaskUpdate") {
        d.taskCalls.set(id, { name: "TaskUpdate", input });
        continue;
      }
      if (b.name === "TodoWrite" && Array.isArray(input.todos)) {
        if (
          input.todos.some(
            (todo) =>
              !isObj(todo) || cleanStr(todo.content) === null || status(todo.status) === null,
          )
        )
          continue;
        const tasks = new Map<string, LiveTask>();
        for (const [i, todo] of input.todos.entries()) {
          if (!isObj(todo)) continue;
          const text = cleanStr(todo.content);
          const st = status(todo.status);
          if (text !== null && st !== null) {
            const taskId = str(todo.id) ?? `todo-${i + 1}`;
            tasks.set(taskId, { id: taskId, text, status: st });
          }
        }
        d.tasks = tasks;
      } else continue;
      d.appliedTasks.add(id);
    } else if (ev.type === "user" && b.type === "tool_result" && b.is_error !== true) {
      const id = str(b.tool_use_id);
      const call = id === null ? undefined : d.taskCalls.get(id);
      if (!call || id === null || d.appliedTasks.has(id)) continue;
      if (call.name === "TaskUpdate") {
        const input = call.input;
        const taskId = str(input.taskId);
        if (taskId === null) continue;
        const task = d.tasks.get(taskId);
        if (!task) {
          d.taskPatches.set(taskId, { ...d.taskPatches.get(taskId), ...input });
        } else if (input.status === "deleted") d.tasks.delete(taskId);
        else
          d.tasks.set(taskId, {
            ...task,
            text: cleanStr(input.subject) ?? task.text,
            status: status(input.status) ?? task.status,
          });
        d.appliedTasks.add(id);
        continue;
      }
      const raw =
        typeof b.content === "string"
          ? b.content
          : Array.isArray(b.content)
            ? b.content
                .filter(isObj)
                .map((x) => str(x.text) ?? "")
                .join("\n")
            : "";
      const taskId = /Task #(\d+) created/.exec(raw)?.[1];
      const text = cleanStr(call.input.subject);
      if (taskId && text !== null) {
        const patch = d.taskPatches.get(taskId);
        if (patch?.status !== "deleted")
          d.tasks.set(taskId, {
            id: taskId,
            text: cleanStr(patch?.subject) ?? text,
            status: status(patch?.status) ?? "pending",
          });
        d.taskPatches.delete(taskId);
        d.appliedTasks.add(id);
      }
    }
  }
}

/**
 * Adds a top-level text block to the newest message's text: a new message id starts it again, and
 * a block already taken (a line read twice) is not added twice.
 */
function noteMessageText(d: DigestState, id: string | null, text: string): void {
  const part = cleanText(text, SEAT_LAST_MESSAGE_MAX);
  if (id === null || id !== d.lastMessageId) {
    d.lastMessageId = id;
    d.lastMessageParts = [];
  }
  if (d.lastMessageParts.at(-1) !== part) d.lastMessageParts.push(part);
  d.lastMessage = cleanText(d.lastMessageParts.join(" "), SEAT_LAST_MESSAGE_MAX);
}

/** Moves the assistant-output time forward. */
function noteOutput(d: DigestState, at: number): void {
  if (d.lastOutputAt === null || at > d.lastOutputAt) d.lastOutputAt = at;
}

/** An assistant or user frame's content blocks: tool calls, tool results, usage, timestamps. */
function digestFrame(d: DigestState, ev: Json): void {
  const at = timeOf(ev.timestamp);
  if (at !== null && (d.lastEventAt === null || at > d.lastEventAt)) d.lastEventAt = at;
  const top = isTopLevel(ev);
  const msg = isObj(ev.message) ? ev.message : null;
  const content = msg && Array.isArray(msg.content) ? msg.content : [];
  if (ev.type === "assistant" && top && at !== null) noteOutput(d, at);

  if (ev.type === "user" && top && at !== null) d.asked = at;
  if (ev.type === "assistant" && top && msg) {
    const id = str(msg.id);
    if (id !== null) {
      let reply = d.replies.get(id);
      // The first frame of a message takes the ask; a message with none is left out.
      if (!reply && !d.turns.has(id) && d.asked !== null) {
        reply = { asked: d.asked, firstSeen: false, first: null, last: null, output: 0 };
        d.replies.set(id, reply);
      }
      if (!d.turns.has(id)) d.asked = null;
      if (reply) {
        if (isObj(msg.usage)) reply.output = num(msg.usage.output_tokens);
        if (
          !reply.firstSeen &&
          content.some(
            (b) =>
              isObj(b) && ((b.type === "text" && str(b.text) !== null) || b.type === "tool_use"),
          )
        ) {
          reply.firstSeen = true;
          if (at !== null && at >= reply.asked) reply.first = at;
        }
        if (at !== null && (reply.last === null || at > reply.last)) reply.last = at;
      }
    }
  }

  if (
    ev.type === "assistant" &&
    msg &&
    isObj(msg.usage) &&
    (numOrNull(msg.usage.input_tokens) !== null || numOrNull(msg.usage.output_tokens) !== null)
  ) {
    const u = msg.usage;
    const input = num(u.input_tokens);
    const output = num(u.output_tokens);
    const cacheRead = num(u.cache_read_input_tokens);
    const id = str(msg.id);
    if (id !== null) {
      const tokens = input + output;
      const prev = d.usage.get(id);
      const minute = prev ? prev.minute : at === null ? null : at - (at % MINUTE_MS);
      if (minute !== null) {
        d.minutes.set(minute, (d.minutes.get(minute) ?? 0) - (prev?.tokens ?? 0) + tokens);
      }
      d.usage.set(id, {
        minute,
        at: prev?.at ?? at,
        tokens,
        usage: { input, output, cacheRead, cacheCreate: num(u.cache_creation_input_tokens) },
        model: str(msg.model),
      });
      if (top) d.turns.set(id, { input, output, cacheRead });
    }
    if (top) d.contextTokens = input + cacheRead + num(u.cache_creation_input_tokens);
  }

  if (top) foldTasks(d, ev, content);

  for (const block of content) {
    if (!isObj(block)) continue;
    if (ev.type === "assistant" && block.type === "tool_use") {
      const id = str(block.id);
      const name = cleanStr(block.name) ?? "(unnamed)";
      if (id === null || d.pending.has(id)) continue;
      d.pending.set(id, {
        name,
        at,
        live: top,
        detail: toolDetail(name, block.input, d.cwd),
        command: toolCommand(name, block.input, d.cwd),
      });
      if (at !== null && !d.toolStarts.has(id)) d.toolStarts.set(id, at);
      toolStats(d, name).calls += 1;
      if (top) d.toolCalls += 1;
    } else if (ev.type === "assistant" && block.type === "text" && top) {
      const text = typeof block.text === "string" ? leadSentence(cleanText(block.text)) : null;
      if (text !== null) d.lastText = text;
      // the whole message counts even when its first sentence gives no lastText (a bare "Done.")
      if (typeof block.text === "string" && block.text.trim() !== "")
        noteMessageText(d, msg === null ? null : str(msg.id), block.text);
    } else if (ev.type === "user" && block.type === "tool_result") {
      const id = str(block.tool_use_id);
      const use = id === null ? undefined : d.pending.get(id);
      if (id === null || !use) continue;
      d.pending.delete(id);
      const t = toolStats(d, use.name);
      if (block.is_error === true) t.failed += 1;
      if (at !== null && use.at !== null) {
        const durationMs = Math.max(0, at - use.at);
        if (t.slowest == null || durationMs > t.slowest.durationMs) {
          t.slowest = { detail: use.detail, durationMs };
        }
        t.durationsMs.push(durationMs);
        if (t.durationsMs.length > DURATIONS_KEEP) t.durationsMs.shift();
      }
    }
  }
}

/**
 * `task_*` system lines. Every task is in flight from `task_started` until its
 * `task_notification` or a `task_updated` with a final status; subagents are the `local_agent`
 * tasks only (`local_bash` is a shell).
 */
function digestTask(d: DigestState, ev: Json): void {
  const taskId = str(ev.task_id);
  if (taskId === null) return;
  const status = (v: unknown) =>
    typeof v === "string" && Object.hasOwn(TASK_STATUS, v) ? TASK_STATUS[v] : undefined;
  if (ev.subtype === "task_started") {
    if (!d.background.has(taskId)) {
      d.background.set(taskId, {
        taskId,
        description: cleanText(typeof ev.description === "string" ? ev.description : ""),
        type: cleanStr(ev.task_type) ?? "task",
      });
    }
    if (ev.task_type !== "local_agent" || d.subagents.has(taskId)) return;
    d.subagents.set(taskId, {
      taskId,
      type: cleanText(str(ev.subagent_type) ?? "agent"),
      description: cleanText(typeof ev.description === "string" ? ev.description : ""),
      status: "running",
      tokens: null,
      toolUses: null,
      durationMs: null,
    });
    return;
  }
  if (ev.subtype === "task_notification") d.background.delete(taskId);
  if (ev.subtype === "task_updated") {
    const s = status(isObj(ev.patch) ? ev.patch.status : null);
    if (s !== undefined && s !== "running") d.background.delete(taskId);
  }
  const sub = d.subagents.get(taskId);
  if (!sub) return;
  const takeUsage = (u: unknown) => {
    if (!isObj(u)) return;
    sub.tokens = numOrNull(u.total_tokens) ?? sub.tokens;
    sub.toolUses = numOrNull(u.tool_uses) ?? sub.toolUses;
    sub.durationMs = numOrNull(u.duration_ms) ?? sub.durationMs;
  };
  if (ev.subtype === "task_progress") {
    if (!d.finals.has(taskId)) takeUsage(ev.usage);
  } else if (ev.subtype === "task_updated") {
    sub.status = status(isObj(ev.patch) ? ev.patch.status : null) ?? sub.status;
  } else if (ev.subtype === "task_notification") {
    sub.status = status(ev.status) ?? sub.status;
    if (isObj(ev.usage)) {
      takeUsage(ev.usage);
      d.finals.add(taskId);
    }
  }
}

function buildDigest(d: DigestState, model: string | null): RunDigest {
  let liveTool: RunDigest["liveTool"] = null;
  for (const use of d.pending.values()) {
    if (!use.live) continue;
    const since = use.at ?? d.lastEventAt;
    if (since !== null) {
      liveTool = { name: use.name, since, detail: use.detail };
      if (use.command) liveTool.command = use.command;
      if (use.repeating) liveTool.repeating = use.repeating;
    }
  }
  const tools: RunDigest["tools"] = Object.create(null);
  for (const [name, t] of Object.entries(d.tools)) {
    tools[name] = { ...t, durationsMs: [...t.durationsMs] };
  }
  // Buckets that overlap the hour up to lastEventAt, oldest first.
  const from =
    d.lastEventAt === null ? Number.NEGATIVE_INFINITY : d.lastEventAt - MINUTES_WINDOW_MS;
  const minuteTokens = [...d.minutes]
    .filter(([start]) => start + MINUTE_MS > from)
    .sort((a, b) => a[0] - b[0]);
  const window = model !== null && d.windows ? d.windows[model] : undefined;
  return {
    tasks: [...d.tasks.values()].map((task) => ({ ...task })),
    attemptUsage: [...d.usage].map(([id, u]) => ({
      id,
      at: u.at,
      tokens: u.tokens,
      usage: { ...u.usage },
      model: u.model,
    })),
    toolStarts: [...d.toolStarts.values()].sort((a, b) => a - b),
    toolCalls: d.toolCalls,
    turns: d.turns.size,
    lastEventAt: d.lastEventAt,
    lastOutputAt: d.lastOutputAt,
    model,
    contextTokens: d.contextTokens,
    contextWindow: d.contextWindow ?? window ?? null,
    liveTool,
    lastText: d.lastText,
    ...(d.lastMessage === null ? {} : { lastMessage: d.lastMessage }),
    tools,
    subagents: [...d.subagents.values()].map((x) => ({ ...x })),
    minuteTokens,
    turnUsage: [...d.turns.values()].slice(-TURN_USAGE_KEEP).map((u) => ({ ...u })),
    background: [...d.background.values()].map((b) => ({ ...b })),
    compactions: d.compactions,
    costTokens: d.costTokens,
    speed: replySpeed(d),
  };
}

/** Output tokens per second and the mean turn time over the replies with an ask and a last frame. */
function replySpeed(d: DigestState): NonNullable<RunDigest["speed"]> {
  let firstMs = 0;
  let firstN = 0;
  let output = 0;
  let ms = 0;
  let n = 0;
  for (const r of d.replies.values()) {
    if (r.first !== null) {
      firstMs += r.first - r.asked;
      firstN += 1;
    }
    if (r.last === null) continue;
    output += r.output;
    ms += Math.max(0, r.last - r.asked);
    n += 1;
  }
  return {
    firstTokenMs: firstN > 0 ? firstMs / firstN : null,
    tokensPerSec: n > 0 && ms > 0 ? output / (ms / 1000) : null,
    turnMs: n > 0 ? ms / n : null,
  };
}

function foldCodex(
  facts: TranscriptFacts,
  seen: Map<string, TokenUsage>,
  d: DigestState,
  ev: Json,
  fileMtime: number,
): void {
  if (typeof ev.method !== "string") return;
  const p = isObj(ev.params) ? ev.params : {};
  const at = timeOf(ev.timestamp) ?? (typeof ev.at === "number" ? ev.at : fileMtime);
  d.lastEventAt = Math.max(d.lastEventAt ?? at, at);
  const threadId = str(p.threadId);
  const turnId = str(isObj(p.turn) ? p.turn.id : p.turnId);
  const turnKey =
    threadId === null
      ? null
      : turnId !== null
        ? `codex:${threadId}:${turnId}`
        : (d.codexTurns.get(threadId) ?? null);
  if ((ev.method === "item/started" || ev.method === "item/completed") && isObj(p.item)) {
    const item = p.item;
    if (item.type !== "userMessage") noteOutput(d, at);
    const id = str(item.id);
    if (id === null) return;
    const key = `${p.threadId}:${id}`;
    const completed = ev.method === "item/completed";
    const eventKey = `${ev.method}:${key}`;
    if (d.codexSeen.has(eventKey)) return;
    d.codexSeen.add(eventKey);
    if (item.type === "agentMessage" && turnKey !== null) d.codexMessage.set(turnKey, key);
    if (completed && item.type === "agentMessage" && typeof item.text === "string") {
      facts.lastAssistantText = cleanText(item.text, NO_REPORT_TEXT_MAX);
      d.lastText = leadSentence(cleanText(item.text));
      d.lastMessage = cleanText(item.text, SEAT_LAST_MESSAGE_MAX);
    }
    const tool = codexTool(item);
    if (tool) {
      const started = `tool:${key}`;
      if (!d.codexSeen.has(started)) {
        d.codexSeen.add(started);
        d.toolCalls++;
        toolStats(d, tool.name).calls++;
        const startedAt = completed && tool.ms !== null ? at - tool.ms : at;
        d.toolStarts.set(key, startedAt);
        const input = tool.input ? parseJson<unknown>(tool.input, null) : null;
        const command = toolCommand(tool.name, input, d.cwd);
        d.pending.set(key, {
          name: tool.name,
          at: startedAt,
          live: true,
          detail: toolDetail(tool.name, input, d.cwd),
          ...(command === null ? {} : { command }),
        });
      }
      if (completed) {
        const pending = d.pending.get(key);
        const stats = toolStats(d, tool.name);
        if (tool.error) stats.failed++;
        const durationMs = tool.ms ?? (pending?.at == null ? null : Math.max(0, at - pending.at));
        if (durationMs !== null) {
          stats.durationsMs.push(durationMs);
          if (stats.durationsMs.length > DURATIONS_KEEP) stats.durationsMs.shift();
          if (!stats.slowest || durationMs > stats.slowest.durationMs)
            stats.slowest = { detail: pending?.detail ?? null, durationMs };
        }
        d.pending.delete(key);
      }
    }
  } else if (ev.method === "item/commandExecution/outputDelta") {
    noteOutput(d, at);
    const itemId = str(p.itemId);
    const output = str(p.progress);
    if (itemId !== null && output !== null)
      digestProgressOutput(d, `${p.threadId}:${itemId}`, output);
  } else if (ev.method === "thread/started" && isObj(p.thread)) {
    facts.sessionId = str(p.thread.id) ?? facts.sessionId;
    d.cwd = cleanStr(p.thread.cwd) ?? d.cwd;
    facts.model = cleanStr(p.thread.model) ?? facts.model;
  } else if (ev.method === "thread/tokenUsage/updated" && isObj(p.tokenUsage)) {
    const u = p.tokenUsage;
    if (!isObj(u.total) || typeof p.threadId !== "string") return;
    const valid = (n: unknown): n is number =>
      typeof n === "number" && Number.isFinite(n) && n >= 0;
    if (![u.total.inputTokens, u.total.cachedInputTokens, u.total.outputTokens].every(valid))
      return;
    const input = u.total.inputTokens as number;
    const cacheRead = u.total.cachedInputTokens as number;
    if (cacheRead > input) return;
    const usage = {
      input: input - cacheRead,
      cacheRead,
      output: u.total.outputTokens as number,
      cacheCreate: 0,
    };
    const key = `codex:${p.threadId}`;
    const prev = seen.get(key);
    // Thread totals are cumulative, including across resume. Repeated notifications add nothing.
    if (
      prev &&
      (usage.input + usage.cacheRead < prev.input + prev.cacheRead || usage.output < prev.output)
    )
      return;
    const delta = usage.input + usage.output - (prev ? prev.input + prev.output : 0);
    seen.set(key, usage);
    // Codex reports cumulative counters after each model step, without a message usage id.
    // The counter snapshot identifies that attempt even when a step only called tools.
    const messageId = turnKey === null ? key : (d.codexMessage.get(turnKey) ?? turnKey);
    const message = `${messageId}:${input}:${cacheRead}:${usage.output}`;
    const change = {
      input: usage.input - (prev?.input ?? 0),
      output: usage.output - (prev?.output ?? 0),
      cacheRead: usage.cacheRead - (prev?.cacheRead ?? 0),
      cacheCreate: 0,
    };
    if (delta !== 0 || change.cacheRead !== 0) {
      const total = {
        input: change.input,
        output: change.output,
        cacheRead: change.cacheRead,
        cacheCreate: 0,
      };
      d.usage.set(message, {
        at,
        minute: null,
        tokens: total.input + total.output,
        usage: total,
        model: facts.model,
      });
      const turn = turnKey === null ? undefined : d.turns.get(turnKey);
      if (turnKey !== null && turn) {
        d.turns.set(turnKey, {
          input: turn.input + change.input,
          output: turn.output + change.output,
          cacheRead: turn.cacheRead + change.cacheRead,
        });
      }
    }
    const minute = at - (at % MINUTE_MS);
    if (delta > 0) d.minutes.set(minute, (d.minutes.get(minute) ?? 0) + delta);
    d.contextTokens = isObj(u.last) ? numOrNull(u.last.totalTokens) : null;
    const window = numOrNull(u.modelContextWindow);
    if (window !== null && window > 0) d.contextWindow = window;
    facts.costUsd = null;
  } else if (ev.method === "turn/plan/updated") {
    const plan = codexPlan(p);
    if (plan !== null) facts.latestPlan = cleanText(plan);
  } else if ((ev.method === "turn/started" || ev.method === "turn/completed") && isObj(p.turn)) {
    if (threadId === null || turnId === null || turnKey === null) return;
    const key = `${ev.method}:${turnKey}`;
    if (d.codexSeen.has(key)) return;
    d.codexSeen.add(key);
    d.codexTurns.set(threadId, turnKey);
    if (!d.turns.has(turnKey)) d.turns.set(turnKey, { input: 0, output: 0, cacheRead: 0 });
    facts.numTurns = d.turns.size;
    facts.hasResult = ev.method === "turn/completed";
    facts.stopReason = facts.hasResult ? str(p.turn.status) : null;
    facts.isError = p.turn.status === "failed";
    facts.error = isObj(p.turn.error) ? cleanStr(p.turn.error.message) : null;
    if (facts.hasResult) {
      facts.resultCount++;
      if (facts.lastAssistantText) facts.summary = workSummary(facts.lastAssistantText);
      for (const [id, use] of d.pending) if (use.live) d.pending.set(id, { ...use, live: false });
    }
  }
}

/**
 * Fold new stream-json lines into `prev` (null to start). Returns a new facts object; folding a
 * transcript in several chunks equals folding it at once. Non-JSON and truncated lines are skipped.
 * The token de-dup state is tied to the returned object (WeakMap): facts that are deserialised or
 * object-spread lose it, so callers must then re-fold from offset 0.
 * `fileMtime` stamps rate-limit samples, as the lines themselves carry no timestamp.
 *
 * Lines are read as an allowlist: `assistant`, `user`, `result`, `rate_limit_event` and the
 * `system` subtypes used below; everything else is skipped (`stream_event` — most of a TA
 * transcript's bytes — by its prefix, before JSON.parse). `tool_progress` heartbeats carry no
 * timestamp and are never a subagent's frame: only the file mtime reflects them, so they fold
 * to nothing. The digest (see RunDigest) travels with the facts like the token de-dup state.
 */
export function foldTranscript(
  prev: TranscriptFacts | null,
  lines: string[],
  fileMtime: number,
  vendor?: CrewVendor,
): TranscriptFacts {
  const facts: TranscriptFacts = prev
    ? { ...prev, rateLimits: [...prev.rateLimits], prs: [...prev.prs] }
    : {
        sessionId: null,
        model: null,
        permissionMode: null,
        branch: null,
        costUsd: null,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
        resultCount: 0,
        isError: false,
        stopReason: null,
        resultSubtype: null,
        terminalReason: null,
        apiErrorStatus: null,
        numTurns: null,
        hasResult: false,
        error: null,
        lastAssistantText: null,
        rateLimits: [],
        digest: buildDigest(emptyDigestState(), null),
        prs: [],
        summary: null,
      };
  const seen = new Map((prev && seenUsage.get(prev)) ?? []);
  const src = {
    ...((prev && branchSources.get(prev)) ?? { vcs: prev?.branch ?? null, published: null }),
  };
  let anon = seen.size;
  let resultOut = prev ? resultOutput.get(prev) : undefined;
  const costs = new Map((prev && sessionCosts.get(prev)) ?? []);
  const prevDigest = prev && digestStates.get(prev);
  const d = prevDigest ? copyDigestState(prevDigest) : emptyDigestState();

  for (const line of lines) {
    if (!line.startsWith("{") || line.startsWith(STREAM_EVENT_PREFIX)) continue;
    let ev: unknown;
    try {
      ev = parseJson<unknown>(line, undefined, rethrowJson);
    } catch {
      continue;
    }
    if (!isObj(ev)) continue;
    d.vendor = transcriptVendor(ev, vendor ?? d.vendor);
    if (d.vendor === undefined) continue;
    if (d.vendor === "codex") {
      foldCodex(facts, seen, d, ev, fileMtime);
      continue;
    }

    if (isTopLevel(ev) && (ev.type === "assistant" || ev.type === "user")) {
      if (facts.hasResult) {
        facts.stopReason = null;
        facts.resultSubtype = null;
        facts.apiErrorStatus = null;
        facts.numTurns = null;
        facts.error = null;
        facts.isError = false;
      }
      facts.hasResult = false;
      facts.terminalReason = "mid-turn (no result)";
    }

    if (ev.type === "system") {
      if (ev.subtype === "init") {
        facts.sessionId = str(ev.session_id) ?? facts.sessionId;
        facts.model = cleanStr(ev.model) ?? facts.model;
        facts.permissionMode = str(ev.permissionMode) ?? facts.permissionMode;
        d.cwd = cleanStr(ev.cwd) ?? d.cwd;
        // an operator's /clear in cmux starts the context over; a resume's init carries it on
        if (ev[CMUX_CLEAR_MARK] === true) d.contextTokens = null;
      } else if (ev.subtype === "vcs_state_changed") {
        src.vcs = cleanStr(ev.branch) ?? src.vcs;
      } else if (ev.subtype === "code_change_published") {
        src.published = cleanStr(ev.branch) ?? src.published;
        const repo = ev.provider === "github" ? cleanStr(ev.repo) : null;
        const number = prNumber(ev.identifier);
        if (
          repo !== null &&
          number !== null &&
          !facts.prs.some((p) => p.repo === repo && p.number === number)
        ) {
          facts.prs.push({ repo, number });
        }
      } else if (ev.subtype === "compact_boundary") {
        if (isTopLevel(ev)) d.compactions += 1;
      } else if (typeof ev.subtype === "string" && ev.subtype.startsWith("task_")) {
        digestTask(d, ev);
      }
    } else if (ev.type === "rate_limit_event") {
      const windows = isObj(ev.rate_limit_info) ? ev.rate_limit_info.unifiedWindows : null;
      if (!isObj(windows)) continue;
      for (const [key, window] of Object.entries(WINDOWS)) {
        const w = windows[key];
        if (!isObj(w) || typeof w.utilization !== "number" || typeof w.resetsAt !== "number") {
          continue;
        }
        facts.rateLimits.push({
          window,
          utilization: Math.round(w.utilization * 10000) / 100,
          resetsAt: w.resetsAt * 1000,
          at: fileMtime,
        });
      }
    } else if (ev.type === "progress") {
      digestProgress(d, ev);
    } else if (ev.type === "user") {
      digestFrame(d, ev);
    } else if (ev.type === "assistant") {
      digestFrame(d, ev);
      const msg = ev.message;
      if (isTopLevel(ev) && isObj(msg)) {
        facts.stopReason = reasonStr(msg.stop_reason) ?? facts.stopReason;
        if (Array.isArray(msg.content)) {
          const text = msg.content
            .filter((b) => isObj(b) && b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("\n");
          if (text.trim() !== "") facts.lastAssistantText = cleanText(text, NO_REPORT_TEXT_MAX);
        }
        if (typeof ev.error === "string") {
          facts.isError = true;
          facts.error = facts.error ?? cleanText(ev.error, STDERR_TEXT_MAX);
        }
      }
      if (!isObj(msg) || !isObj(msg.usage)) continue;
      const u = msg.usage;
      const id = str(msg.id) ?? `anon-${anon++}`;
      seen.set(id, {
        input: num(u.input_tokens),
        output: num(u.output_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        cacheCreate: num(u.cache_creation_input_tokens),
      });
    } else if (ev.type === "result") {
      facts.resultCount += 1;
      // A streamed assistant event holds only part of its output; the CLI's own count is the result's.
      const resultTokens = isObj(ev.usage) ? numOrNull(ev.usage.output_tokens) : null;
      if (resultTokens !== null) resultOut = (resultOut ?? 0) + resultTokens;
      if (typeof ev.total_cost_usd === "number") {
        costs.set(str(ev.session_id) ?? facts.sessionId ?? "", ev.total_cost_usd);
        facts.costUsd = [...costs.values()].reduce((a, b) => a + b, 0);
        const t = sumTokens(seen);
        d.costTokens = t.input + t.output + t.cacheRead + t.cacheCreate;
      }
      d.asked = null;
      facts.hasResult = true;
      facts.isError = ev.is_error === true || facts.isError;
      facts.terminalReason = reasonStr(ev.terminal_reason);
      facts.apiErrorStatus = numOrNull(ev.api_error_status);
      facts.numTurns = numOrNull(ev.num_turns);
      facts.stopReason = reasonStr(ev.stop_reason) ?? facts.stopReason;
      facts.resultSubtype = reasonStr(ev.subtype);
      const errors = Array.isArray(ev.errors)
        ? cleanText(
            ev.errors
              .filter((e) => typeof e === "string" && !e.startsWith("[ede_diagnostic]"))
              .join("; "),
            STDERR_TEXT_MAX,
          ) || null
        : null;
      facts.error = errors ?? facts.error;
      if (typeof ev.result === "string") facts.summary = workSummary(cleanText(ev.result));
      // The turn is over: a call still without a result is not live any more. It stays pending,
      // so a late result still records its duration.
      for (const [id, use] of d.pending) if (use.live) d.pending.set(id, { ...use, live: false });
      if (isObj(ev.modelUsage)) {
        const windows: Record<string, number> = Object.create(null);
        for (const [model, mu] of Object.entries(ev.modelUsage)) {
          const w = isObj(mu) ? numOrNull(mu.contextWindow) : null;
          // Keyed like facts.model, which is cleaned.
          if (w !== null) windows[cleanText(model)] = w;
        }
        d.windows = windows;
      }
    }
  }

  facts.branch = src.vcs ?? src.published;
  branchSources.set(facts, src);
  facts.tokens = sumTokens(seen);
  if (resultOut !== undefined) {
    facts.tokens.output = resultOut;
    resultOutput.set(facts, resultOut);
  }
  seenUsage.set(facts, seen);
  sessionCosts.set(facts, costs);
  const toolFrom = Math.max(fileMtime, d.lastEventAt ?? fileMtime) - TIMELINE_WINDOW_MS;
  d.toolStarts = new Map(
    [...d.toolStarts]
      .filter(([, at]) => at >= toolFrom)
      .sort((a, b) => a[1] - b[1])
      .slice(-TIMELINE_TICKS_MAX),
  );
  facts.digest = buildDigest(d, facts.model);
  digestStates.set(facts, d);
  return facts;
}

export { isObj } from "@mc/core";

export { str } from "../util.ts";

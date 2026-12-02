import { LIVE_DETAIL_MAX } from "@mc/core";
import { parseJson, rethrowJson } from "../json.ts";
/**
 * What a run's transcript keeps of each CLI stdout line (#934). The keeper persists
 * `compactTranscriptLine(line)` instead of the line, so a run holds kilobytes per message:
 *   - a Claude `get_context_usage` answer (30 KB of display grid) is dropped: the hub reads it live
 *     and caches the few numbers it uses;
 *   - a Codex `item/commandExecution/outputDelta` leaves a bounded last output line at most once a
 *     minute; `item/completed` carries the full output once. A cumulative `turn/diff/updated` is dropped;
 *   - a Codex `aggregatedOutput` and a Claude `tool_result` over `TRANSCRIPT_RESULT_MAX` keep their
 *     first and last `TRANSCRIPT_KEEP_BYTES`, with `outputTruncated: {originalBytes}` (the size before the cut) beside them.
 *   - a Codex `turn/diff/updated` leaves one stripped heartbeat per turn per `DELTA_HEARTBEAT_MS`:
 *     the transcript's last event time keeps moving while work runs, and the HUD does not call the
 *     seat stalled.
 * Also cut: a Codex JSON-RPC `result`'s `items` and `turns`, and an image's base64 `data`. Dropped
 * whole, because nothing reads them: a Claude line's `tool_use_result` (a second copy of the
 * result), and a resume answer's `thread.turns` (emptied, with `turnsDropped` counting them).
 * Pure and node-builtin free: the keeper runs it, and so does the one-off compaction of old
 * transcripts. It is idempotent: a line it has compacted compacts to itself.
 * Caveat: a line that is changed is parsed and written again with `JSON.stringify`, so its key
 * order is kept but its whitespace and number spellings are the serialiser's. A line that is not
 * changed is returned as it came.
 */

/** A result or command output longer than this (bytes) is cut. */
export const TRANSCRIPT_RESULT_MAX = 64 * 1024;
/** How much of its start, and of its end, a cut output keeps (bytes). */
export const TRANSCRIPT_KEEP_BYTES = 8 * 1024;

/** At most one outputDelta heartbeat per item in this long (ms). */
export const DELTA_HEARTBEAT_MS = 60 * 1000;

const CONTROL_RESPONSE = '"control_response"';
const COMMAND_OUTPUT_DELTA = "item/commandExecution/outputDelta";
const TURN_DIFF_UPDATED = "turn/diff/updated";
const ITEM_COMPLETED = "item/completed";
const TRUNCATED = "outputTruncated";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Decides, per delta, whether its heartbeat is kept; forgets an item that has completed. */
export interface DeltaHeartbeats {
  (itemId: string, at: number): boolean;
  forget(itemId: string): void;
}

/** More items than this tracked: those not heard from within `DELTA_HEARTBEAT_MS` are pruned. */
const HEARTBEAT_ITEMS_MAX = 1000;

/** A fresh heartbeat limiter: the first delta of an item, then one per `DELTA_HEARTBEAT_MS` of it. */
export function deltaHeartbeats(): DeltaHeartbeats {
  const lastKeptAt = new Map<string, number>();
  const keep = ((itemId: string, at: number) => {
    const last = lastKeptAt.get(itemId);
    if (last !== undefined && at - last < DELTA_HEARTBEAT_MS && at >= last) return false;
    lastKeptAt.set(itemId, at);
    if (lastKeptAt.size > HEARTBEAT_ITEMS_MAX) {
      for (const [id, t] of lastKeptAt) if (at - t >= DELTA_HEARTBEAT_MS) lastKeptAt.delete(id);
    }
    return true;
  }) as DeltaHeartbeats;
  keep.forget = (itemId) => {
    lastKeptAt.delete(itemId);
  };
  return keep;
}

/** The first and last `TRANSCRIPT_KEEP_BYTES` of `text`, or null when it is not over the limit. */
function cut(text: string): { text: string; bytes: number } | null {
  if (text.length * 3 <= TRANSCRIPT_RESULT_MAX) return null; // cannot be over: skip the copy
  const buf = Buffer.from(text);
  if (buf.length <= TRANSCRIPT_RESULT_MAX) return null;
  const head = buf.subarray(0, TRANSCRIPT_KEEP_BYTES).toString("utf8");
  const tail = buf.subarray(buf.length - TRANSCRIPT_KEEP_BYTES).toString("utf8");
  return { text: `${head}\n...\n${tail}`, bytes: buf.length };
}

/**
 * Cuts `owner[key]` when it is a long string and marks `owner` with the bytes cut (all of the
 * owner's fields cut in this pass, summed). A cut text is far under the limit, so it is not cut twice.
 */
function cutField(owner: Json, key: string): boolean {
  const v = owner[key];
  if (typeof v !== "string") return false;
  const c = cut(v);
  if (c === null) return false;
  owner[key] = c.text;
  const before = isObj(owner[TRUNCATED]) ? Number(owner[TRUNCATED].originalBytes) || 0 : 0;
  owner[TRUNCATED] = { originalBytes: before + c.bytes };
  return true;
}

/** Cuts the long strings of a result: its own text, its text parts, and its images' base64. */
function cutResultValue(v: unknown, depth = 0): boolean {
  if (depth > 3) return false;
  let changed = false;
  if (Array.isArray(v)) {
    for (const part of v) changed = cutResultValue(part, depth + 1) || changed;
  } else if (isObj(v)) {
    for (const key of Object.keys(v)) {
      const child = v[key];
      if (typeof child === "string") {
        if (key === "data" && v.type === "base64") changed = cutImage(v) || changed;
        else changed = cutField(v, key) || changed;
      } else if (child !== null && typeof child === "object") {
        changed = cutResultValue(child, depth + 1) || changed;
      }
    }
  }
  return changed;
}

/** Cuts `owner[key]` whatever it is: a string, or a value with strings in it. */
function cutIn(owner: Json, key: string): boolean {
  return typeof owner[key] === "string" ? cutField(owner, key) : cutResultValue(owner[key]);
}

/** Replaces an image's base64 `data` over the limit with a marker naming its bytes. */
function cutImage(source: Json): boolean {
  const data = source.data;
  if (typeof data !== "string" || data.length <= TRANSCRIPT_RESULT_MAX) return false;
  source.data = "";
  source[TRUNCATED] = { originalBytes: data.length };
  return true;
}

/** Whether a `control_response` is the answer to `get_context_usage` (it carries the usage categories). */
function isContextUsageResponse(m: Json): boolean {
  const r = m.response;
  if (!isObj(r) || !isObj(r.response)) return false;
  return Array.isArray(r.response.categories) && typeof r.response.totalTokens === "number";
}

/** Cuts every commandExecution output in a list of items. */
function cutItems(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  let changed = false;
  for (const item of items) {
    if (isObj(item) && item.type === "commandExecution")
      changed = cutField(item, "aggregatedOutput") || changed;
  }
  return changed;
}

/**
 * A Codex JSON-RPC `result`: a resume answer's `thread.turns` are dropped (nothing reads them),
 * `turns` and `items` given directly are cut.
 */
function cutRpcResult(result: Json): boolean {
  let changed = cutItems(result.items);
  if (
    isObj(result.thread) &&
    Array.isArray(result.thread.turns) &&
    result.thread.turns.length > 0
  ) {
    result.thread.turnsDropped = result.thread.turns.length;
    result.thread.turns = [];
    changed = true;
  }
  if (Array.isArray(result.turns)) {
    for (const turn of result.turns) if (isObj(turn)) changed = cutItems(turn.items) || changed;
  }
  return changed;
}

/** A delta's heartbeat: the delta line without the delta, or null for a line that is not a delta. */
function heartbeatOf(m: Json, heartbeats: DeltaHeartbeats | undefined): string | null {
  const p = isObj(m.params) ? m.params : {};
  const at = typeof m.timestamp === "string" ? Date.parse(m.timestamp) : Number.NaN;
  if (heartbeats === undefined || typeof p.itemId !== "string" || !Number.isFinite(at)) return null;
  if (!heartbeats(p.itemId, at)) return null;
  const delta = typeof p.delta === "string" ? p.delta : null;
  const line = delta?.trimEnd().split(/\r?\n/).at(-1) ?? null;
  return JSON.stringify({
    method: COMMAND_OUTPUT_DELTA,
    params: {
      threadId: p.threadId,
      turnId: p.turnId,
      itemId: p.itemId,
      ...(line === null ? {} : { progress: Array.from(line).slice(-LIVE_DETAIL_MAX).join("") }),
    },
    timestamp: m.timestamp,
  });
}

/** A cumulative turn diff's heartbeat: its turn, byte count, and event time, without the diff itself. */
function turnDiffHeartbeatOf(m: Json, heartbeats: DeltaHeartbeats | undefined): string | null {
  const p = isObj(m.params) ? m.params : {};
  const turnId = typeof p.turnId === "string" ? p.turnId : null;
  const at = typeof m.timestamp === "string" ? Date.parse(m.timestamp) : Number.NaN;
  if (heartbeats === undefined || turnId === null || !Number.isFinite(at)) return null;
  if (!heartbeats(`turn:${turnId}`, at)) return null;
  const diff = p.diff;
  const diffBytes = Buffer.byteLength(
    typeof diff === "string" ? diff : JSON.stringify(diff ?? null),
  );
  return JSON.stringify({ method: TURN_DIFF_UPDATED, turnId, diffBytes, at });
}

/**
 * The line to persist: the same string when nothing changes, a shorter one when an output is cut,
 * null when the line is not kept at all. A line that is not JSON is kept as it is.
 * `heartbeats` lets a delta leave a delta-free heartbeat now and then; without it deltas are dropped.
 */
export function compactTranscriptLine(line: string, heartbeats?: DeltaHeartbeats): string | null {
  const dropsDelta = line.includes(COMMAND_OUTPUT_DELTA);
  const dropsTurnDiff = line.includes(TURN_DIFF_UPDATED);
  const mayBeUsage = line.includes(CONTROL_RESPONSE);
  const mayBeBig = line.length > TRANSCRIPT_RESULT_MAX / 3;
  const completes = heartbeats !== undefined && line.includes(ITEM_COMPLETED);
  if (!dropsDelta && !dropsTurnDiff && !mayBeUsage && !mayBeBig && !completes) return line;
  let m: unknown;
  try {
    m = parseJson<unknown>(line, undefined, rethrowJson);
  } catch {
    return line;
  }
  if (!isObj(m)) return line;
  if (dropsDelta && m.method === COMMAND_OUTPUT_DELTA) {
    // a heartbeat already (no delta in it) stays as it is
    if (isObj(m.params) && m.params.delta === undefined) return line;
    return heartbeatOf(m, heartbeats);
  }
  if (dropsTurnDiff && m.method === TURN_DIFF_UPDATED) {
    // a stripped heartbeat already has no params and stays as it is
    if (m.turnId !== undefined && m.diffBytes !== undefined && m.at !== undefined) return line;
    return turnDiffHeartbeatOf(m, heartbeats);
  }
  if (mayBeUsage && m.type === "control_response" && isContextUsageResponse(m)) return null;
  if (heartbeats !== undefined && m.method === ITEM_COMPLETED && isObj(m.params)) {
    if (isObj(m.params.item) && typeof m.params.item.id === "string")
      heartbeats.forget(m.params.item.id);
  }
  if (!mayBeBig) return line;
  let changed = false;
  if (m.method === ITEM_COMPLETED && isObj(m.params) && isObj(m.params.item)) {
    changed = cutItems([m.params.item]);
  } else if (m.method === undefined && isObj(m.result)) {
    changed = cutRpcResult(m.result);
  } else if (m.type === "user") {
    if (isObj(m.message) && Array.isArray(m.message.content)) {
      for (const block of m.message.content) {
        if (isObj(block) && block.type === "tool_result")
          changed = cutIn(block, "content") || changed;
      }
    }
    if ("tool_use_result" in m) {
      delete m.tool_use_result;
      changed = true;
    }
  }
  return changed ? JSON.stringify(m) : line;
}

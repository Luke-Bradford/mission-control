/**
 * The HUD's server-built views: agent views, crew rows and attention items. Kept apart from api.ts
 * so the scheduler can build attention items without importing the API (api.ts imports the
 * scheduler).
 */

import { createHash } from "node:crypto";
import {
  type AgentView,
  ATTENTION_KINDS,
  type AttentionHold,
  type AttentionItem,
  type AttentionOwner,
  agentState,
  answeredItem,
  type BoardItem,
  CI_TRIES,
  COMMS_CAPCOM,
  COMMS_CAPCOM_ESCALATION_MS,
  COMMS_FLIGHT_ESCALATION_MS,
  COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT,
  COMMS_OPEN_PREFIX,
  CONTROLLER_WAIT_MS,
  type Crew,
  type CrewLoop,
  type CrewOffSeatRun,
  type CrewQueueItem,
  type CrewRow,
  clockHm,
  controllerWaitedText,
  crewHudState,
  currentReview,
  DEFAULT_LOCALE,
  type DriverStop,
  driverStopKey,
  type Escalation,
  escalationKind,
  FLIGHT_DOWN_NOTE_KEY,
  FLIGHT_DOWN_NOTES,
  FLIGHT_NOT_TRIAGING_KEY,
  FLIGHT_NOTE_KEY,
  FLIGHT_OFF_GRACE_MS,
  FLIGHT_RUNAWAY_NOTE_KEY,
  FLIGHT_TRIAGE_WAIT_MS,
  type FlightNotTriagingCause,
  fixesSent,
  flightNotTriagingText,
  HARD_RULES_BY,
  hardRulesBySettingKey,
  hudState,
  isAuditRepeatNoteKey,
  isChatterNoteKey,
  isCleanupNoteKey,
  isFlakeNoteKey,
  isForTheController,
  isHardRulesFlagKey,
  isNoReportNoteKey,
  isReadyHardRuleNoteKey,
  LIVE_COMMAND_MAX,
  LOCK_WAITING_TEXT,
  type LoopWait,
  laneOwner,
  lastMessageOf,
  lockBlockedText,
  loopText,
  modeOfSeat,
  NOTE_ITEM_PREFIX,
  needsYouAlert,
  needsYouEntryFaults,
  OPERATOR_CALL_KINDS,
  OWNER_CONTROLLER,
  OWNER_FLIGHT,
  OWNER_LOOP,
  OWNER_OPERATOR,
  PR_WAIT_MS,
  type PullRequestView,
  profileLimits,
  profileStep,
  prYouAction,
  questionText,
  REVIEW_ROUNDS,
  type ReviewRow,
  type ReviewState,
  type Run,
  type RunDigest,
  runawayTriageDetail,
  SESSION_NOTE_PREFIX,
  type SeatSessionRow,
  STALL_TEXT,
  seatCallSign,
  seatWaiting,
  stallStart,
  startOfLocalDay,
  type TestLockState,
  type TokenUsage,
  UAT_PARK,
} from "@mc/core";
import { runAccountId } from "../accounts/bindings.ts";
import {
  decisionDefault,
  partitionAttention,
  protectedDecisionItem,
  questionAskAt,
} from "../attention/holds.ts";
import { holds } from "../attention/holds-read.ts";
import { confirmedResumeAfter, pendingRunApproval } from "../attention/subjects.ts";
import { briefReadState, briefSourceRevision } from "../brief/source.ts";
import { claudeVersion } from "../cli/version.ts";
import { collectorName, noteCollectorName } from "../collectors/common.ts";
import { notificationOpen, personKey, personText } from "../collectors/notifications.ts";
import { attentionChatter, resolvedCommsReason } from "../comms/index.ts";
import {
  canonicalFlightQuestionKey,
  flightQuestionChoice,
  flightQuestionMessageId,
  isFlightOperatorQuestion,
} from "../comms/question.ts";
import { pausedSeat } from "../config/crew-pause.ts";
import {
  agentIds,
  type CcConfig,
  type ConfiguredAgent,
  configuredAgents,
  seatUnavailable,
} from "../config.ts";
import { asideWakeDue } from "../engine/aside.ts";
import { FILE_MINOR_SUFFIX, reviewerOf } from "../engine/engine.ts";
import { accountAtStop } from "../engine/queue.ts";
import { silentHeldRuns } from "../engine/silent-hold.ts";
import { runawayLiftedAt, runawayTrip, runawayWait } from "../flight/runaway.ts";
import { flightRunsUpdate } from "../flight/seat.ts";
import { crewSeatIds, flightLive, flightSeat, ownReply } from "../flight/state.ts";
import { parseJson, rethrowJson } from "../json.ts";
import { loopTries } from "../loop/history.ts";
import { loopPause } from "../loop/pause.ts";
import { cloneData } from "../repo/clone.ts";
import { collectFiles, type FileDeps, filesUnchanged, statNoted } from "../repo/file-deps.ts";
import { reviewCheckFor } from "../review/check.ts";
import { lastOutputAt } from "../run/stream.ts";
import {
  type PrCache,
  parseTicket,
  runPrs,
  runSummary,
  runTicket,
  runTicketTitle,
} from "../run/view.ts";
import type { AttentionNote, Store } from "../store.ts";
import { FILE_SERVICE_RUNAWAY_KEY } from "../telemetry/machine-capacity.ts";
import { transcriptFilePath } from "../transcript/file.ts";
import { HUB_UPDATE_HELD_KEY, HUB_UPDATE_PERSON_KEY } from "../update.ts";
import { runEvents, runEventsIndex } from "./views.ts";

/** An engine note's Needs-you key: this, then the note's own key. */
export const NOTE_KEY = NOTE_ITEM_PREFIX;

/** Runs read per loop for its view (state, context-window fallback). */
const AGENT_RUNS = 50;
/** No lock: the default for callers that have none (a preview, a test). */
export const NO_LOCK: TestLockState = { holder: null, waiting: [] };

/** When the seat's current run took the test lock; null when it does not hold it. */
const lockHeldSince = (lock: TestLockState, row: SeatSessionRow | null): number | null =>
  row?.runId != null && lock.holder?.runId === row.runId ? lock.holder.since : null;

/** A transcript's mtime (whole ms), or null when the run has none or the file is gone. */
export function transcriptMtime(path: string): number | null {
  if (path === "") return null;
  try {
    return Math.floor(statNoted(transcriptFilePath(path)).mtimeMs);
  } catch {
    return null;
  }
}

interface LoopView {
  agent: ConfiguredAgent;
  runs: Run[];
  /** The run shown for the agent: the one its seat holds, else the newest. */
  latest: Run | null;
  view: AgentView;
  /** Crew only: the seat's session row (null before it was ever started). */
  seatRow: SeatSessionRow | null;
  /** Crew only: whether an idle seat's held run still owes its report. */
  unreportedIdle: boolean;
  /** Crew only: whether an idle seat waits on CI or review after reporting and pushing. */
  waitingForLoop: boolean;
}

/** The fields an agent view has only for a crew seat; a loop has none of them. */
function crewFields(
  agent: ConfiguredAgent,
): Pick<AgentView, "kind" | "role" | "mode" | "area" | "model" | "sessionId"> {
  if (agent.kind === "loop") {
    return { kind: "loop", role: null, mode: null, area: [], model: null, sessionId: null };
  }
  const { seat } = agent;
  return {
    kind: "crew",
    role: seat.role,
    mode: modeOfSeat(seat),
    area: [...seat.area],
    model: seat.model,
    sessionId: agent.sessionId,
  };
}

/** A repo's GitHub slug by its id, for links the hub builds. */
const githubOf =
  (config: CcConfig) =>
  (repoId: string): string | undefined =>
    config.repos.find((r) => r.id === repoId)?.github;

/** The driver stop the collector stored, else null (also when the stored text is not a stop). */
function readStop(store: Store, loopId: string): DriverStop | null {
  const raw = store.getSetting(driverStopKey(loopId));
  if (raw === null) return null;
  try {
    const v = parseJson<unknown>(raw, undefined, rethrowJson) as Partial<DriverStop> | null;
    return v && typeof v.reason === "string" && typeof v.at === "number" ? (v as DriverStop) : null;
  } catch {
    return null;
  }
}

/**
 * What turns a row's state with no run behind it: each loop's collector status and note, pause
 * flag, driver stop and newest run, the escalations, and each crew seat's session. Two equal signals mean no
 * such input changed between them. Reads what `loopViews` reads.
 */
export function stateInputs(config: CcConfig, store: Store, now: number = Date.now()): string {
  const status = new Map(store.status().map((s) => [s.collector, s]));
  const agents = configuredAgents(config);
  const seats = store.seatSessions(agents.filter((a) => a.kind === "crew").map((a) => a.id));
  return JSON.stringify([
    agents.map((agent) => {
      if (agent.kind === "crew") {
        const s = seats.get(agent.id);
        // an error read as idle once dismissed or old turns the row with no input change
        return [
          s?.state,
          s?.reason,
          s?.runId,
          s?.updatedAt,
          s?.errorSince,
          s !== undefined && errorSettled(s, store, now),
        ];
      }
      const loop = agent.loop;
      return [
        status.get(collectorName(loop.kind, loop.id))?.ok,
        status.get(collectorName(loop.kind, loop.id))?.error,
        status.get(noteCollectorName(loop.kind, loop.id))?.error,
        loopPause(loop, store, githubOf(config)),
        loop.kind === "studio-loop" ? store.getSetting(driverStopKey(loop.id)) : null,
        // a late line can turn the newest ended run blocked
        store.runs(agent.id, 1).map((r) => [r.id, r.status, r.endedAt]),
      ];
    }),
    store.escalations().map((e) => [e.repoId, e.source, e.id]),
  ]);
}

/** How long a seat shows Error with nothing running before it reads Idle (#2577). */
const SEAT_ERROR_SHOWN_MS = 30 * 60_000;

/**
 * An errored seat whose error is dealt with: FLIGHT dismissed its item, or it is SEAT_ERROR_SHOWN_MS
 * old. The row keeps its error in the store; only the HUD reads it as idle.
 */
function errorSettled(row: SeatSessionRow, store: Store, now: number): boolean {
  if (row.state !== "error") return false;
  return (
    now - (row.errorSince ?? row.updatedAt) >= SEAT_ERROR_SHOWN_MS ||
    store.acks().has(`error:${row.seatId}:${row.updatedAt}`)
  );
}

function loopViews(
  config: CcConfig,
  store: Store,
  now: number,
  lock: TestLockState = NO_LOCK,
  runsByAgent?: ReadonlyMap<string, Run[]>,
  seatRows?: ReadonlyMap<string, SeatSessionRow>,
  digests?: ReadonlyMap<string, RunDigest>,
): LoopView[] {
  const status = new Map(store.status().map((s) => [s.collector, s]));
  const inLine = new Set(lock.waiting.map((w) => w.runId));
  const escalations = store.escalations();
  return configuredAgents(config).map((agent) => {
    const runs = runsByAgent?.get(agent.id) ?? store.runs(agent.id, AGENT_RUNS);
    const storedRow =
      agent.kind === "crew" ? (seatRows?.get(agent.id) ?? store.seatSession(agent.id)) : null;
    const held = runs.find((run) => run.id === storedRow?.runId && run.agentId === agent.id);
    const seatRow =
      storedRow !== null && held?.endedAt !== null && errorSettled(storedRow, store, now)
        ? { ...storedRow, state: "idle" as const, reason: null }
        : storedRow;
    const latest = held?.endedAt === null ? held : (runs[0] ?? null);
    const lastOutput = latest
      ? lastOutputAt(
          digests?.get(latest.id)?.lastEventAt ?? store.digest(latest.id)?.lastEventAt ?? null,
          transcriptMtime(latest.transcriptPath),
        )
      : null;
    if (agent.kind === "crew") {
      const waiting = seatRow?.runId != null && inLine.has(seatRow.runId);
      // idle at its prompt with its run unreported: what it waits on, not the loop's "Working on"
      const waitingOn =
        held === undefined
          ? null
          : seatWaiting(
              seatRow,
              held,
              lastMessageOf(digests?.get(held.id) ?? store.digest(held.id)),
            );
      const waitingForLoop =
        seatRow?.state === "idle" &&
        held?.loop !== null &&
        held?.loop !== undefined &&
        held.loop.reportedEvidenceId > 0 &&
        store.runPush(held.id) !== null &&
        (held.loop.phase === "ci" || held.loop.phase === "review");
      const hud = crewHudState(
        seatRow,
        lastOutput,
        now,
        waiting,
        lockHeldSince(lock, seatRow),
        waitingOn !== null,
        waitingForLoop,
      );
      const reason =
        seatUnavailable(agent.seat) ??
        (hud === "waiting"
          ? waitingForLoop
            ? `waiting on ${held?.loop?.phase === "ci" ? "CI" : "review"}`
            : LOCK_WAITING_TEXT
          : (seatRow?.reason ?? waitingOn?.text ?? null));
      const view: AgentView = {
        id: agent.id,
        repoId: agent.repoId,
        ...crewFields(agent),
        loopKind: "crew",
        accountId: runAccountId(store, seatRow?.runId ?? null, agent.accountId),
        state:
          hud === "error"
            ? "error"
            : hud === "running" || hud === "stalled"
              ? "working"
              : hud === "waiting"
                ? "waiting-agent"
                : hud === "blocked"
                  ? "waiting-you"
                  : "idle",
        stateSince: seatRow?.updatedAt ?? (latest ? (latest.endedAt ?? latest.startedAt) : 0),
        currentRun: latest ? runSummary(latest) : null,
        paused: false,
        pausedBy: null,
        sourceError: hud === "error" ? (reason ?? "seat error") : null,
        // The seat's reason is its doing line, unless it is already the error text.
        note: hud === "error" ? null : reason,
        stop: null,
        lastOutputAt: lastOutput,
      };
      return {
        agent,
        runs,
        latest,
        view,
        seatRow,
        unreportedIdle: waitingOn !== null,
        waitingForLoop,
      };
    }
    const loop = agent.loop;
    const st = status.get(collectorName(loop.kind, loop.id));
    const sourceError = st && !st.ok ? (st.error ?? "collector failed") : null;
    const { paused, by: pausedBy, url: pausedByUrl } = loopPause(loop, store, githubOf(config));
    // Only a title marker (`[operator-decision]` / `[loop-blocked]` / `[mvp-ready]`) means the
    // loop waits on the operator; a label-only escalation is listed in Needs you and nothing more.
    const waitingOnOperator = escalations.some(
      (e) => e.repoId === loop.repoId && e.source === "title",
    );
    const note = status.get(noteCollectorName(loop.kind, loop.id))?.error ?? null;
    const stop = loop.kind === "studio-loop" ? readStop(store, loop.id) : null;
    const { state, since } = agentState({ runs, paused, sourceError, waitingOnOperator });
    const view: AgentView = {
      id: loop.id,
      repoId: loop.repoId,
      ...crewFields(agent),
      loopKind: loop.kind,
      accountId: loop.accountId,
      state,
      stateSince: since,
      currentRun: latest ? runSummary(latest) : null,
      paused,
      pausedBy,
      pausedByUrl,
      sourceError,
      note,
      stop,
      lastOutputAt: lastOutput,
    };
    return {
      agent,
      runs,
      latest,
      view,
      seatRow: null,
      unreportedIdle: false,
      waitingForLoop: false,
    };
  });
}

export function agentViews(config: CcConfig, store: Store, now: number = Date.now()): AgentView[] {
  return loopViews(config, store, now).map((l) => l.view);
}

/**
 * The open PR on the run's branch in the seat's repo (the newest, if several), as the row's review
 * state; null without a branch or an open PR.
 */
function reviewOf(
  store: Store,
  repoId: string,
  branch: string | null,
  inFlight: ReviewRow[],
  now: number,
  prs?: readonly PullRequestView[],
): CrewRow["review"] {
  if (branch === null) return null;
  const open = (prs ?? store.openPullRequests(repoId))
    .filter((p) => p.state === "open" && p.branch === branch)
    .sort((a, b) => b.number - a.number)[0];
  if (!open) return null;
  const state = open.isDraft
    ? "draft"
    : open.review === "changes" || open.review === "approved"
      ? open.review
      : "open";
  const reviewing = inFlight.findLast((r) => r.repoId === repoId && r.prNumber === open.number);
  const check = reviewCheckFor(store, repoId, now, inFlight)(open);
  return {
    prNumber: open.number,
    state,
    reviewing: reviewing?.seatId ?? null,
    ...(check === null ? {} : { check }),
  };
}

/** A writer seat's queued tickets in order, without the one it holds; [] for any other row. */
function queueOf(store: Store, agent: ConfiguredAgent): CrewQueueItem[] {
  if (agent.kind !== "crew" || modeOfSeat(agent.seat) !== "writer") return [];
  return store
    .queue(agent.id)
    .filter((q) => q.takenAt === null)
    .map((q, i) => ({ ref: `${q.repoId}#${q.issue}`, issue: q.issue, pos: i + 1 }));
}

/** A scratch seat's live review: its latest run is active and performs a review. */
function reviewingOf(store: Store, latest: Run | null): CrewRow["reviewing"] {
  if (latest === null || latest.endedAt !== null || latest.reviewId == null) return null;
  const rv = store.review(latest.reviewId);
  return rv === null ? null : { prNumber: rv.prNumber, sha: rv.sha, ref: latest.ticket };
}

const allTokens = (t: TokenUsage): number => t.input + t.output + t.cacheRead + t.cacheCreate;

/** How many of a seat's earlier runs are looked through for a cost rate. */
const COST_RATE_RUNS = 20;

/**
 * A running run's cost so far, for the ~Cost tile: a crew run's `costUsd` comes only from `result`
 * lines, so it lags a turn. Its own cost per token (at its latest `result`) carried over the tokens
 * folded since; with none yet, the newest earlier run of the seat and model that has a cost gives
 * the rate. Null when the run has ended (its `costUsd` is final) or no rate is known.
 */
function costEstimate(
  store: Store,
  seatId: string,
  run: Run,
  digest: RunDigest | null,
  previousRuns?: readonly Run[],
): number | null {
  if (run.status !== "running" || run.tokens === null) return null;
  const now = allTokens(run.tokens);
  const atResult = digest?.costTokens ?? null;
  if (run.costUsd !== null && atResult !== null && atResult > 0) {
    return (run.costUsd * now) / atResult;
  }
  for (const prev of previousRuns ?? store.runs(seatId, COST_RATE_RUNS)) {
    if (prev.id === run.id || prev.model !== run.model || prev.costUsd === null) continue;
    if (prev.tokens === null || allTokens(prev.tokens) <= 0) continue;
    return (now * prev.costUsd) / allTokens(prev.tokens);
  }
  return null;
}

/** A review in one of these states is on the review seat now. */
const REVIEWING: readonly ReviewState[] = ["queued", "starting", "running"];

/** Open note keys that say the operator is next on a run in review. */
const OPERATOR_NOTE_PREFIXES = ["ready:", "review:", "headmoved:"];
/** A review in one of these states is still to come from the review seat. */
const REVIEW_PENDING: readonly string[] = ["queued", "starting", "running", "failed"];

/** What a looped run waits on; the first matching rule wins (null: its seat is on it, or it is done). */
export function runWait(
  config: CcConfig,
  store: Store,
  run: Run,
  loop: NonNullable<Run["loop"]>,
  lock: TestLockState,
): LoopWait | null {
  if (run.endedAt !== null || loop.phase === "done") return null;
  if (lock.waiting.some((w) => w.runId === run.id)) return "lock";
  if (loop.phase === "parked") return "operator";
  if (asideWakeDue(store, run)) return "seat";
  if (loop.mainMerge) return "main";
  if (loop.phase === "ci") return "ci";
  if (loop.phase !== "review") return null;
  const keys = store.openNoteKeys(run.id);
  if (keys.some((k) => OPERATOR_NOTE_PREFIXES.some((p) => k.startsWith(p)))) return "operator";
  const push = store.runPush(run.id);
  if (reviewerOf(config, run.agentId) !== null && push !== null) {
    const cur = currentReview(store.reviewsOfRun(run.id), loop.epoch, push.sha);
    if (cur === null || REVIEW_PENDING.includes(cur.state)) return "retro";
  }
  return null;
}

/** What a rework due on a seat that is on another ticket reads: null when nothing holds it up. */
function reworkWaitText(store: Store, run: Run): string | null {
  const holder = store.seatSession(run.agentId)?.runId ?? null;
  if (holder === null || holder === run.id) return null;
  const held = store.run(holder);
  if (held === null || held.endedAt !== null || held.ticket === null) return null;
  const issue = held.ticket.slice(held.ticket.lastIndexOf("#"));
  return `rework waiting on ${seatCallSign(run.agentId)} (behind ${issue})`;
}

/** The current step's try and its limit, else null. */
function runTries(store: Store, run: Run, loop: NonNullable<Run["loop"]>): CrewLoop["tries"] {
  if (loop.phase === "ci")
    return {
      n: loop.ciFails + 1,
      max: run.profile ? profileLimits(run.profile.profile).tries : CI_TRIES,
      failures: loop.ciFails,
      runs: loopTries(run, store.loopEventsOfRun(run.id), null).filter((t) => t.step === "ci")
        .length,
    };
  if (loop.phase === "review") {
    const sent = fixesSent(store.claimedKeys(run.id), run.id, loop.epoch);
    const max = run.profile ? profileLimits(run.profile.profile).rounds : REVIEW_ROUNDS;
    return { n: Math.min(max, 1 + sent), max };
  }
  return null;
}

/**
 * The views below are rebuilt from every run, PR and digest row, and several callers (the pages, the
 * scheduler's ticks, FLIGHT's tools) ask for the same one many times a second. A view is reused
 * while the second it was built in is unchanged, the store has not been written since (by this
 * process or another), no file it read has changed, and the inputs that are in neither (config,
 * lock, login, CLI version) match.
 * The second is the coarsest bucket the age rules allow: they all compare whole seconds or
 * minutes (stall and wait thresholds, "5m ago"), so a view up to a second old shows the same.
 * Each caller gets its own copy, so one that sorts or edits what it was given cannot skew the others.
 */
const VIEW_MEMO_MS = 1_000;
const MEMO_ENTRIES = 16;

/** What a memoised view stands on: the store's write version and the files it read. */
interface Basis {
  version: string;
  files: FileDeps;
}
interface ViewMemo {
  bucket: number;
  entries: Map<string, Basis & { value: unknown; token: string }>;
}
const viewMemos = new WeakMap<Store, ViewMemo>();
const identities = new WeakMap<object, number>();
let nextIdentity = 0;
const identityOf = (o: object): number => {
  const known = identities.get(o);
  if (known !== undefined) return known;
  const id = ++nextIdentity;
  identities.set(o, id);
  return id;
};
/** Crew rows handed out of the memo: the memo entry they are a copy of, and what it stands on. */
const rowOrigins = new WeakMap<object, Basis & { token: string }>();

/** The CLI version for callers that have no use for it: one function, so they share an entry. */
export const NO_CLI_VERSION = (): string | null => null;

function memoised<T>(
  store: Store,
  now: number,
  key: unknown[],
  build: () => T,
  /** What the inputs of this view were built from, which it stands on too. */
  inherited?: Basis,
): { value: T } & Basis & { token: string } {
  const bucket = Math.floor(now / VIEW_MEMO_MS);
  let memo = viewMemos.get(store);
  if (!memo || memo.bucket !== bucket) {
    memo = { bucket, entries: new Map() };
    viewMemos.set(store, memo);
  }
  const k = JSON.stringify(key);
  const version = store.readVersion();
  const hit = memo.entries.get(k);
  if (hit?.version === version && filesUnchanged(hit.files))
    return { ...hit, value: cloneData(hit.value as T) };
  const built = collectFiles(build);
  if (inherited)
    for (const [f, seen] of inherited.files) if (!built.files.has(f)) built.files.set(f, seen);
  // names this build, so a view made from its rows is reused only while it is
  const token = `${bucket}/${++nextIdentity}`;
  // A build that wrote (a read that keeps bookkeeping) left the store at a newer version: not reusable.
  if (store.readVersion() === version) {
    memo.entries.delete(k);
    if (memo.entries.size >= MEMO_ENTRIES) {
      const oldest = memo.entries.keys().next();
      if (!oldest.done) memo.entries.delete(oldest.value);
    }
    memo.entries.set(k, {
      value: cloneData(built.value),
      version,
      files: built.files,
      token,
    });
  }
  return { value: built.value, version, files: built.files, token };
}

/** Drops the store's memoised views: something outside the store changed (a bus topic was emitted). */
export function forgetViews(store: Store): void {
  viewMemos.delete(store);
}

export function crew(
  config: CcConfig,
  store: Store,
  now: number,
  /** The test lock: a seat in line for it is waiting, not stalled. */
  lock: TestLockState = NO_LOCK,
  /** The CLI version; tests pass a stub. */
  cliVersion: () => string | null = claudeVersion,
  /** The Overview's rows: no event timelines are built, current or set-aside (see `crewSummary`). */
  summary = false,
): Crew {
  // Import operator config before capturing the memo's store version. Row projection stays read-only.
  for (const session of config.crew?.sessions ?? [])
    for (const seat of session.seats) store.instructions.syncFocus(seat, now);
  const { value, ...basis } = memoised(
    store,
    now,
    ["crew", config, lock, identityOf(cliVersion), summary],
    () => buildCrew(config, store, now, lock, cliVersion, summary),
  );
  rowOrigins.set(value.rows, basis);
  return value;
}

function buildCrew(
  config: CcConfig,
  store: Store,
  now: number,
  lock: TestLockState,
  cliVersion: () => string | null,
  summary: boolean,
): Crew {
  const boards = new Map<string, BoardItem[]>();
  const boardOf = (repoId: string): BoardItem[] => {
    let b = boards.get(repoId);
    if (!b) {
      b = config.repos.some((r) => r.id === repoId) ? store.board(repoId) : [];
      boards.set(repoId, b);
    }
    return b;
  };
  const ticketTitle = (ticket: string | null): string | null => {
    const t = ticket === null ? null : parseTicket(ticket);
    if (!t) return null;
    return boardOf(t.repoId).find((i) => i.issueNumber === t.number)?.title ?? null;
  };

  let version: string | null | undefined;
  const cliVersionOnce = (): string | null => {
    if (version === undefined) version = cliVersion();
    return version;
  };

  const prCache: PrCache = new Map();
  const configured = configuredAgents(config);
  const seatRows = store.seatSessions(
    configured.filter((agent) => agent.kind === "crew").map((agent) => agent.id),
  );
  const runsByAgent = store.runsForAgents(
    configured.map((agent) => agent.id),
    AGENT_RUNS,
    [...seatRows.values()].flatMap((seat) => (seat.runId === null ? [] : [seat.runId])),
  );
  const allRuns = [...runsByAgent.values()].flat();
  const latestRunIds = [...runsByAgent.entries()].flatMap(([agentId, runs]) => {
    const held = runs.find(
      (run) => run.id === seatRows.get(agentId)?.runId && run.agentId === agentId,
    );
    const latest = held?.endedAt === null ? held : runs[0];
    return latest ? [latest.id] : [];
  });
  const denialsByRun = store.guardHitCountsByRun(latestRunIds);
  const digestByRun = store.digests(latestRunIds);
  const contextWindows = store.digestContextWindows(allRuns.map((run) => run.id));
  const offSeatAll = store.offSeatRuns();
  const referencedPrs = [...allRuns, ...offSeatAll].flatMap((run) =>
    run.prs.flatMap((pr) => {
      const repo = config.repos.find((repo) => repo.github.toLowerCase() === pr.repo.toLowerCase());
      return repo ? [{ repoId: repo.id, number: pr.number }] : [];
    }),
  );
  const pullRequests = store.openAndReferencedPullRequests(
    config.repos.map((repo) => repo.id),
    referencedPrs,
  );
  for (const [repoId, rows] of pullRequests)
    prCache.set(repoId, new Map(rows.map((row) => [row.number, row])));
  const crewLoop = (run: Run, ticket: string | null): CrewLoop | null => {
    if (!run.loop) return null;
    const wait = runWait(config, store, run, run.loop, lock);
    return {
      phase: run.loop.phase,
      text: loopText(ticket, run.loop),
      prNumber: run.loop.prNumber,
      hold:
        run.loop.hold && (run.loop.phase === "parked" || run.loop.hold.worktree)
          ? {
              kind: run.loop.phase === "parked" ? run.loop.hold.kind : null,
              reason: run.loop.phase === "parked" ? run.loop.hold.reason : null,
              offSeat: !!run.loop.hold.worktree,
            }
          : null,
      tries: runTries(store, run, run.loop),
      wait,
      ...(wait === "seat" ? { waitText: reworkWaitText(store, run) } : {}),
      ...(run.profile
        ? {
            profile: run.profile.profile.name,
            step: profileStep(run.profile.profile, run.loop.phase),
            steps: run.profile.profile.steps.map((s) => ({ name: s.name, phase: s.phase })),
            planned: store.planLanded(run),
          }
        : {}),
    };
  };
  const eventIndex = summary ? null : runEventsIndex(store, now);
  const reviewsInFlight = store.reviewsIn(REVIEWING);
  const queuedReviews = new Map<string, ReviewRow>();
  for (const review of reviewsInFlight) {
    if (review.state !== "queued" || queuedReviews.has(review.seatId)) continue;
    const pr = pullRequests.get(review.repoId)?.find((p) => p.number === review.prNumber);
    if (pr?.state === "open" && pr.headSha === review.sha) queuedReviews.set(review.seatId, review);
  }
  const rows = loopViews(config, store, now, lock, runsByAgent, seatRows, digestByRun).map(
    ({ agent, runs, latest, view, seatRow, unreportedIdle, waitingForLoop }, index): CrewRow => {
      const digests = digestByRun;
      const digest = latest ? (digests.get(latest.id) ?? null) : null;
      let contextWindow: number | null = null;
      for (const r of runs) {
        const w = contextWindows.get(r.id) ?? null;
        if (w !== null) {
          contextWindow = w;
          break;
        }
      }
      const prs = latest ? runPrs(config, store, latest, prCache) : [];
      const ticket = latest ? runTicket(latest, prs) : null;
      const backgroundInFlight = (digest?.background.length ?? 0) > 0;
      const state =
        agent.kind === "crew"
          ? crewHudState(
              seatRow,
              view.lastOutputAt,
              now,
              seatRow?.runId != null && lock.waiting.some((w) => w.runId === seatRow.runId),
              lockHeldSince(lock, seatRow),
              unreportedIdle,
              waitingForLoop,
            )
          : hudState({
              state: view.state,
              paused: view.paused,
              stopped: view.stop !== null,
              lastOutputAt: view.lastOutputAt,
              now,
              backgroundInFlight,
            });
      // A stalled agent has been in that state since the silence reached the threshold, not
      // since its run began. A seat that wrote nothing counts from its row's last change. Never
      // before the view's own stateSince (the run start): output older than the run is no stall of it.
      const silentSince = view.lastOutputAt ?? seatRow?.updatedAt ?? null;
      const stateSince =
        state === "stalled" && silentSince !== null
          ? Math.max(
              stallStart(silentSince, agent.kind === "loop" && backgroundInFlight),
              view.stateSince,
            )
          : state === "waiting" && latest
            ? (lock.waiting.find((w) => w.runId === latest.id)?.since ?? view.stateSince)
            : view.stateSince;
      return {
        id: agent.id,
        ...(agent.kind === "crew" ? { crewPause: pausedSeat(store, agent.id) } : {}),
        ...(agent.kind === "crew" && agent.seat.displayCallSign !== undefined
          ? { displayCallSign: agent.seat.displayCallSign }
          : {}),
        ...(agent.kind === "crew"
          ? { focus: store.instructions.focus(agent.id).effectiveFocus }
          : {}),
        repoId: agent.repoId,
        index,
        hudState: state,
        ...(eventIndex === null
          ? {}
          : { events: latest ? runEvents(store, latest, now, eventIndex) : [] }),
        stateSince,
        accountId: view.accountId,
        kind: view.kind,
        loopKind: view.loopKind,
        role: view.role,
        mode: view.mode,
        area: view.area,
        model: view.model,
        sessionId: view.sessionId,
        cli:
          agent.kind === "crew"
            ? {
                version: cliVersionOnce(),
                effort: agent.seat.effort ?? null,
                budgetUsd: latest?.profile?.profile.budgetUsd ?? null,
              }
            : { version: null, effort: null },
        review:
          agent.kind === "crew"
            ? reviewOf(
                store,
                agent.repoId,
                latest?.branch ?? null,
                reviewsInFlight,
                now,
                pullRequests.get(agent.repoId),
              )
            : null,
        reviewing: reviewingOf(store, latest),
        ...(agent.kind !== "crew" || reviewingOf(store, latest) !== null
          ? {}
          : (() => {
              const queued = queuedReviews.get(agent.id);
              if (!queued) return {};
              const pr = pullRequests.get(queued.repoId)?.find((p) => p.number === queued.prNumber);
              return {
                queuedReview: {
                  repoId: queued.repoId,
                  prNumber: queued.prNumber,
                  sha: queued.sha,
                  ref: pr?.ticket ?? null,
                  position: 1,
                  reason:
                    pausedSeat(store, agent.id)?.reason ??
                    view.stop?.reason ??
                    (accountAtStop(config, store, agent.accountId, now)
                      ? "The reviewer's account is at its stop threshold."
                      : "Waiting for the reviewer to become available."),
                },
              };
            })()),
        paused: view.paused,
        ...(view.pausedBy
          ? { pausedBy: view.pausedBy, pausedByUrl: view.pausedByUrl ?? null }
          : {}),
        note: view.note,
        stop: view.stop,
        sourceError: view.sourceError,
        ticket,
        ticketTitle: latest ? runTicketTitle(latest, ticket, ticketTitle(ticket)) : null,
        loop: agent.kind === "crew" && latest ? crewLoop(latest, ticket) : null,
        offSeatRuns:
          agent.kind === "crew"
            ? offSeatAll
                .filter((r) => r.agentId === agent.id && r.id !== latest?.id)
                .flatMap((r): CrewOffSeatRun[] => {
                  const t = runTicket(r, runPrs(config, store, r, prCache));
                  const l = crewLoop(r, t);
                  return l
                    ? [
                        {
                          runId: r.id,
                          ...(eventIndex === null
                            ? {}
                            : { events: runEvents(store, r, now, eventIndex) }),
                          stateSince:
                            store.loopEventsOfRun(r.id).at(-1)?.at ?? r.endedAt ?? r.startedAt,
                          ticket: t,
                          ticketTitle: runTicketTitle(r, t, ticketTitle(t)),
                          loop: l,
                        },
                      ]
                    : [];
                })
            : [],
        queue: queueOf(store, agent),
        queuedMessages:
          agent.kind === "crew" && state === "parked" && seatRow
            ? store.commsCountTo(COMMS_CAPCOM, agent.id, seatRow.updatedAt)
            : 0,
        run: latest
          ? {
              id: latest.id,
              seq: latest.seq,
              startedAt: latest.startedAt,
              endedAt: latest.endedAt,
              status: latest.status,
              model: latest.model,
              branch: latest.branch,
              tokens: latest.tokens,
              costUsd: latest.costUsd,
              costEstimateUsd:
                agent.kind === "crew" ? costEstimate(store, agent.id, latest, digest, runs) : null,
            }
          : null,
        work:
          agent.kind === "crew" && latest
            ? {
                commits: store.authoredCommitCount(latest.id),
                denials: denialsByRun.get(latest.id) ?? 0,
              }
            : null,
        prs,
        summary: latest?.summary ?? null,
        digest: digest ? (({ toolStarts: _, attemptUsage: __, ...rest }) => rest)(digest) : null,
        contextWindow,
        lastOutputAt: view.lastOutputAt,
      };
    },
  );

  const dayStart = startOfLocalDay(now, config.operator.timezone);
  const agents = new Set(agentIds(config));
  let firstRunToday: number | null = null;
  for (const r of store.runsOverlapping(dayStart, now + 1)) {
    if (!agents.has(r.agentId) || r.startedAt < dayStart) continue;
    if (firstRunToday === null || r.startedAt < firstRunToday) firstRunToday = r.startedAt;
  }
  return { rows, firstRunToday };
}

const kindRank = (k: AttentionItem["kind"]): number => ATTENTION_KINDS.indexOf(k);

/** The watch's FLIGHT-down notes as items: folded into the one "FLIGHT is not triaging" item. */
const FLIGHT_DOWN_ITEMS: ReadonlySet<string> = new Set(
  FLIGHT_DOWN_NOTES.map((k) => `${NOTE_KEY}${k}`),
);

/**
 * Whether FLIGHT is triaging, and if not, why (FLIGHT_NOT_TRIAGING_CAUSES, "late" aside: that
 * depends on the items). `since`: when it stopped (its watch note, or its seat's last change);
 * `liveSince`: when its live run started, from which an item's triage window runs at the latest,
 * so FLIGHT coming back gets a fresh window rather than a backlog of missed ones.
 */
interface FlightTriage {
  flightId: string;
  repoId: string;
  triaging: boolean;
  /** Routes items as a live FLIGHT: live, or within the restart grace. */
  live: boolean;
  cause: Exclude<FlightNotTriagingCause, "late"> | null;
  /** The watch note's text, when one says why. */
  detail: string | null;
  since: number | null;
  liveSince: number;
  /** An "off" FLIGHT within FLIGHT_OFF_GRACE_MS: when the item will show, else null. */
  showsAt: number | null;
  /** The runaway breaker is tripped: FLIGHT stands down but the item shows only if items wait. */
  breaker?: boolean;
}

/**
 * The operator's call (#758): FLIGHT may brief it for the operator but never keep it. Unless it is
 * a hub alert, it reaches Needs you only through FLIGHT's brief (#1543). The decision kinds, an Update
 * only a person can run, the held hub Update (when FLIGHT cannot run it), and a run parked on its budget or account, or on the operator's acceptance.
 */
export function isOperatorCall(
  item: Pick<AttentionItem, "key" | "kind">,
  store: Store,
  config?: CcConfig,
): boolean {
  if (OPERATOR_CALL_KINDS.includes(item.kind)) return true;
  if (item.key === `${NOTE_KEY}${HUB_UPDATE_PERSON_KEY}`) return true;
  // the held Update is FLIGHT's to run where it can (#1834); without a config, or without that, it is the operator's
  if (item.key === `${NOTE_KEY}${HUB_UPDATE_HELD_KEY}`)
    return config === undefined || !flightRunsUpdate(config);
  if (item.key === `${NOTE_KEY}${FLIGHT_RUNAWAY_NOTE_KEY}`) return true;
  if (item.kind !== "blocked") return false;
  const park = noteParkOf(item, store);
  return park === "budget" || park === "account" || park === UAT_PARK;
}

/**
 * Kinds that, once FLIGHT misses them (or while nobody is triaging), `route` keeps the operator's;
 * unbriefed, the Needs you entry check (#1543) then folds them into the not-triaging count, which
 * notifies in their place.
 */
const STUCK_KINDS: readonly AttentionItem["kind"][] = [
  "stalled",
  "blocked",
  "parked",
  "lock",
  "error",
];

/**
 * The ticket and PR an item is about, with titles, from stored board and PR reads only
 * (#1543): the page pins them so a number never stands alone. The PR is the item's own (a PR item
 * or a PR address), else the open PR for its ticket.
 */
export function pinned(item: AttentionItem, store: Store, config: CcConfig): AttentionItem {
  // the item's own ticket, else the one FLIGHT named in its brief
  const ticket = item.ticket ?? item.brief?.ticket ?? null;
  const ref = ticket === null ? null : parseTicket(ticket);
  const card = ref === null ? undefined : store.boardItem(ref.repoId, ref.number);
  const key = /^pr:([^#]+)#(\d+):/.exec(item.key);
  const address = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(item.url ?? "");
  // a PR address names the GitHub repo, which maps to a configured repo id
  const own: [string, number] | null =
    key !== null
      ? [key[1] as string, Number(key[2])]
      : address !== null
        ? [
            config.repos.find((r) => r.github.toLowerCase() === address[1]?.toLowerCase())?.id ??
              "",
            Number(address[2]),
          ]
        : null;
  const repoId = own !== null ? own[0] : (ref?.repoId ?? item.repoId);
  // a PR address in a repo this hub does not have maps to "": pin no PR rather than a guess
  const pr = !repoId
    ? undefined
    : own !== null
      ? (store.pullRequestLink(repoId, { number: own[1] }) ?? undefined)
      : ticket === null
        ? undefined
        : (store.pullRequestLink(repoId, { ticket }) ?? undefined);
  if (ticket === null && pr === undefined) return item;
  return {
    ...item,
    pinned: {
      ...(ticket === null
        ? {}
        : { ticket: { ref: ticket, title: card?.title ?? null, url: card?.url ?? null } }),
      ...(pr === undefined
        ? {}
        : {
            pr: {
              ref: `${pr.repoId}#${pr.number}`,
              number: pr.number,
              title: pr.title,
              url: pr.url,
            },
          }),
    },
  };
}

/** Why FLIGHT's own question goes back to it after it wrote again past its brief (#1543). */
export const FLIGHT_ASKED_AGAIN =
  "FLIGHT asked again after this brief: brief_item one question that covers every question still open here, the earlier brief's ask included unless the operator answered it";

/**
 * Hub alerts the entry check passes that need the store to tell (#1543): the runaway breaker, and
 * a run stopped on a budget, which only the operator can lift. The rest of the alert list is in
 * core (`needsYouAlert`). None waits for a click the hub can make itself (#2215): the breaker is
 * lifted by the hub after a wait that grows each time it comes back; a budget park is the one real
 * decision here (raise a spend ceiling), and its note names that decision (core `budgetDecisionText`).
 * An "account" hold is still classed with the budget one: nothing in this build creates it, so this
 * only keeps a hold stored by an older hub as the operator's until its run is resumed or ended.
 * The hub's news about what it is putting right (`HUB_STOP_KEYS`) is not one: it asks the operator
 * nothing, so it goes to FLIGHT like any other note (#2285).
 */
export function hubAlert(item: Pick<AttentionItem, "key" | "kind">, store: Store): boolean {
  if (item.key === `${NOTE_KEY}${FLIGHT_RUNAWAY_NOTE_KEY}`) return true;
  if (sessionNote(item)) return true;
  if (item.kind !== "blocked") return false;
  const park = noteParkOf(item, store);
  return park === "budget" || park === "account";
}

/** Watch mode's note on a cmux session: the operator's own session, so his, never FLIGHT's to triage. */
const sessionNote = (item: Pick<AttentionItem, "key">): boolean =>
  item.key.startsWith(`${NOTE_KEY}${SESSION_NOTE_PREFIX}`);

/**
 * Hub alerts that are news about something the hub is putting right, by note key or key prefix:
 * machine capacity and a runaway file-change service (apps/server/src/telemetry/machine-capacity.ts,
 * judged again every minute and cleared when the cause passes), the CLI hold and upgrade
 * (cli/update.ts, retried on a timer), the CLI auto-rollback (cli/auto.ts: the hub rolled back and
 * keeps the bad version held until a newer one appears; a rollback that failed is retried on each
 * pass) and a seat's focus import (instructions/notices.ts, retried every
 * INSTRUCTION_FOCUS_RETRY_MS). None holds the operator's click as its only way out, so none is on
 * Needs you: they are FLIGHT's (#2285). hud.test.ts pins them to those modules' keys.
 */
export const HUB_STOP_KEYS = [
  `${NOTE_KEY}machine-capacity`,
  // a runaway fseventsd the hub could not restart, or one that keeps coming back
  // (telemetry/machine-capacity.ts): it holds nothing back and clears itself once a restart works
  // or the service is small again with no recent run of restarts; the sudoers rule that lets the
  // hub restart it is the one thing the operator can add
  `${NOTE_KEY}${FILE_SERVICE_RUNAWAY_KEY}`,
  `${NOTE_KEY}cli:claude`,
  `${NOTE_KEY}cli-auto`,
  // a seat's focus could not be imported: imported again on a timer (instructions/notices.ts)
  `${NOTE_KEY}instruction-focus`,
] as const;

/** The park kind of the run behind a note item, if any. */
function noteParkOf(item: Pick<AttentionItem, "key">, store: Store): string | undefined {
  const note = store.notes().find((n) => `${NOTE_KEY}${n.key}` === item.key);
  return note?.runId ? (store.run(note.runId)?.loop?.hold?.kind ?? undefined) : undefined;
}

/** Whether an item missed by FLIGHT reaches the operator as itself rather than being counted. */
const keptRaw = (
  item: Pick<AttentionItem, "key" | "kind">,
  store: Store,
  config?: CcConfig,
): boolean => isOperatorCall(item, store, config) || STUCK_KINDS.includes(item.kind);

/**
 * A seat's question FLIGHT passed to the operator with its brief: the operator's to answer, not
 * FLIGHT's. Passed without one (before #758), it is still FLIGHT's.
 */
export function questionWithOperator(
  q: { passedAt: number | null },
  brief: AttentionItem["brief"],
): boolean {
  return q.passedAt !== null && brief !== undefined && brief.for !== "flight";
}

/** When this hub process started (main.ts); null in a test or tool that never sets it. */
let hubStartedAt: number | null = null;
/** main.ts: a FLIGHT seat with no seat row yet counts as stopped since the hub started. */
export function markHubStarted(at: number | null): void {
  hubStartedAt = at;
}

/** Runs of FLIGHT walked back for `liveSince`: hours of a crash loop at FLIGHT_STARTS_MAX an hour. */
const LIVE_SINCE_RUNS = 30;

/**
 * When FLIGHT's current stretch of being up began: its live run's start, moved back over each
 * earlier run that ended within FLIGHT_OFF_GRACE_MS of the next one's start (a rotation, a quick
 * restart, a crash the watch recovered), so only a real outage gives items a fresh window and a
 * crash loop cannot keep resetting them.
 */
function flightLiveSince(store: Store, flightId: string, run: Run): number {
  let start = run.startedAt;
  for (const prev of store.runs(flightId, LIVE_SINCE_RUNS)) {
    if (prev.id === run.id || prev.startedAt >= start) continue;
    if (prev.endedAt === null || start - prev.endedAt > FLIGHT_OFF_GRACE_MS) break;
    start = prev.startedAt;
  }
  return start;
}

function flightTriage(config: CcConfig, store: Store, now: number): FlightTriage | null {
  const triage = flightTriageNow(config, store, now);
  if (triage === null) return null;
  // items raised while the breaker held FLIGHT back get a fresh window after the lift
  return { ...triage, liveSince: Math.max(triage.liveSince, runawayLiftedAt(store)) };
}

/**
 * How an open seat question (`ask:<id>`) is triaged now: null with no FLIGHT seat (the operator's
 * at once), else whether FLIGHT is triaging and when its triage window for a question asked at
 * `askedAt` ends. The same window the attention builder gives that item.
 */
export function seatQuestionTriage(
  config: CcConfig,
  store: Store,
  now: number,
  askedAt: number,
): { triaging: boolean; dueAt: number } | null {
  const triage = flightTriage(config, store, now);
  if (triage === null) return null;
  return {
    triaging: triage.triaging,
    dueAt: Math.max(askedAt, triage.liveSince) + FLIGHT_TRIAGE_WAIT_MS,
  };
}

function flightTriageNow(config: CcConfig, store: Store, now: number): FlightTriage | null {
  const found = flightSeat(config);
  if (found === null) return null;
  const flightId = found.seat.id;
  // FLIGHT's writes are stopped until the operator lifts the breaker, so it triages nothing:
  // items reach the operator at once
  const tripped = runawayTrip(store);
  if (tripped !== null) {
    return {
      flightId,
      repoId: found.session.repoId,
      triaging: false,
      live: false,
      cause: "down",
      detail: runawayTriageDetail(runawayWait(store, tripped.at)),
      since: tripped.at,
      liveSince: 0,
      showsAt: null,
      breaker: true,
    };
  }
  const live = flightLive(config, store);
  const notes = store.notes().filter((n) => n.dismissedAt === null);
  const note =
    notes.find((n) => n.key === FLIGHT_NOTE_KEY) ??
    notes.find((n) => n.key === FLIGHT_DOWN_NOTE_KEY);
  const row = store.seatSession(flightId);
  const run = row?.runId == null ? null : store.run(row.runId);
  const base = { flightId, repoId: found.session.repoId, live, liveSince: 0, showsAt: null };
  if (note !== undefined) {
    return {
      ...base,
      triaging: false,
      cause: note.key === FLIGHT_NOTE_KEY ? "start-failed" : "down",
      detail: note.text,
      since: note.at,
      liveSince: live && run !== null ? flightLiveSince(store, flightId, run) : 0,
    };
  }
  if (live) {
    return {
      ...base,
      triaging: true,
      cause: null,
      detail: null,
      since: null,
      liveSince: run === null ? 0 : flightLiveSince(store, flightId, run),
    };
  }
  // never run: down since this hub started (a test without a start time: just now, so in grace)
  const since = row === null ? (hubStartedAt ?? now) : Math.max(row.updatedAt, run?.endedAt ?? 0);
  if (row?.state === "stopped") {
    return { ...base, triaging: false, cause: "stopped", detail: null, since };
  }
  // parked is an outage, not a restart: no grace (the watch's note, when raised, says more)
  if (row?.state === "parked") {
    return { ...base, triaging: false, cause: "down", detail: "FLIGHT is parked.", since };
  }
  const showsAt = since + FLIGHT_OFF_GRACE_MS;
  if (now < showsAt) {
    // Within the restart grace (a rotation, a crash the watch recovers, a hub restart) FLIGHT
    // still counts as triaging, so items keep their windows and a "late" item carries through
    // rather than vanishing and notifying again when FLIGHT is back.
    const last = run ?? store.runs(flightId, 1)[0] ?? null;
    return {
      ...base,
      live: true,
      triaging: true,
      cause: null,
      detail: null,
      since,
      liveSince: last === null ? 0 : flightLiveSince(store, flightId, last),
      showsAt,
    };
  }
  return { ...base, triaging: false, cause: "off", detail: null, since };
}

/** When a not-running FLIGHT's grace ends and its "not triaging" item shows; null if not pending. */
export function flightNotTriagingDueAt(config: CcConfig, store: Store, now: number): number | null {
  return flightTriage(config, store, now)?.showsAt ?? null;
}

/** "14:05" today, "27 Oct 14:05" before today, in the operator's timezone. */
export function sinceText(
  at: number,
  now: number,
  timeZone: string,
  locale: string = DEFAULT_LOCALE,
): string {
  const hm = clockHm(at, timeZone);
  if (at >= startOfLocalDay(now, timeZone)) return hm;
  const day = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    timeZone,
  }).format(at);
  return `${day} ${hm}`;
}

/** An attention item before its ack is read; the server always knows its owner. */
type OwnedItem = Omit<AttentionItem, "acked" | "owner"> & { owner: AttentionOwner };

/** Escalation kinds that name the operator; any other is a loop's own. */
const OPERATOR_ESCALATIONS: readonly Escalation["kind"][] = [
  "operator-decision",
  "mvp-ready",
  "autonomy-question",
];

/** The login a draft PR belongs to when it is not the hub's: its author, else an assignee. */
function otherLogin(
  pr: Pick<PullRequestView, "author" | "assignees">,
  hubLogin: string | null,
): string | null {
  if (hubLogin === null) return null;
  const logins = [pr.author ?? null, ...(pr.assignees ?? [])];
  return logins.find((l): l is string => l !== null && l !== hubLogin) ?? null;
}

/** `30m`, or `1h 5m` from an hour: a span in the stalled item's text. */
function spanText(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * What a stalled seat is doing, so FLIGHT can tell a long test from a dead loop (#2458): the open
 * call, its command (cut at LIVE_COMMAND_MAX), how long it has run, any repeating output, and when
 * the transcript last grew. With no open call it is the bare STALL_TEXT.
 */
export function stalledText(
  digest: RunDigest | null | undefined,
  now: number,
  lastWriteAt: number,
): string {
  const live = digest?.liveTool;
  if (!live) return STALL_TEXT;
  const command = live.command ?? live.detail;
  const parts = [
    STALL_TEXT,
    `in ${live.name} for ${spanText(now - live.since)}${command ? `: ${Array.from(command).slice(0, LIVE_COMMAND_MAX).join("")}` : ""}`,
  ];
  if (live.repeating) parts.push(`repeating output: ${live.repeating}`);
  parts.push(`transcript last written ${spanText(now - lastWriteAt)} ago`);
  return parts.join(" · ");
}

/**
 * Needs-you items: every escalation, every stalled loop (keyed by run and last output, so a new
 * stall, on a new run or later in the same one, pulses again) and every loop in error (keyed by
 * its last success, so a failure after a recovery pulses again); the crew's open questions; and the test lock when its holder has stalled with seats in line.
 * Messages are not needs: unread chatter is counted on its Comms thread. FLIGHT's own lines count
 * only as an `@CAPCOM` question (a `tag` for the operator); another agent's `@CAPCOM` tag, or a
 * question on its direct line, is FLIGHT's to triage and reaches the operator only through a brief
 * FLIGHT writes for them. So is a seat's `ask_flight` question: its `ask:` item alone (never also
 * the Comms line that mirrors it), FLIGHT's from the start until FLIGHT briefs it for the operator.
 * While FLIGHT is not triaging, one "FLIGHT is not triaging" item stands for all of them.
 * Sorted by ATTENTION_KINDS order, then time; `acked` from the acks table.
 */
export function attentionItems(
  config: CcConfig,
  store: Store,
  now: number,
  lock: TestLockState = NO_LOCK,
  /** The crew rows at `now` (built with `lock`), when the caller has already built them. */
  rows?: CrewRow[],
  /** The hub's own `gh` login, to tell another login's draft PRs from its own; null when unread. */
  hubLogin: string | null = null,
  includeHeld = false,
  /** Keep stale items (#2285): the hub's question sweep closes them and tells their seats. */
  includeStale = false,
): AttentionItem[] {
  // no caller's rows: the summary crew, since attention never reads the event timelines
  const given = rows ?? crew(config, store, now, lock, undefined, true).rows;
  const origin = rowOrigins.get(given);
  return memoised(
    store,
    now,
    [
      "attention",
      config,
      lock,
      origin?.token ?? identityOf(given),
      hubLogin,
      includeHeld,
      includeStale,
    ],
    () => buildAttentionItems(config, store, now, lock, given, hubLogin, includeHeld, includeStale),
    origin,
  ).value;
}

function buildAttentionItems(
  config: CcConfig,
  store: Store,
  now: number,
  lock: TestLockState,
  rows: CrewRow[],
  hubLogin: string | null,
  includeHeld: boolean,
  includeStale: boolean,
): AttentionItem[] {
  const acks = store.acks();
  const briefs = store.briefs();
  const status = new Map(store.status().map((s) => [s.collector, s]));
  const items: OwnedItem[] = [];

  const flightId = flightSeat(config)?.seat.id ?? null;
  for (const agent of configuredAgents(config)) {
    const own = agent.id === flightId;
    // with no FLIGHT seat, another agent's chatter has nobody to triage it but its Comms thread
    if (!own && flightId === null) continue;
    const lines = attentionChatter(store, agent.id, agent.kind === "crew", own);
    for (const kind of ["tag", "message"] as const) {
      const messages = lines[kind];
      const first = messages[0];
      const last = messages.at(-1);
      if (!first || !last) continue;
      // An item is keyed on its first unread line, so a brief stays attached while its writer
      // writes again until the thread is read. FLIGHT's own question too (#1543): it reaches Needs
      // you only through its brief, and a new key would drop the briefed one. FLIGHT's digest lists
      // it again when FLIGHT writes after briefing it.
      const keyed = first;
      items.push({
        // routed below: FLIGHT's question stays the operator's; another agent's line is FLIGHT's
        // unless FLIGHT briefs it for the operator
        owner: OWNER_OPERATOR,
        key: `${kind}:${agent.id}:${keyed.id}`,
        kind,
        agentId: agent.id,
        repoId: agent.repoId,
        text: kind === "tag" ? last.text.replace(/^[→←]\s*[^:]+:\s*/, "") : last.text,
        at: last.at ?? 0,
        messageAt: last.at,
        tool: null,
        url: null,
        escalationId: null,
        ticket: last.ticket,
      });
    }
  }

  // A labelled direct question or blocker stays in its conversation while its addressee has the
  // first fifteen minutes to react. After that it is a durable FLIGHT triage item, rather than an
  // unbounded stream of unread-chatter items.
  for (const message of store.openCommsItems()) {
    const author = config.crew?.sessions.flatMap((s) => s.seats).find((s) => s.id === message.from);
    if (message.at < COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT) continue;
    const flightQuestion =
      message.from === flightSeat(config)?.seat.id &&
      message.to === COMMS_CAPCOM &&
      message.label === "question";
    if (!flightQuestion && now < message.at + COMMS_FLIGHT_ESCALATION_MS) continue;
    const ticket = /^(.+)#(\d+)$/.exec(message.ticket ?? "");
    const prNumber = /^PR (\d+)$/.exec(message.ref ?? "")?.[1];
    const flight = flightSeat(config);
    const senderRepoId =
      message.from === flight?.seat.id
        ? flight.session.repoId
        : config.crew?.sessions.find((session) =>
            session.seats.some((seat) => seat.id === message.from),
          )?.repoId;
    const repoId =
      ticket?.[1] ??
      senderRepoId ??
      (prNumber === undefined
        ? undefined
        : (store.commsForTicket(message.ref ?? "", message.ticket ?? undefined).repoId ??
          undefined));
    if (
      resolvedCommsReason(
        store,
        message,
        author !== undefined && author.role !== "FLIGHT",
        repoId,
      ) !== null
    )
      continue;
    if (flightQuestion && flightQuestionChoice(store, message.id, message.from)) continue;
    // FLIGHT's old "For the controller:" notes: there is no controller to read them, and they
    // were never questions for the operator
    if (message.from === flight?.seat.id && isForTheController(message.text)) continue;
    items.push({
      owner: OWNER_OPERATOR,
      key:
        message.from === flight?.seat.id && message.to === COMMS_CAPCOM
          ? canonicalFlightQuestionKey(store, message.id, flight.seat.id)
          : `${COMMS_OPEN_PREFIX}${message.id}`,
      kind: message.label === "blocker" ? "blocked" : "question",
      agentId: message.from,
      repoId: repoId ?? null,
      text: message.text,
      tool: null,
      at: message.at,
      messageAt: message.at,
      url: null,
      escalationId: null,
      ticket: message.ticket,
    });
  }

  for (const e of store.escalations()) {
    // an escalation whose issue the board has since seen closed no longer holds
    if (store.boardItem(e.repoId, e.issueNumber)?.closed === true) continue;
    // A paused, parked or stopped loop asks nobody: its open escalations stay on its card until
    // it runs again.
    const loopRow = rows.find((r) => r.kind === "loop" && r.repoId === e.repoId);
    const loopIdle =
      loopRow !== undefined &&
      (loopRow.paused || loopRow.hudState === "parked" || loopRow.hudState === "stopped");
    items.push({
      // a needs-you label asks the operator whatever the kind, unless its loop is paused, parked or
      // stopped; a [loop-blocked] title is always the loop's
      owner:
        !loopIdle && (e.source === "label" || OPERATOR_ESCALATIONS.includes(e.kind))
          ? OWNER_OPERATOR
          : OWNER_LOOP,
      key: `esc:${e.id}`,
      kind: escalationKind(e),
      agentId: config.loops.find((l) => l.repoId === e.repoId)?.id ?? null,
      repoId: e.repoId,
      text: e.title,
      tool: null,
      at: e.openedAt,
      url: e.url,
      escalationId: e.id,
      ticket: e.id,
    });
  }

  for (const row of rows) {
    const stalledAt = row.lastOutputAt ?? (row.kind === "crew" ? row.stateSince : null);
    if (row.hudState === "stalled" && row.run && stalledAt !== null) {
      items.push({
        owner: row.kind === "loop" ? OWNER_LOOP : OWNER_OPERATOR,
        key: `stall:${row.id}:${row.run.id}:${stalledAt}`,
        kind: "stalled",
        agentId: row.id,
        repoId: row.repoId,
        text: stalledText(row.digest, now, stalledAt),
        tool: row.digest?.liveTool?.name ?? null,
        at: stalledAt,
        url: null,
        escalationId: null,
        ticket: null,
      });
    } else if (row.hudState === "error" && row.sourceError !== null) {
      // Every error row has a sourceError: loopViews gives a failing collector "collector failed"
      // when it stored no text, and a seat "seat error".
      // A loop's error is keyed by its collector's last success; a seat's by its last state change.
      const st =
        row.loopKind === "crew" ? undefined : status.get(collectorName(row.loopKind, row.id));
      items.push({
        owner: row.kind === "loop" ? OWNER_LOOP : OWNER_OPERATOR,
        key:
          row.kind === "crew"
            ? `error:${row.id}:${row.stateSince}`
            : `error:${row.id}:${st?.lastOkAt ?? "never"}`,
        kind: "error",
        agentId: row.id,
        repoId: row.repoId,
        text: row.sourceError,
        tool: null,
        // stable while it keeps failing: its ack and brief must not age with every poll
        at:
          row.kind === "crew"
            ? row.stateSince
            : (st?.lastOkAt ?? st?.failingSince ?? st?.at ?? now),
        url: null,
        escalationId: null,
        ticket: null,
      });
    }
  }

  // A PR waits on you when it is linked to a ticket on a configured board and no agent is running
  // on that ticket (the loops merge their own PRs; see PR_WAIT_MS). A ticket whose run is still
  // open is the crew's, whether or not a seat is running on it (set aside, queued, held).
  const unownedReviews = new Set<string>();
  const working = new Set(
    rows.filter((r) => r.run?.status === "running" && r.ticket !== null).map((r) => r.ticket),
  );
  for (const ticket of store.activeTickets()) working.add(ticket);
  // a run the hub set aside for not reporting left its PR with nobody: it needs a run at once
  const silentHeld = new Set(silentHeldRuns(store).map((x) => x.run.ticket));
  for (const repo of config.repos) {
    // a paused, parked or stopped loop's PRs wait on nobody: they stay on its card
    const loopRow = rows.find((r) => r.kind === "loop" && r.repoId === repo.id);
    if (
      loopRow !== undefined &&
      (loopRow.paused || loopRow.hudState === "parked" || loopRow.hudState === "stopped")
    )
      continue;
    // a ticket the board has seen closed clears its PR's item
    const onBoard = new Set(
      store
        .board(repo.id)
        .filter((b) => !b.closed)
        .map((b) => `${repo.id}#${b.issueNumber}`),
    );
    for (const pr of store.openPullRequests(repo.id).sort((a, b) => b.number - a.number)) {
      if (pr.ticket === null || !onBoard.has(pr.ticket)) continue;
      const action = prYouAction(pr, working.has(pr.ticket), now, silentHeld.has(pr.ticket));
      if (action === null) continue;
      // a draft another login's run opened is that lane's to decide
      const lane = pr.isDraft ? otherLogin(pr, hubLogin) : null;
      const crewed = config.crew?.sessions.some((session) => session.repoId === repo.id) ?? false;
      const loopOwner =
        loopRow && (!crewed || pr.branch === loopRow.run?.branch || pr.ticket === loopRow.ticket)
          ? loopRow
          : null;
      // A review no run owns is FLIGHT's to route (whatever the PR's login), never the operator's.
      const flightReview = !loopOwner && !pr.isDraft && action === "review" && flightId !== null;
      if (flightReview) unownedReviews.add(`pr:${pr.repoId}#${pr.number}:${pr.updatedAt}`);
      items.push({
        owner: loopOwner
          ? OWNER_LOOP
          : lane === null
            ? pr.isDraft && flightId !== null
              ? OWNER_FLIGHT
              : OWNER_OPERATOR
            : laneOwner(lane),
        key: `pr:${pr.repoId}#${pr.number}:${pr.updatedAt}`,
        kind: "pr",
        agentId: loopOwner?.id ?? null,
        repoId: pr.repoId,
        text: `PR #${pr.number} · ${loopOwner ? (loopOwner.displayCallSign ?? loopOwner.id) : pr.isDraft && flightId !== null ? "FLIGHT" : "You"}: ${action}`,
        tool: null,
        at: pr.updatedAt,
        url: pr.url,
        escalationId: null,
        ticket: pr.ticket,
      });
    }
  }

  // A person waits on you: an open GitHub notification thread of a configured repo.
  const crewed = new Set(config.repos.map((r) => r.id));
  for (const n of store.notifications()) {
    if (!crewed.has(n.repoId) || !notificationOpen(n) || n.message?.disposition === "digest")
      continue;
    items.push({
      owner: OWNER_OPERATOR,
      key: personKey(n),
      kind: "person",
      agentId: null,
      repoId: n.repoId,
      text: personText(n),
      tool: null,
      at: n.updatedAt,
      url: n.url,
      escalationId: null,
      ticket: n.subjectType === "Issue" && n.number !== null ? `${n.repoId}#${n.number}` : null,
    });
  }

  items.push(...crewItems(config, store, lock, rows, now));

  const triage = flightTriage(config, store, now);
  const live = triage?.live ?? false;
  const triaging = triage?.triaging ?? false;
  // FLIGHT's own questions (from before #758, when it had a question tool) stay the operator's.
  const flightAsks = new Set(
    store
      .openQuestions()
      .filter((q) => q.agentId === flightId)
      .map((q) => `ask:${q.id}`),
  );
  /**
   * Missed or late: with a FLIGHT seat it stays FLIGHT's, counted by the one not-triaging item,
   * except an operator's call or a stuck run, which reaches the operator as itself.
   */
  const missed = (item: AttentionItem, triageDueAt?: number): AttentionItem => ({
    ...item,
    ...(triage === null || keptRaw(item, store, config) ? {} : { owner: OWNER_FLIGHT }),
    flightTriage: "missed",
    ...(triageDueAt === undefined ? {} : { triageDueAt }),
  });
  const closures = store.closedItemKeys();
  const held = holds(store);
  const currentBrief = (i: OwnedItem) => {
    const saved = briefs.get(i.key);
    // Retain automatic hub briefs as history, without exposing them as operator questions.
    const legacyCommsBrief =
      i.key.startsWith(COMMS_OPEN_PREFIX) && saved?.by === "hub" && saved.for !== "flight";
    // an operator brief expires after 14 days (#2285): FLIGHT asks again if it still matters
    const expired =
      saved !== undefined && saved.for !== "flight" && now - saved.at >= STALE_ITEM_MS;
    return legacyCommsBrief ||
      expired ||
      (saved && store.choice(i.key, saved.at)) ||
      (saved && saved.at < i.at && (i.key.startsWith(NOTE_KEY) || saved.for === "flight"))
      ? undefined
      : saved;
  };
  /** The item's ask was closed without an answer: FLIGHT's own tag leaves, the rest is FLIGHT's. */
  const closedAsk = (i: OwnedItem): boolean => {
    const list = closures.get(i.key);
    if (list === undefined) return false;
    const at = questionAskAt(i, currentBrief(i));
    // a closure covers the item as it stood: one raised again after it is a new item
    // an answer is not a close: the answered item stays as it is, and leaves the operator's set
    return list.some((c) => c.kind !== "answered" && c.askAt === at && c.at >= i.at);
  };
  const route = (i: OwnedItem): AttentionItem => {
    if (closedAsk(i) && !ownReply(i, flightId)) {
      const { brief: _closed, ...rest } = {
        ...i,
        acked: (acks.get(i.key) ?? -1) >= i.at,
      } as AttentionItem;
      if (triage === null) return rest;
      return triaging
        ? { ...rest, owner: OWNER_FLIGHT, flightTriage: "handling" }
        : { ...rest, owner: OWNER_FLIGHT, flightTriage: "down" };
    }
    // A new note is a new ask; a stored answer retires the old brief.
    const retained = currentBrief(i);
    const brief = retained
      ? {
          ...retained,
          state: briefReadState(config, store, { ...i, acked: false }, retained),
          ...(retained.binding
            ? { choice: store.briefChoice(retained.binding.epoch) ?? undefined }
            : {}),
        }
      : undefined;

    // An ack covers the item as it was: a re-raised note, a newer line or a new or changed ask
    // for the operator is unread again.
    const sourceMessageId = i.agentId ? flightQuestionMessageId(i.key, i.agentId) : null;
    const ackAt =
      sourceMessageId !== null &&
      i.agentId !== null &&
      isFlightOperatorQuestion(store, sourceMessageId, i.agentId) &&
      flightQuestionChoice(store, sourceMessageId, i.agentId) === null
        ? undefined
        : acks.get(i.key);
    const askAt = brief !== undefined && brief.for !== "flight" ? (brief.askAt ?? brief.at) : 0;
    const item: AttentionItem = {
      ...i,
      ...(brief === undefined ? {} : { brief }),
      acked:
        ackAt !== undefined &&
        ackAt >= Math.max(i.at, askAt) &&
        (!brief?.binding ||
          (store.getSetting(`brief-ack:${i.key}`) === brief.binding.epoch &&
            (((brief.choice === undefined ||
              ["refused", "unknown", "stale", "canceled"].includes(brief.choice.state)) &&
              brief.state?.freshness === "current") ||
              (brief.choice?.state === "applied" &&
                brief.choice.settledSourceRevision ===
                  briefSourceRevision(
                    config,
                    store,
                    { ...i, acked: false },
                    brief.binding.actions.map((entry) => entry.action),
                  ))))),
    };
    if (
      brief?.for === "operator" &&
      brief.recommendation.trim() !== "" &&
      (i.owner === OWNER_CONTROLLER || i.owner === OWNER_FLIGHT)
    )
      return { ...item, owner: OWNER_OPERATOR };
    // An Update only a person can run reaches the operator at once, with its reason
    if (i.key === `${NOTE_KEY}${HUB_UPDATE_PERSON_KEY}`) return item;
    if (sessionNote(i)) return item;
    // The held Update (#1834): FLIGHT's to run in a quiet gap. FLIGHT may hold it on purpose (a
    // seat mid-check, a fix about to merge), so no timer hands it on: it stays FLIGHT's while
    // FLIGHT is triaging, and is the operator's as itself only when FLIGHT is not.
    if (i.owner === OWNER_FLIGHT && i.key === `${NOTE_KEY}${HUB_UPDATE_HELD_KEY}`) {
      if (triage === null || !triaging) return { ...item, owner: OWNER_OPERATOR };
      return { ...item, owner: OWNER_FLIGHT, flightTriage: "handling" };
    }
    // A seat's question is FLIGHT's from the start (#758); only FLIGHT's brief makes it the
    // operator's. With no FLIGHT seat nobody else can answer it, so it is the operator's.
    const seatAsk = i.kind === "question" && i.key.startsWith("ask:") && !flightAsks.has(i.key);
    const unansweredComms = i.key.startsWith(COMMS_OPEN_PREFIX);
    if (unansweredComms && triage !== null) {
      if (brief !== undefined && brief.for !== "flight") return item;
      if (!triaging) return { ...item, owner: OWNER_FLIGHT, flightTriage: "down" };
      if (brief?.for === "flight")
        return { ...item, owner: OWNER_FLIGHT, flightTriage: "handling" };
      const triageDueAt = i.at + COMMS_FLIGHT_ESCALATION_MS + COMMS_CAPCOM_ESCALATION_MS;
      return now < triageDueAt
        ? { ...item, owner: OWNER_FLIGHT, flightTriage: "waiting", triageDueAt }
        : missed(item, triageDueAt);
    }
    if (seatAsk && triage !== null) {
      if (brief !== undefined && brief.for !== "flight") return item;
      if (!triaging) return { ...item, owner: OWNER_FLIGHT, flightTriage: "down" };
      if (brief?.for === "flight")
        return { ...item, owner: OWNER_FLIGHT, flightTriage: "handling" };
      const triageDueAt = Math.max(i.at, triage.liveSince) + FLIGHT_TRIAGE_WAIT_MS;
      return now < triageDueAt
        ? { ...item, owner: OWNER_FLIGHT, flightTriage: "waiting", triageDueAt }
        : missed(item, triageDueAt);
    }
    // an Audit repeat card left unready is FLIGHT's from the start, with the usual window (#2578)
    if (i.key.startsWith(NOTE_KEY) && isAuditRepeatNoteKey(i.key.slice(NOTE_KEY.length))) {
      if (triage === null) return item;
      if (brief?.for === "flight")
        return { ...item, owner: OWNER_FLIGHT, flightTriage: triaging ? "handling" : "down" };
      if (!triaging) return { ...item, owner: OWNER_FLIGHT, flightTriage: "down" };
      const triageDueAt = Math.max(i.at, triage.liveSince) + FLIGHT_TRIAGE_WAIT_MS;
      return now < triageDueAt
        ? { ...item, owner: OWNER_FLIGHT, flightTriage: "waiting", triageDueAt }
        : missed(item, triageDueAt);
    }
    if (brief?.for === "flight" && !protectedDecisionItem(store, item, config, now))
      return { ...item, owner: OWNER_FLIGHT, flightTriage: triaging ? "handling" : "down" };
    if (i.owner !== OWNER_OPERATOR || flightAsks.has(i.key) || ownReply(i, flightId)) return item;
    if (brief !== undefined && brief.for !== "flight") return item;
    // FLIGHT's review queue, even when FLIGHT is not triaging: the count item carries it
    if (unownedReviews.has(i.key) && (!live || !triaging))
      return { ...item, owner: OWNER_FLIGHT, flightTriage: "down" };
    // nobody is triaging: an operator's call or a stuck run goes straight to the operator
    if (!live || (!triaging && keptRaw(i, store, config))) return item;
    if (brief?.for === "flight") return { ...item, owner: OWNER_FLIGHT, flightTriage: "handling" };
    // A PR only becomes an attention item after its existing quiet wait.
    const raisedAt =
      i.kind === "stalled"
        ? (rows.find((r) => r.id === i.agentId)?.stateSince ?? i.at)
        : i.at + (i.kind === "pr" ? PR_WAIT_MS : 0);
    const triageDueAt = Math.max(raisedAt, triage?.liveSince ?? 0) + FLIGHT_TRIAGE_WAIT_MS;
    return now < triageDueAt
      ? { ...item, owner: OWNER_FLIGHT, flightTriage: "waiting", triageDueAt }
      : missed(item, triageDueAt);
  };
  /**
   * The Needs you entry check (#1543): with a FLIGHT seat, an operator item that is neither a hub
   * alert nor FLIGHT's complete question goes back to FLIGHT with the reasons. Protected items
   * included: they reach the operator through FLIGHT's brief, or, while FLIGHT is not triaging,
   * counted under the one not-triaging alert.
   */
  const entryCheck = (item: AttentionItem): AttentionItem => {
    if (triage === null || item.owner !== OWNER_OPERATOR || hubAlert(item, store)) return item;
    // FLIGHT's own question item spans its unread lines: a brief older than the latest line
    // answers an earlier question, so the operator would read a stale ask
    const restated =
      ownReply(item, flightId) &&
      item.brief !== undefined &&
      item.brief.for !== "flight" &&
      item.brief.at < item.at;
    const returned = restated
      ? [FLIGHT_ASKED_AGAIN]
      : needsYouEntryFaults(item, crewSeatIds(config));
    if (returned.length === 0) return item;
    // a default applies only to the operator's item, so a returned one carries none
    const { defaultDueAt: _default, ...rest } = item;
    const back: AttentionItem = { ...rest, owner: OWNER_FLIGHT, returned };
    // restated: FLIGHT owes a new brief on a question the operator was already shown, so a
    // missed rebrief counts under the not-triaging alert rather than going quiet
    if (restated) {
      // acked at or after the newest line: FLIGHT's dismiss withdraws its own question, briefed ask
      // included, as the spec lets FLIGHT withdraw a question it wrote that is not protected
      if (item.acked) return { ...back, flightTriage: "handling" };
      if (!triaging) return { ...back, flightTriage: "down" };
      // a fresh window after FLIGHT restarts or the hub updates, as for any returned item
      const triageDueAt =
        Math.max(item.at, item.holdReleasedAt ?? 0, triage.liveSince, hubStartedAt ?? 0) +
        FLIGHT_TRIAGE_WAIT_MS;
      return { ...back, flightTriage: now < triageDueAt ? "waiting" : "missed", triageDueAt };
    }
    // FLIGHT's own line to the operator: FLIGHT wrote it, so it is never work waiting on FLIGHT
    if (ownReply(item, flightId) || flightAsks.has(item.key))
      return { ...back, flightTriage: "handling" };
    // read, and FLIGHT may have dismissed it (dismiss acks): dealt with unless protected, which
    // FLIGHT cannot dismiss, so the read was the operator's and FLIGHT still owes it a brief
    if (item.acked && !protectedDecisionItem(store, item, config, now))
      return { ...back, flightTriage: "handling" };
    // nobody triaging: counted under the one alert, even an item FLIGHT kept
    if (!triaging) return { ...back, flightTriage: "down" };
    if (item.brief?.for === "flight") return { ...back, flightTriage: "handling" };
    // FLIGHT's window starts when it could first see the item as its own: raised, briefed,
    // released from a hold, FLIGHT live, or this hub started (so a rollout is not "late" at once)
    const triageDueAt =
      Math.max(
        item.at,
        item.brief?.at ?? 0,
        item.holdReleasedAt ?? 0,
        triage.liveSince,
        hubStartedAt ?? 0,
      ) + FLIGHT_TRIAGE_WAIT_MS;
    return { ...back, flightTriage: now < triageDueAt ? "waiting" : "missed", triageDueAt };
  };
  const result: AttentionItem[] = items
    // the watch's FLIGHT-down notes are the not-triaging item's reason, never items of their own
    .filter((i) => !FLIGHT_DOWN_ITEMS.has(i.key))
    // stale items are settled on load (#2285): nobody can act on them now
    .filter((i) => includeStale || !staleItem(i, store, now, held))
    // A presentation refresh cannot reopen an operator-cleared ask. A new ask has its own time.
    .filter(
      (i) =>
        !closures
          .get(i.key)
          ?.some((c) => c.kind === "cleared" && c.askAt === questionAskAt(i, currentBrief(i))),
    )
    // FLIGHT withdrew its own question to the operator, or the hub closed it: it has left
    .filter((i) => !(i.kind === "tag" && ownReply(i, flightId) && closedAsk(i)))
    .sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.at - b.at)
    .map((i): AttentionItem => {
      const item = route(i);
      // Another agent's tag or direct-line question stays FLIGHT's, even untriaged, until FLIGHT
      // briefs it for the operator (ownReply keeps FLIGHT's own question tag the operator's).
      // While FLIGHT is not triaging it is still FLIGHT's, counted by the not-triaging item.
      const chatter = (i.kind === "tag" || i.kind === "message") && !ownReply(i, flightId);
      const briefed = item.brief !== undefined && item.brief.for !== "flight";
      if (!chatter || briefed || item.owner !== OWNER_OPERATOR) return item;
      return triaging
        ? { ...item, owner: OWNER_FLIGHT }
        : { ...item, owner: OWNER_FLIGHT, flightTriage: "down" };
    });
  const partition = partitionAttention(
    store,
    result.map((item) => {
      const d = decisionDefault(store, item, config, now);
      return d === null ? item : { ...item, defaultDueAt: d.dueAt };
    }),
    acks,
  );
  // last, after a released hold has handed an item back to the operator
  // A seat's question reaches the operator only as FLIGHT's own question about a product choice, so
  // the page never shows the seat as the asker (#1510). `agentId` stays the seat: the question's
  // answer and its Not now and Drop checks still read it.
  const crewIds = new Set(crewSeatIds(config));
  const asFlights = (item: AttentionItem): AttentionItem =>
    flightId !== null &&
    item.owner === OWNER_OPERATOR &&
    item.brief?.for === "operator" &&
    item.agentId !== null &&
    item.agentId !== flightId &&
    crewIds.has(item.agentId) &&
    !needsYouAlert(item)
      ? { ...item, asker: flightId }
      : item;
  const checked = partition.items.map(entryCheck).map(asFlights);
  const shown =
    triage === null
      ? checked
      : withNotTriaging(
          checked,
          triage,
          acks,
          now,
          config.operator.timezone,
          config.operator.locale ?? DEFAULT_LOCALE,
        );
  // an applied answer settles its item (#2285); the sweeps (`includeHeld`) still read it, so the
  // Answered sweep can record it
  return includeHeld ? [...shown, ...partition.held] : shown.filter((i) => !answeredItem(i));
}

/** How old an item may grow before it is settled on load (#2285). */
export const STALE_ITEM_MS = 14 * 24 * 3_600_000;

/** Live states and hub alerts: they clear when their cause does, however old they are. */
const LIVE_KINDS: readonly AttentionItem["kind"][] = ["stalled", "error", "lock", "ratelimit"];

/**
 * Whether an item is past acting on (#2285): raised 14 days ago or more, or about a ticket the
 * board has seen closed, whenever it closed. A hub alert or a live state is never stale.
 */
function staleItem(
  item: OwnedItem,
  store: Store,
  now: number,
  held: Record<string, AttentionHold>,
): boolean {
  if (LIVE_KINDS.includes(item.kind) || needsYouAlert(item) || hubAlert(item, store)) return false;
  // a hold is a decision to wait: never stale while it stands, its age counted from its release
  const hold = held[item.key];
  if (hold !== undefined && hold.at >= item.at && hold.releasedAt === undefined) return false;
  const since = Math.max(item.at, hold?.releasedAt ?? 0);
  if (since > 0 && now - since >= STALE_ITEM_MS) return true;
  const ref = item.ticket === null ? null : parseTicket(item.ticket);
  const card = ref === null ? null : store.boardItem(ref.repoId, ref.number);
  return card?.closed === true;
}

/**
 * Adds the one "FLIGHT is not triaging" item (#758) when FLIGHT is not triaging, or is live but
 * has let one or more items pass their triage window. It counts what waits on FLIGHT meanwhile:
 * items marked down or missed, and while FLIGHT is reported down, those still in their window.
 * Those stay FLIGHT's, listed under it, so Needs you shows one item instead of N raw ones.
 */
function withNotTriaging(
  items: AttentionItem[],
  triage: FlightTriage,
  acks: Map<string, number>,
  now: number,
  timeZone: string,
  locale: string,
): AttentionItem[] {
  const members = items
    .filter(
      (i) =>
        i.owner === OWNER_FLIGHT &&
        (i.flightTriage === "down" ||
          i.flightTriage === "missed" ||
          (!triage.triaging && i.flightTriage === "waiting")),
    )
    .sort((a, b) => a.at - b.at);
  // a tripped breaker is the flag's business: the item adds nothing unless something waits
  if (triage.breaker === true && members.length === 0) return items;
  const cause: FlightNotTriagingCause | null =
    triage.cause ?? (triage.triaging && members.length > 0 ? "late" : null);
  if (cause === null) return items;
  const dated = members.filter((i) => i.at > 0);
  const since = dated.length === 0 ? null : Math.min(...dated.map((i) => i.at));
  const lateAt = Math.min(...members.map((i) => i.triageDueAt ?? i.at));
  const at = since ?? (cause === "late" ? lateAt : (triage.since ?? 0));
  const ackAt = acks.get(FLIGHT_NOT_TRIAGING_KEY);
  const item: AttentionItem = {
    key: FLIGHT_NOT_TRIAGING_KEY,
    kind: "blocked",
    // it counts FLIGHT's own queue, which the operator cannot answer: FLIGHT's, whatever the cause
    // (#2285). FLIGHT's page shows when FLIGHT is down or stopped.
    owner: OWNER_FLIGHT,
    agentId: triage.flightId,
    repoId: triage.repoId,
    text: flightNotTriagingText(
      cause,
      members.length,
      since === null ? null : sinceText(since, now, timeZone, locale),
      triage.detail,
    ),
    tool: null,
    at,
    url: null,
    escalationId: null,
    ticket: null,
    notTriaging: { cause, keys: members.map((i) => i.key), since },
    // read as it was: a member raised after the ack makes it unread again
    acked: ackAt !== undefined && ackAt >= Math.max(at, ...members.map((i) => i.at)),
  };
  return [item, ...items];
}

/** Identity of the ask and brief, independent of refresh time and read state. */
export function attentionVersion(item: AttentionItem): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        key: item.key,
        kind: item.kind,
        text: item.text,
        at: item.at,
        brief: item.brief,
      }),
    )
    .digest("hex");
}

/**
 * Whether an ended run's park is past acting on: its PR is merged or closed, or its ticket is
 * closed, gone from its repo's board, or in a repo no longer configured. A repo whose board was
 * never read keeps the note.
 */
function endedParkGone(
  config: CcConfig,
  store: Store,
  run: Run,
  boardOf: (repoId: string) => BoardItem[],
): boolean {
  const loop = run.loop;
  if (loop?.phase !== "parked" || loop.hold?.kind !== "ended") return false;
  return runSubjectGone(config, store, run, boardOf);
}

/** Whether a run's PR is merged or closed, or its ticket is closed, off its board or unconfigured. */
export function runSubjectGone(
  config: CcConfig,
  store: Store,
  run: Run,
  boardOf: (repoId: string) => BoardItem[],
): boolean {
  const loop = run.loop;
  const pr =
    loop?.prNumber !== undefined && loop.prNumber !== null
      ? store.pullRequest(run.repoId, loop.prNumber)
      : run.branch === null
        ? null
        : store.pullRequestOfBranch(run.repoId, run.branch, run.startedAt);
  if (pr !== null && pr.state !== "open") return true;
  const t = run.ticket === null ? null : parseTicket(run.ticket);
  if (!t) return false;
  if (!config.repos.some((r) => r.id === t.repoId)) return true;
  const board = boardOf(t.repoId);
  if (board.length === 0) return false;
  const item = board.find((b) => b.issueNumber === t.number);
  return item === undefined || item.closed;
}

/** How long an ended run's question, note, hold or park lingers when its ticket never closes. */
export const LEFTOVER_MAX_AGE_MS = 7 * 24 * 3_600_000;

/**
 * Whether an ended run's work is over, so what it left behind (a question, a note, a hold, a park)
 * is a leftover: its ticket is closed or gone, or it ended more than 7 days ago.
 */
export function endedWorkOver(
  config: CcConfig,
  store: Store,
  run: Run,
  boardOf: (repoId: string) => BoardItem[],
  now: number,
): boolean {
  if (run.endedAt === null) return false;
  return now - run.endedAt >= LEFTOVER_MAX_AGE_MS || runSubjectGone(config, store, run, boardOf);
}

/**
 * Whether a note is a standard repo's PR ready but for its hard-rule files: a person merges it, and
 * the controller has standing authority to (#2433). Superuser repos ("flight") route it below.
 */
function controllerReady(
  store: Store,
  n: Pick<AttentionNote, "key" | "repoId" | "runId">,
): boolean {
  if (n.repoId === null || n.runId === null || !isReadyHardRuleNoteKey(n.key)) return false;
  const by = store.getSetting(hardRulesBySettingKey(n.repoId));
  if (!HARD_RULES_BY.some((b) => b === by)) return false;
  return (store.run(n.runId)?.loop?.touches?.paths.length ?? 0) > 0;
}

/**
 * Who an engine note waits on: housekeeping is the controller's. A chatter note and a hard-rule
 * flag are FLIGHT's (#1510): hub-internal, they reach the operator only through FLIGHT's brief. The
 * rest stay the operator's raw, and go through FLIGHT's triage like any raw item. With no FLIGHT
 * seat nobody else can act on a note, so it is the operator's.
 */
function noteOwner(
  store: Store,
  n: Pick<AttentionNote, "key" | "repoId" | "runId" | "at">,
  flightSeated: boolean,
  flightRuns: boolean,
  now: number,
): AttentionOwner {
  // a standard repo's hard-rule-ready PR is the controller's to merge, and the operator's only
  // once it has outwaited the controller (#2433)
  if (controllerReady(store, n))
    return now - n.at < CONTROLLER_WAIT_MS ? OWNER_CONTROLLER : OWNER_OPERATOR;
  // a held Update FLIGHT can run is FLIGHT's; route() gives it the window (#1834)
  if (n.key === HUB_UPDATE_HELD_KEY) return flightRuns ? OWNER_FLIGHT : OWNER_OPERATOR;
  if (
    n.repoId !== null &&
    store.getSetting(hardRulesBySettingKey(n.repoId)) === "flight" &&
    (isHardRulesFlagKey(n.key) || n.key.startsWith("ready:"))
  ) {
    const loop = n.runId === null ? null : store.run(n.runId)?.loop;
    return loop?.touches ? OWNER_FLIGHT : OWNER_OPERATOR;
  }
  // there is no controller in the loop: FLIGHT clears these, or the operator with no FLIGHT
  if (
    isCleanupNoteKey(n.key) ||
    isFlakeNoteKey(n.key) ||
    isNoReportNoteKey(n.key) ||
    isAuditRepeatNoteKey(n.key)
  )
    return flightSeated ? OWNER_FLIGHT : OWNER_OPERATOR;
  if (
    isHardRulesFlagKey(n.key) &&
    n.repoId !== null &&
    store.getSetting(hardRulesBySettingKey(n.repoId)) === OWNER_CONTROLLER
  ) {
    return OWNER_CONTROLLER;
  }
  if (flightSeated && (isChatterNoteKey(n.key) || isHardRulesFlagKey(n.key))) return OWNER_FLIGHT;
  return OWNER_OPERATOR;
}

/** The crew's own Needs-you items: questions and a blocked test lock. */
function crewItems(
  config: CcConfig,
  store: Store,
  lock: TestLockState,
  rows: CrewRow[],
  now: number,
): OwnedItem[] {
  const sessions = config.crew?.sessions ?? [];
  const flightSeated = flightSeat(config) !== null;
  const flightRuns = flightRunsUpdate(config);
  const repoOfSeat = (seatId: string) =>
    sessions.find((s) => s.seats.some((x) => x.id === seatId))?.repoId ?? null;
  const item = (
    i: Pick<AttentionItem, "key" | "kind" | "agentId" | "repoId" | "text" | "at"> & {
      owner?: AttentionOwner;
      path?: string | null;
      sessionId?: string | null;
    },
  ): OwnedItem => ({
    ...i,
    owner: i.owner ?? OWNER_OPERATOR,
    tool: null,
    url: null,
    escalationId: null,
    ticket: null,
  });
  const out: OwnedItem[] = [];
  const boards = new Map<string, BoardItem[]>();
  const boardOf = (repoId: string): BoardItem[] => {
    let b = boards.get(repoId);
    if (!b) {
      b = store.board(repoId);
      boards.set(repoId, b);
    }
    return b;
  };

  for (const q of store.openQuestions()) {
    const asker = store.run(q.runId);
    if (asker !== null && endedWorkOver(config, store, asker, boardOf, now)) continue;
    out.push({
      ...item({
        key: `ask:${q.id}`,
        kind: "question",
        agentId: q.agentId,
        repoId: repoOfSeat(q.agentId),
        text: questionText(seatCallSign(q.agentId), q.text),
        at: q.at,
      }),
      // the asking run's ticket: what the question is about (#1543)
      ticket: store.run(q.runId)?.ticket ?? null,
    });
  }

  // The engine's notes: blocked, ready for review, check before merging, rate-limited. Each
  // goes when the engine clears it.
  // these notes are about ended runs by nature: they stay until someone clears them (a flake
  // note is information, skipped below)
  const outlivesRun = (n: Pick<AttentionNote, "key" | "repoId" | "runId" | "at">): boolean =>
    isCleanupNoteKey(n.key) ||
    isNoReportNoteKey(n.key) ||
    noteOwner(store, n, flightSeated, flightRuns, now) === OWNER_CONTROLLER;
  for (const n of store.notes()) {
    if (n.dismissedAt !== null) continue;
    if (isHardRulesFlagKey(n.key) || isFlakeNoteKey(n.key)) continue;
    const run = n.runId === null ? null : store.run(n.runId);
    // the unfiled-minor-findings flag is raised after the merge and waits for a fix: it outlives its run
    if (
      !n.key.endsWith(FILE_MINOR_SUFFIX) &&
      !outlivesRun(n) &&
      run !== null &&
      endedWorkOver(config, store, run, boardOf, now)
    )
      continue;
    if (
      n.kind === "blocked" &&
      !outlivesRun(n) &&
      run !== null &&
      endedParkGone(config, store, run, boardOf)
    )
      continue;
    const pr =
      run?.loop?.prNumber === undefined || run.loop.prNumber === null
        ? undefined
        : (store.pullRequest(run.repoId, run.loop.prNumber) ?? undefined);
    const owner = noteOwner(store, n, flightSeated, flightRuns, now);
    const noteItem: OwnedItem = {
      owner,
      key: `${NOTE_KEY}${n.key}`,
      kind: n.kind,
      agentId: n.seatId,
      repoId: n.repoId,
      text:
        owner === OWNER_OPERATOR && controllerReady(store, n)
          ? controllerWaitedText(n.text, n.at, config.operator.timezone)
          : n.text,
      tool: null,
      at: n.at,
      url: pr?.url ?? null,
      escalationId: null,
      ticket: run?.ticket ?? null,
    };
    const ticket = run?.ticket ? parseTicket(run.ticket) : null;
    const resolved =
      run !== null &&
      (run.endedAt !== null ||
        (n.kind === "blocked" &&
          run.loop?.hold?.kind == null &&
          (run.loop?.unparkedAt ?? 0) > n.at) ||
        (n.kind === "blocked" && confirmedResumeAfter(store, run, n.at)) ||
        run.loop?.phase === "done" ||
        (pr !== undefined && pr.state !== "open") ||
        (ticket !== null &&
          boardOf(ticket.repoId).some(
            (b) => b.issueNumber === ticket.number && (b.closed || b.state === "done"),
          )));
    const approvalPending = run !== null && pendingRunApproval(store, run, pr);
    const subjectClosed =
      pr !== undefined &&
      pr.state !== "open" &&
      (pr.mergedAt ?? (pr.state === "closed" ? pr.updatedAt : 0)) >= n.at &&
      run?.loop?.hold?.kind !== "budget" &&
      run?.loop?.hold?.kind !== "account" &&
      (run === null || store.seatSession(run.agentId)?.state !== "stopped");
    if (
      (n.kind === "blocked" || n.kind === "review") &&
      !outlivesRun(n) &&
      resolved &&
      !approvalPending &&
      (subjectClosed || !protectedDecisionItem(store, { ...noteItem, acked: false }, config, now))
    )
      continue;
    out.push(noteItem);
  }

  const holder = lock.holder;
  const holderRow = holder === null ? undefined : rows.find((r) => r.id === holder.seatId);
  if (holder !== null && holderRow?.hudState === "stalled" && lock.waiting.length > 0) {
    const waiting = [...new Set(lock.waiting.map((w) => seatCallSign(w.seatId)))];
    out.push(
      item({
        key: `lock:${holder.runId}:${holder.since}`,
        kind: "lock",
        agentId: holder.seatId,
        repoId: holderRow.repoId,
        text: lockBlockedText(waiting, seatCallSign(holder.seatId)),
        at: holderRow.lastOutputAt ?? holder.since,
      }),
    );
  }
  return out;
}

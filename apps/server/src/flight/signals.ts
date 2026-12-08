/** Durable, evidence-backed wake causes. Only successful delivery marks a cause as told. */
import {
  BLOCKING_SEVERITIES,
  CI_FAILED_EVENT_PREFIX,
  CI_PASSED_EVENT_PREFIX,
  COMMS_CAPCOM,
  COMMS_CONTROLLER,
  FLIGHT_CONTROLLER_WAIT_MS,
  FLIGHT_COST_DAYS,
  FLIGHT_GITHUB_LOW_FRACTION,
  FLIGHT_HOUR_MS,
  FLIGHT_IDLE_MS,
  FLIGHT_ITEM_RELAPSE_MS,
  FLIGHT_ITEM_STALE_MS,
  FLIGHT_LOOPS_SETTING,
  FLIGHT_MAIN_SETTING,
  FLIGHT_MERGE_STALL_MS,
  FLIGHT_MESSAGE_UNDELIVERED_MS,
  FLIGHT_METRICS_DAY_MS,
  FLIGHT_OLD_PARK_MS,
  FLIGHT_READY_STALL_MS,
  FLIGHT_RED_PR_IDLE_MS,
  FLIGHT_RETIRED_SIGNAL_KINDS,
  FLIGHT_REVIEW_STALL_MS,
  FLIGHT_REWORK_UNSENT_MS,
  FLIGHT_SEAT_WAITING_MS,
  FLIGHT_SIGNAL_KEEP_MS,
  FLIGHT_SIGNALS_SETTING,
  type FlightSignal,
  type FlightState,
  type FlightTriage,
  FOR_THE_CONTROLLER,
  fixKey,
  flakeNoteKey,
  GITHUB_RATE_SETTING,
  type GithubRateState,
  hudColumnOf,
  inLane,
  isFlakeNoteKey,
  noReportExitReason,
  type PullRequestView,
  parkedEventText,
  type ReviewRow,
  type Run,
  seatDef,
  WAITING_OPERATOR_LABEL,
  WAKE_STUCK_KEY_SUFFIX,
} from "@mc/core";
import type { CcConfig, CrewSeatConfig, CrewSessionConfig } from "../config.ts";
import { overrunText, tickLogOf } from "../engine/ticks.ts";
import { storedSeatWaiting } from "../hud/seat-waiting.ts";
import { parseJson } from "../json.ts";
import type { Store } from "../store.ts";
import { crewRepoIds, crewSeats, flightSeat } from "./seat.ts";

/** A check run's conclusion when it was cancelled, not failed. */
const CANCELLED = "CANCELLED";

interface RecordState {
  initialized: boolean;
  signals: Record<string, FlightSignal & { toldAt: number | null; lastSeen?: number }>;
  triage: Record<string, FlightTriage & { told: boolean; at: number }>;
  checks: Record<
    string,
    {
      sha: string;
      failedAt: number | null;
      failedAttempt: number | null;
      runId: string | null;
      name: string;
      job?: string;
      observedFailure?: boolean;
      at: number;
    }
  >;
  flakes: Record<string, { key: string; at: number; evidence: string }>;
  /** The facts last seen about each open question (`key@askAt`), to tell a change from none. */
  questions: Record<string, { facts: string }>;
}
export interface MainCi {
  sha: string;
  ci: PullRequestView["ci"];
  at: number;
  committedAt?: number;
  checks?: { name: string; url: string | null }[];
  episode?: string | null;
}
/** What a seat's `call_flight` kept, until a wake tells FLIGHT. */
export interface SeatCall {
  seat: string;
  reason: string;
  ref: string | null;
  at: number;
}
interface LoopHeartbeat {
  at: number;
  interval: number;
  completed: boolean;
}

/** Settings can be missing or left malformed by an interrupted/older write. */
function stored<T>(store: Store, key: string, fallback: T): T {
  try {
    return parseJson(store.getSetting(key), null) ?? fallback;
  } catch {
    return fallback;
  }
}
function read(store: Store, repo: string, now: number): RecordState {
  const state = {
    initialized: false,
    signals: {},
    triage: {},
    checks: {},
    flakes: {},
    questions: {},
    ...stored<Partial<RecordState>>(store, `${FLIGHT_SIGNALS_SETTING}:${repo}`, {}),
  } as RecordState;
  const cutoff = now - FLIGHT_SIGNAL_KEEP_MS;
  for (const [key, entry] of Object.entries(state.signals)) {
    if (FLIGHT_RETIRED_SIGNAL_KINDS.includes(entry.kind)) {
      delete state.signals[key];
      continue;
    }
    const main =
      entry.kind === "main_red"
        ? stored<MainCi | null>(store, `${FLIGHT_MAIN_SETTING}:${repo}`, null)
        : null;
    if (main?.ci === "failing" && (main.episode ?? main.sha) === entry.key) continue;
    // a seat's call is kept as long as the wait telemetry looks back
    const keepFrom =
      entry.kind === "seat_call" ? now - FLIGHT_COST_DAYS * 24 * FLIGHT_HOUR_MS : cutoff;
    if ((entry.lastSeen ?? entry.toldAt ?? entry.since) < keepFrom) delete state.signals[key];
  }
  for (const entries of [state.triage, state.checks, state.flakes]) {
    for (const [key, entry] of Object.entries(entries)) if (entry.at < cutoff) delete entries[key];
  }
  return state;
}
function save(store: Store, repo: string, state: RecordState): void {
  const key = `${FLIGHT_SIGNALS_SETTING}:${repo}`;
  const value = JSON.stringify(state);
  if (store.getSetting(key) !== value) store.setSetting(key, value);
}
const signalId = (s: Pick<FlightSignal, "kind" | "key">): string => `${s.kind}:${s.key}`;
const triageId = (t: Pick<FlightTriage, "ref" | "cause">): string => `${t.ref}:${t.cause}`;

function raiseSignal(state: RecordState, signal: FlightSignal, now: number): void {
  const id = signalId(signal);
  const found = state.signals[id];
  // an item that went away and came back is a new reason, not the one already told
  const previous =
    signal.kind === "item_stale" &&
    found !== undefined &&
    now - (found.lastSeen ?? found.since) > FLIGHT_ITEM_RELAPSE_MS
      ? undefined
      : found;
  state.signals[id] = {
    ...signal,
    since: previous?.since ?? signal.since,
    toldAt: previous?.toldAt ?? null,
    lastSeen: now,
  };
}

function mainEvidence(store: Store, repo: string, main: MainCi): string {
  const prs = store.pullRequests(repo);
  const firstSha = main.episode ?? main.sha;
  const matched =
    prs.find((pr) => pr.mergeCommitSha === firstSha) ??
    prs.find((pr) => pr.mergeCommitSha === main.sha);
  const merged =
    matched ??
    prs
      .filter(
        (pr) =>
          pr.mergedAt !== null &&
          main.committedAt !== undefined &&
          pr.mergedAt <= main.committedAt + 5_000,
      )
      .sort((a, b) => (b.mergedAt ?? 0) - (a.mergedAt ?? 0))[0];
  return `${repo} default branch: first red SHA ${firstSha}; latest SHA ${main.sha}: ${main.ci}; ${(main.checks ?? []).map((c) => `${c.name}${c.url ? ` ${c.url}` : ""}`).join("; ")}${merged ? `; ${matched ? "episode merge" : "last PR merged by commit time (5s tolerance)"}: #${merged.number} ${merged.url}` : ""}`;
}

/**
 * Store a repo's main CI reading, retaining an episode's first red SHA until a passing reading
 * resets it. Every repo's main is recorded (the AUDIT pack reads it); only FLIGHT's repo raises a
 * signal, through `observeFlightMain`. Null when the reading is older than the stored one.
 */
export function recordMain(
  store: Store,
  repo: string,
  main: MainCi,
): { previous: MainCi | null; episode: string | null } | null {
  const key = `${FLIGHT_MAIN_SETTING}:${repo}`;
  const previous = stored<MainCi | null>(store, key, null);
  if (previous && previous.at > main.at) return null;
  const episode =
    main.ci === "passing"
      ? null
      : (previous?.episode ??
        (previous?.ci === "failing" ? previous.sha : null) ??
        (main.ci === "failing" ? main.sha : null));
  store.setSetting(key, JSON.stringify({ ...main, episode }));
  return { previous, episode };
}

/** Record main's reading and raise FLIGHT's main_red signal for a red episode. */
export function observeFlightMain(store: Store, repo: string, main: MainCi): void {
  const recorded = recordMain(store, repo, main);
  if (recorded === null) return;
  const { previous, episode } = recorded;
  if (main.ci !== "failing" || !episode) return;
  const state = read(store, repo, main.at);
  // A green reading ended the earlier episode, even if the same SHA fails again.
  if (previous?.episode === null || previous?.ci === "passing")
    delete state.signals[`main_red:${episode}`];
  raiseSignal(
    state,
    {
      kind: "main_red",
      key: episode,
      since: main.at,
      evidence: mainEvidence(store, repo, { ...main, episode }),
      checks: (main.checks ?? []).map((c) => c.name),
    },
    main.at,
  );
  save(store, repo, state);
}

/** Record fail/pass transitions at collection time, even while FLIGHT is in a long turn. */
export function observeFlightChecks(
  store: Store,
  repo: string,
  prs: PullRequestView[],
  now: number,
): void {
  const state = read(store, repo, now);
  for (const pr of prs) {
    if (!pr.headSha || pr.state !== "open") continue;
    for (const check of pr.checks ?? []) {
      if (check.kind !== "check") continue;
      const key = `${repo}:${check.workflow ?? check.name}/${check.name}`;
      const id = `${pr.number}:${check.url?.match(/\/actions\/runs\/(\d+)(?:\/|$)/)?.[1] ?? "check"}:${check.name}`;
      const previous = state.checks[id];
      if (previous && previous.at > now) continue;
      // a cancelled run did not fail: a later attempt passing is no flake
      const failing = check.state === "failing" && check.conclusion !== CANCELLED;
      const failedAt = previous?.sha === pr.headSha ? previous.failedAt : null;
      const failedAttempt = previous?.sha === pr.headSha ? previous.failedAttempt : null;
      if (
        check.state === "passing" &&
        failedAt != null &&
        failedAttempt != null &&
        check.attempt != null &&
        check.attempt > failedAttempt
      ) {
        delete state.flakes[`${key}:${pr.headSha}:note`];
        state.flakes[`${key}:${pr.headSha}:${check.attempt ?? failedAt}`] = {
          key,
          at: now,
          evidence: `PR #${pr.number}, ${pr.headSha}, ${check.name}: failed then passed on the same head${check.attempt === null ? "" : ` (attempt ${check.attempt})`}${check.url ? `; ${check.url}` : ""}`,
        };
      }
      state.checks[id] = {
        sha: pr.headSha,
        name: check.workflow ?? check.name,
        job: check.name,
        observedFailure:
          failing ||
          (previous?.sha === pr.headSha &&
            (previous.observedFailure === true || previous.failedAt !== null)),
        runId: check.url?.match(/\/actions\/runs\/(\d+)(?:\/|$)/)?.[1] ?? null,
        failedAttempt: check.state === "passing" ? null : failing ? check.attempt : failedAttempt,
        failedAt: check.state === "passing" ? null : (failedAt ?? (failing ? now : null)),
        at: now,
      };
    }
  }
  save(store, repo, state);
}

// Keep fast-loop completions fresh in memory while limiting durable writes per source.
const heartbeatCache = new WeakMap<
  Store,
  { raw: string | null; loops: Record<string, LoopHeartbeat>; written: Record<string, number> }
>();
function heartbeats(store: Store) {
  const raw = store.getSetting(FLIGHT_LOOPS_SETTING);
  let cache = heartbeatCache.get(store);
  if (!cache || cache.raw !== raw) {
    const loops = stored<Record<string, LoopHeartbeat>>(store, FLIGHT_LOOPS_SETTING, {});
    cache = {
      raw,
      loops,
      written: Object.fromEntries(Object.entries(loops).map(([source, loop]) => [source, loop.at])),
    };
    heartbeatCache.set(store, cache);
  }
  return cache;
}

/** What the engine's running tick is on, or the last tick that overran; for a silent engine's evidence. */
function tickCause(store: Store): string {
  const ticks = tickLogOf(store);
  const running = ticks.running();
  if (running !== null) return `; ${overrunText(running.startedAt, running.steps)}`;
  const last = ticks.lastOverrun();
  return last === null
    ? ""
    : `; its tick at ${new Date(last.startedAt).toISOString()} ran ${last.durationMs} ms, on ${last.overranOn?.join(", ") || "no step"}`;
}

/** A scheduled hub loop's first due time or last completion, and its interval. */
export function flightLoopHeartbeat(
  store: Store,
  source: string,
  at: number,
  interval: number,
  completed = true,
): void {
  const cache = heartbeats(store);
  cache.loops[source] = { at, interval, completed };
  const writtenAt = cache.written[source];
  if (writtenAt !== undefined && at - writtenAt < 60_000) return;
  const persisted = stored<Record<string, LoopHeartbeat>>(store, FLIGHT_LOOPS_SETTING, {});
  persisted[source] = cache.loops[source];
  const raw = JSON.stringify(persisted);
  store.setSetting(FLIGHT_LOOPS_SETTING, raw);
  cache.raw = raw;
  cache.written[source] = at;
}

/**
 * The messages, sent at or before `before`, that each seat idle on its open run has not taken: the
 * `message_undelivered` signal's facts, and the watch's next deadlines. `seats` is every crew
 * session's (`crewSeats`): FLIGHT runs them all from its own session (#2418).
 */
export function idleSeatsOwed(
  store: Store,
  seats: readonly CrewSeatConfig[],
  before: number,
): { seat: string; run: Run; owed: { id: string; at: number; from: string }[] }[] {
  const out: { seat: string; run: Run; owed: { id: string; at: number; from: string }[] }[] = [];
  for (const seat of seats) {
    const row = store.seatSession(seat.id);
    if (row?.state !== "idle" || row.runId === null) continue;
    const run = store.run(row.runId);
    if (run === null || run.endedAt !== null) continue;
    const owed = store.undeliveredCommsTo(seat.id, run.id, run.startedAt, before);
    if (owed.length > 0) out.push({ seat: seat.id, run, owed });
  }
  return out;
}

/**
 * Each live run in review whose current blocking review, reported at `at`, has had no fix line sent
 * to its seat and no reply from it: the `rework_unsent` signal's facts, and the watch's next
 * deadlines. `repos` is every crew session's (`crewRepoIds`), as FLIGHT runs them all (#2418).
 */
export function reworkOwed(
  store: Store,
  repos: readonly string[],
  since: number,
  now: number,
): { run: Run; review: ReviewRow; at: number }[] {
  const out: { run: Run; review: ReviewRow; at: number }[] = [];
  for (const run of store.runsOverlapping(since, now + 1)) {
    const loop = run.loop;
    const sha = store.runPush(run.id)?.sha;
    if (!repos.includes(run.repoId) || run.endedAt !== null || loop?.phase !== "review" || !sha)
      continue;
    if (loop.reviewWaivedSha === sha) continue;
    const review = store
      .reviewsOfRun(run.id)
      .filter((r) => r.sha === sha && r.epoch === loop.epoch && r.state !== "superseded")
      .at(-1);
    if (
      review?.state !== "reported" ||
      review.blocking === 0 ||
      review.endedAt === null ||
      loop.reviewReplyTo === review.id ||
      fixKey(run.id, loop.epoch, review.id) in store.claimedKeys(run.id)
    )
      continue;
    out.push({ run, review, at: review.endedAt });
  }
  return out;
}

/**
 * Each live run in review whose PR has stopped moving, with the time it has stood still from and
 * how long that may last before FLIGHT is told: the `pr_stalled` signal's facts, and the watch's
 * next deadlines (#2503). Two stalls, the first the earlier:
 *  - `ready`: the PR is a draft, CI passed on its head, and no review of the head is running or
 *    waiting on the author, yet the engine has not marked it ready;
 *  - `review`: the run has sat in review with no review of its head running or reported, and no
 *    loop event.
 * A run held for FLIGHT's clearance or a merge hold is waiting on someone, not stalled.
 */
export function stalledPrs(
  store: Store,
  repos: readonly string[],
  since: number,
  now: number,
): { run: Run; pr: PullRequestView; step: "ready" | "review"; at: number; limit: number }[] {
  const out: ReturnType<typeof stalledPrs> = [];
  for (const run of store.runsOverlapping(since, now + 1)) {
    const loop = run.loop;
    const pushed = store.runPush(run.id);
    if (!repos.includes(run.repoId) || run.endedAt !== null || loop?.phase !== "review") continue;
    if (!pushed || loop.prNumber === null || loop.awaitingFlight || loop.mergeHold) continue;
    const pr = store.pullRequest(run.repoId, loop.prNumber);
    if (pr?.state !== "open" || pr.headSha !== pushed.sha) continue;
    const reviews = store
      .reviewsOfRun(run.id)
      .filter((r) => r.sha === pushed.sha && r.epoch === loop.epoch && r.state !== "superseded");
    const last = reviews.at(-1);
    const events = store.loopEventsOfRun(run.id);
    if (pr.isDraft && pr.ci === "passing") {
      const short = pushed.sha.slice(0, 7);
      // every form that names the head: "CI passed on <sha>", "... the re-run of <sha>; ..."
      const passed = events
        .filter((e) => {
          if (!e.text.startsWith(CI_PASSED_EVENT_PREFIX)) return false;
          return e.text
            .slice(CI_PASSED_EVENT_PREFIX.length)
            .replace(/^the re-run of /, "")
            .startsWith(short);
        })
        .at(-1)?.at;
      const green = passed ?? (loop.headSeenSha === pushed.sha ? loop.headSeenAt : undefined);
      // a review still to come or running, or one the author must answer, is not the engine's to finish
      const waiting =
        last !== undefined &&
        (last.state === "queued" ||
          last.state === "running" ||
          (last.state === "reported" && last.blocking > 0));
      if (green !== undefined && !waiting) {
        const clean = last?.state === "reported" ? (last.endedAt ?? 0) : 0;
        out.push({
          run,
          pr,
          step: "ready",
          at: Math.max(green, clean),
          limit: FLIGHT_READY_STALL_MS,
        });
        continue;
      }
    }
    if (reviews.some((r) => r.state === "running" || r.state === "reported")) continue;
    const entered = store
      .runAttempts(run.id)
      .filter((a) => a.kind === "loop" && a.runId === run.id)
      .reverse()
      .reduce<{ at: number | null; done: boolean }>(
        (acc, a) =>
          acc.done
            ? acc
            : a.data.phase === "review"
              ? { at: a.at, done: false }
              : { at: acc.at, done: true },
        { at: null, done: false },
      ).at;
    if (entered === null) continue;
    const moved = Math.max(entered, ...events.map((e) => e.at));
    out.push({ run, pr, step: "review", at: moved, limit: FLIGHT_REVIEW_STALL_MS });
  }
  return out;
}

export function flightSignals(i: {
  config: CcConfig;
  store: Store;
  session: CrewSessionConfig;
  seats: FlightState["seats"];
  aside?: FlightState["aside"];
  /** Items awaiting FLIGHT's triage, with when each arrived. */
  triageItems?: { key: string; kind: string; at: number; text: string }[];
  /** Open PRs whose run reported them ready to merge, with when it did. */
  readyPrs?: { ref: string; pr: number; at: number }[];
  /** Each open question with the facts about its ticket, PR and run, and whether they close it. */
  questions?: { id: string; facts: string; closing: boolean }[];
  now: number;
}): Pick<FlightState, "signals" | "triage"> {
  const { config, store, session, seats, now } = i;
  const repo = session.repoId;
  const state = read(store, repo, now);
  const cutoff = now - FLIGHT_SIGNAL_KEEP_MS;
  const active = new Set<string>();
  const raise = (
    kind: FlightSignal["kind"],
    key: string,
    since: number,
    evidence: string,
    checks?: string[],
  ) => {
    active.add(`${kind}:${key}`);
    raiseSignal(state, { kind, key, since, evidence, ...(checks ? { checks } : {}) }, now);
  };
  const triage = (ref: string, cause: FlightTriage["cause"], since: number, evidence: string) => {
    if (since < cutoff) return;
    const entry = { ref, cause, since, evidence };
    const id = triageId(entry);
    state.triage[id] = { ...entry, told: state.triage[id]?.told ?? false, at: now };
  };
  const board = store.board(repo);
  const onBoard = new Set(
    board
      .filter(
        (card) =>
          !card.closed && inLane(card.labels, config.crew?.lane, config.crew?.laneDefault ?? false),
      )
      .map((card) => `${repo}#${card.issueNumber}`),
  );
  for (const [key, entry] of Object.entries(state.triage))
    if (!onBoard.has(entry.ref)) delete state.triage[key];
  for (const card of board) {
    if (card.closed || !inLane(card.labels, config.crew?.lane, config.crew?.laneDefault ?? false))
      continue;
    const ref = `${repo}#${card.issueNumber}`;
    const column = hudColumnOf(card);
    // the operator set it aside with a question: it moves when they answer, not when FLIGHT looks
    if (card.labels.includes(WAITING_OPERATOR_LABEL)) continue;
    if (column === "Backlog" || column === "Refinement") {
      triage(ref, "new", now, `${ref} arrived in ${column}: ${card.title}`);
    }
  }
  const parks = new Map<string, { at: number; evidence: string }[]>();
  /** When each run last parked, for the park that has gone unsettled too long. */
  const parkedAt = new Map<string, number>();
  const parkPrefix = parkedEventText("");
  for (const event of store.loopEvents(cutoff, repo)) {
    const planned = event.key === `${event.runId}:plan`;
    const parked = event.text.startsWith(parkPrefix);
    if (!planned && !parked) continue;
    const run = store.run(event.runId);
    if (!run?.ticket || !onBoard.has(run.ticket)) continue;
    if (planned) triage(run.ticket, "plan", event.at, event.text);
    if (parked) {
      parkedAt.set(event.runId, Math.max(parkedAt.get(event.runId) ?? 0, event.at));
      // a budget park names the tokens it used, which differs every time; group on the ceiling
      const reason = event.text
        .slice(parkPrefix.length)
        .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
        .replace(/^used \d+ input \+ output tokens of/, "used <n> input + output tokens of");
      const key = `${run.ticket}:${reason}`;
      const entries = parks.get(key) ?? [];
      entries.push({
        at: event.at,
        evidence: `${run.id}: ${parkPrefix}${reason} at ${new Date(event.at).toISOString()}`,
      });
      parks.set(key, entries);
    }
  }
  // a wake that failed the same way twice running on one run: the hub keeps trying, FLIGHT is told once
  for (const event of store.loopEvents(cutoff, repo)) {
    if (!event.key.endsWith(WAKE_STUCK_KEY_SUFFIX)) continue;
    const run = store.run(event.runId);
    if (run?.endedAt != null) continue;
    raise("wake_stuck", event.runId, event.at, `${event.runId}: ${event.text}`);
  }
  // a PR red after its one re-run, whose seat has done nothing since: the hand-back did not land
  const redAt = new Map<string, number>();
  for (const event of store.loopEvents(cutoff, repo)) {
    // the re-run's own event is not the failure the seat is owed
    if (!event.text.startsWith(CI_FAILED_EVENT_PREFIX) || event.key.includes(":rerun:")) continue;
    redAt.set(event.runId, Math.max(redAt.get(event.runId) ?? 0, event.at));
  }
  for (const [runId, failedAt] of redAt) {
    const run = store.run(runId);
    const loop = run?.loop;
    const pushed = store.runPush(runId);
    if (!run || run.endedAt !== null || !loop || loop.phase !== "working" || loop.prNumber === null)
      continue;
    if (pushed === null || loop.ciFailedSha !== pushed.sha) continue;
    const pr = store.pullRequest(run.repoId, loop.prNumber);
    if (pr?.state !== "open" || pr.ci !== "failing" || pr.headSha !== pushed.sha) continue;
    const row = store.seatSession(run.agentId);
    const own = row?.runId === runId;
    // a turn going since the failure is the seat at work on it; one begun before it may be stale
    if (own && row.state === "running" && (row.lastTurnStartedAt ?? 0) >= failedAt) continue;
    const active = Math.max(
      failedAt,
      store.newestRunCommit(runId)?.at ?? 0,
      store.latestEvidence(runId)?.at ?? 0,
      own ? (row.lastTurnStartedAt ?? 0) : 0,
      own ? (row.lastTurnEndedAt ?? 0) : 0,
    );
    if (now - active < FLIGHT_RED_PR_IDLE_MS) continue;
    raise(
      "red_pr_idle",
      `${runId}:${pushed.sha}`,
      failedAt,
      `${run.agentId} run ${runId}: PR #${pr.number} (${run.ticket ?? "no ticket"}) red on ${pushed.sha.slice(0, 7)} since ${new Date(failedAt).toISOString()} after its re-run; nothing from the seat since ${new Date(active).toISOString()}${loop.relayedSha === pushed.sha ? "" : "; the failure was not sent to it"}`,
    );
  }
  // a run's PR that has stopped moving, with nobody else to notice: told once per run and head
  for (const { run, pr, step, at, limit } of stalledPrs(store, crewRepoIds(config), cutoff, now)) {
    if (run.repoId !== repo || now - at < limit) continue;
    const sha = run.loop ? (store.runPush(run.id)?.sha ?? "") : "";
    raise(
      "pr_stalled",
      `${run.id}:${sha}`,
      at,
      step === "ready"
        ? `${run.agentId} run ${run.id}: PR #${pr.number} (${run.ticket ?? "no ticket"}) is green on ${sha.slice(0, 7)} but the engine has not marked it ready since ${new Date(at).toISOString()}`
        : `${run.agentId} run ${run.id}: PR #${pr.number} (${run.ticket ?? "no ticket"}) has been in review on ${sha.slice(0, 7)} since ${new Date(at).toISOString()} with no review started and no loop event`,
    );
  }
  for (const [key, entries] of parks) {
    if (entries.length >= 2) {
      const pair = entries.slice(-2);
      raise("repeat_park", key, pair[1]?.at ?? now, pair.map((e) => e.evidence).join("; "));
    }
  }

  for (const note of store.notes()) {
    if (note.repoId !== repo || !isFlakeNoteKey(note.key) || note.at < cutoff) continue;
    if (!note.runId) continue;
    const sha = note.key.slice(flakeNoteKey(note.runId, "").length);
    const rerun = store.run(note.runId)?.loop?.rerun;
    const noteRuns =
      rerun?.sha === sha
        ? rerun.runs.map((r) => ({ name: r.name, id: String(r.id) }))
        : [
            ...(note.text.split("(a flake): ")[1] ?? "").matchAll(
              /(?:^|, )(.+?) run (\d+)(?=, |$)/g,
            ),
          ].map((m) => ({ name: m[1] as string, id: m[2] as string }));
    const names = noteRuns.flatMap((r) => {
      return Object.values(state.checks)
        .filter(
          (c) =>
            c.runId === r.id &&
            c.sha === sha &&
            c.job &&
            (c.observedFailure || c.failedAt !== null),
        )
        .map((c) => `${c.name}/${c.job}`);
    });
    for (const name of new Set(names)) {
      const key = `${repo}:${name}`;
      const prefix = `${key}:${sha}:`;
      if (!Object.keys(state.flakes).some((id) => id.startsWith(prefix))) {
        state.flakes[`${prefix}note`] = { key, at: note.at, evidence: note.text };
      }
    }
  }
  const flakes = new Map<string, (typeof state.flakes)[string][]>();
  for (const entry of Object.values(state.flakes)) {
    const entries = flakes.get(entry.key) ?? [];
    entries.push(entry);
    flakes.set(entry.key, entries);
  }
  for (const [key, entries] of flakes) {
    entries.sort((a, b) => a.at - b.at);
    if (entries.length >= 2)
      raise(
        "flaky_test",
        key,
        entries[1]?.at ?? now,
        entries
          .slice(0, 2)
          .map((e) => e.evidence)
          .join("; "),
      );
  }

  const main = stored<MainCi | null>(store, `${FLIGHT_MAIN_SETTING}:${repo}`, null);
  if (main?.ci === "failing") {
    raise(
      "main_red",
      main.episode ?? main.sha,
      main.at,
      mainEvidence(store, repo, main),
      (main.checks ?? []).map((c) => c.name),
    );
  }
  const rate = stored<GithubRateState | null>(store, GITHUB_RATE_SETTING, null);
  for (const reading of Object.values(rate?.queries ?? {})) {
    if (
      reading.resetAt <= now ||
      reading.limit <= 0 ||
      reading.remaining / reading.limit >= FLIGHT_GITHUB_LOW_FRACTION
    )
      continue;
    raise(
      "github_budget",
      String(reading.resetAt),
      reading.at,
      `GitHub: ${reading.remaining}/${reading.limit} points remain; reset ${new Date(reading.resetAt).toISOString()}`,
    );
  }

  for (const seat of seats) {
    const row = store.seatSession(seat.id);
    const since = row ? Math.max(row.updatedAt, row.lastTurnEndedAt ?? row.updatedAt) : undefined;
    // Queue entries have passed eligibleToStart, including the body and the repo's rules.
    const work = store
      .queue(seat.id)
      .find(
        (q) =>
          q.repoId === repo &&
          q.takenAt === null &&
          board.some(
            (b) => b.issueNumber === q.issue && !b.closed && !b.blockedBy.some((d) => !d.closed),
          ),
      );
    if (
      seat.free &&
      row?.state === "idle" &&
      !seat.atStop &&
      since !== undefined &&
      now - since >= FLIGHT_IDLE_MS &&
      work
    ) {
      raise(
        "idle_seat",
        `${seat.id}:${since}`,
        since,
        `${seat.id} idle since ${new Date(since).toISOString()}; eligibleToStart queued ${work.repoId}#${work.issue}`,
      );
    }
  }
  // a seat idle at its prompt with its run unreported: FLIGHT answers or unblocks it, told once.
  // A run whose question is open has already reached FLIGHT: its question wakes it instead.
  const asking = new Set(store.openQuestions().map((q) => q.runId));
  for (const seat of session.seats) {
    const waiting = storedSeatWaiting(store, seat.id);
    if (waiting === null || now - waiting.since < FLIGHT_SEAT_WAITING_MS) continue;
    if (asking.has(waiting.runId)) continue;
    const run = store.run(waiting.runId);
    raise(
      "seat_waiting",
      `${waiting.runId}:${waiting.since}`,
      waiting.since,
      `${seat.id} run ${waiting.runId} (${run?.ticket ?? "no ticket"}) has sat idle since ${new Date(waiting.since).toISOString()} without its report, ${waiting.text}`,
    );
  }
  // a message a seat idle on its run has not taken in 5 minutes: it may never reach it, told once
  for (const { seat, run, owed } of idleSeatsOwed(
    store,
    crewSeats(config),
    now - FLIGHT_MESSAGE_UNDELIVERED_MS,
  )) {
    const oldest = owed[0];
    if (oldest === undefined) continue;
    raise(
      "message_undelivered",
      `${run.id}:${oldest.id}`,
      oldest.at,
      `${seat} run ${run.id} (${run.ticket ?? "no ticket"}) is idle and has not taken ${owed.map((m) => `${m.id} from ${m.from} at ${new Date(m.at).toISOString()}`).join(", ")}`,
    );
  }
  for (const seat of session.seats) {
    const row = store.seatSession(seat.id);
    if (seatDef(seat).loop === "watch" && row?.state === "error" && row.reason) {
      const errorSince = row.errorSince ?? row.updatedAt;
      raise("hub_error", `watch:${seat.id}:${errorSince}`, errorSince, `${seat.id}: ${row.reason}`);
    }
  }
  for (const run of store.runsOverlapping(cutoff, now + 1)) {
    if (run.repoId !== repo || run.endedBy === "operator" || run.endedBy === "superseded") continue;
    const seat = session.seats.find((s) => s.id === run.agentId);
    if (!seat) continue;
    const loop = seatDef(seat).loop;
    const review = run.reviewId == null ? null : store.review(run.reviewId);
    if (review?.state === "superseded") continue;
    if (
      !run.noReport &&
      loop === "review" &&
      (!review || !["queued", "starting", "running"].includes(review.state))
    )
      continue;
    const stoppedWithoutReport = /stopped.*without reporting/i.test(run.loop?.hold?.reason ?? "");
    if (run.endedAt === null && !stoppedWithoutReport) continue;
    const missing =
      run.noReport != null ||
      stoppedWithoutReport ||
      (loop === "build"
        ? run.loop != null &&
          run.ticket != null &&
          (!store.latestEvidence(run.id) ||
            (run.loop.phase === "working" &&
              (store.latestEvidence(run.id)?.id ?? 0) <= run.loop.reportedEvidenceId))
        : loop === "plan"
          ? !store.planLanded(run)
          : loop === "review");
    if (missing)
      raise(
        "hub_error",
        `report:${run.id}`,
        run.endedAt ?? store.seatSession(run.agentId)?.updatedAt ?? now,
        `${run.agentId} ${loop} run ${run.id} (${run.ticket ?? "no ticket"}) ${run.endedAt === null ? "stopped" : "ended"} without its report${run.noReport ? `: ${noReportExitReason(run.noReport)}` : ""}`,
      );
    else if (
      loop === "build" &&
      run.endedAt !== null &&
      now - run.endedAt < FLIGHT_METRICS_DAY_MS &&
      run.ticket != null &&
      run.reviewId == null &&
      run.loop?.phase !== "done" &&
      run.loop?.prNumber == null &&
      run.prs.length === 0 &&
      !store.pullRequests(repo).some((p) => p.ticket === run.ticket && p.state !== "closed")
    )
      raise(
        "run_no_pr",
        run.id,
        run.endedAt,
        `${run.agentId} run ${run.id} (${run.ticket}) ended (${run.status}) at ${new Date(run.endedAt).toISOString()} with no PR`,
      );
  }

  // a failed review that counts blocking findings but holds none is never sent to the author
  for (const run of store.runsOverlapping(cutoff, now + 1)) {
    if (run.repoId !== repo || run.endedAt !== null) continue;
    const review = store
      .reviewsOfRun(run.id)
      .filter((r) => r.state === "reported")
      .at(-1);
    if (
      review &&
      review.blocking > 0 &&
      !store.findingsOf(review.id).some((f) => BLOCKING_SEVERITIES.includes(f.severity))
    )
      raise(
        "hub_error",
        `findings:${run.id}:${review.id}`,
        review.endedAt ?? now,
        `${run.agentId} run ${run.id} (${run.ticket ?? "no ticket"}): review ${review.id} on ${review.sha.slice(0, 7)} counts ${review.blocking} blocking, but no finding text is stored, so the author was not woken for rework`,
      );
  }

  // a run still in review whose blocking review's fix line never reached its seat: told once
  for (const { run, review, at } of reworkOwed(store, crewRepoIds(config), cutoff, now)) {
    if (now - at < FLIGHT_REWORK_UNSENT_MS) continue;
    raise(
      "rework_unsent",
      `${run.id}:${review.id}`,
      at,
      `${run.agentId} run ${run.id} (${run.ticket ?? "no ticket"}): review ${review.id} (round ${review.round}) on ${review.sha.slice(0, 7)} reported ${review.blocking} blocking at ${new Date(at).toISOString()}; its rework was not sent to the seat`,
    );
  }

  for (const parkedRun of [
    ...seats.flatMap((x) =>
      x.runId !== null && x.parked !== null ? [{ id: x.runId, at: x.id }] : [],
    ),
    ...(i.aside ?? []).flatMap((x) => (x.parked === null ? [] : [{ id: x.runId, at: x.seat }])),
  ]) {
    const at = parkedAt.get(parkedRun.id);
    if (at === undefined) continue;
    const run = store.run(parkedRun.id);
    if (now - at < FLIGHT_OLD_PARK_MS) continue;
    raise(
      "old_park",
      `${parkedRun.id}:${at}`,
      at,
      `${parkedRun.at} ${run?.ticket ?? "no ticket"} (run ${parkedRun.id}) parked at ${new Date(at).toISOString()}: ${run?.loop?.hold?.kind ?? "unknown"}, ${run?.loop?.hold?.reason ?? ""}`,
    );
  }
  for (const pr of i.readyPrs ?? []) {
    if (now - pr.at < FLIGHT_MERGE_STALL_MS) continue;
    raise(
      "merge_stalled",
      `${pr.ref}:${pr.pr}:${pr.at}`,
      pr.at,
      `PR #${pr.pr} (${pr.ref || "no ticket"}) reported green and reviewed at ${new Date(pr.at).toISOString()}, still not merged`,
    );
  }
  for (const item of i.triageItems ?? []) {
    // a PR ready to merge has its own check, merge_stalled
    if (now - item.at < FLIGHT_ITEM_STALE_MS || item.kind === "ready") continue;
    raise(
      "item_stale",
      // an item's key ends in the time it was last raised, which a PR's update moves
      item.key.replace(/:\d+$/, ""),
      item.at,
      `Needs-you item ${item.key} for FLIGHT since ${new Date(item.at).toISOString()}: ${item.text.slice(0, 200)}`,
    );
  }
  const flightId = flightSeatId(config);
  const answers = store
    .comms(now - FLIGHT_HOUR_MS * 6)
    .filter((m) => (m.from === COMMS_CAPCOM || m.from === COMMS_CONTROLLER) && m.to === flightId)
    .map((m) => m.at);
  for (const d of store.flightDecisions(now - FLIGHT_HOUR_MS * 6, 200)) {
    if (!d.about.includes(FOR_THE_CONTROLLER) && !d.decision.includes(FOR_THE_CONTROLLER)) continue;
    if (now - d.at < FLIGHT_CONTROLLER_WAIT_MS || answers.some((at) => at > d.at)) continue;
    raise(
      "controller_unanswered",
      // keyed by the request's own ref, when it has one
      `${d.ref ?? "controller"}:${d.id}`,
      d.at,
      `FLIGHT asked the controller at ${new Date(d.at).toISOString()} and has no answer: ${d.about.slice(0, 200)}`,
    );
  }
  if (i.questions !== undefined) {
    const seen = new Set<string>();
    for (const q of i.questions) {
      seen.add(q.id);
      const before = state.questions[q.id];
      state.questions[q.id] = { facts: q.facts };
      // the first sight records and raises nothing; unchanged facts raise nothing
      if (before === undefined || before.facts === q.facts) continue;
      // a change that closes the question is the sweep's, told once it has closed it
      if (!q.closing)
        raise(
          "question_changed",
          `${q.id}:${q.facts}`,
          now,
          `${q.id.slice(0, q.id.lastIndexOf("@"))}: ${before.facts} → ${q.facts}`,
        );
    }
    for (const id of Object.keys(state.questions)) {
      if (seen.has(id)) continue;
      delete state.questions[id];
      const at = id.lastIndexOf("@");
      const closure = store.questionClosure(id.slice(0, at), Number(id.slice(at + 1)));
      if (closure?.by === "hub")
        raise("question_changed", `${id}:closed`, now, `${closure.key}: ${closure.reason}`);
    }
  }
  const loops = heartbeats(store).loops;
  for (const [source, loop] of Object.entries(loops)) {
    if (
      now - loop.at >= 2 * loop.interval &&
      Object.entries(loops).some(
        ([other, heartbeat]) =>
          other !== source && heartbeat.completed && heartbeat.at > loop.at + 2 * loop.interval,
      )
    ) {
      raise(
        "hub_error",
        `loop:${source}:${loop.at}`,
        loop.at,
        `${source} ${loop.completed ? "last completed" : "first due"} ${new Date(loop.at).toISOString()}; silent for twice its ${loop.interval} ms interval${source === "engine" ? tickCause(store) : ""}`,
      );
    }
  }
  // a stall FLIGHT was not yet told of clears itself when the run moves
  for (const [id, signal] of Object.entries(state.signals))
    if (signal.kind === "pr_stalled" && signal.toldAt === null && !active.has(id))
      delete state.signals[id];
  if (!state.initialized) {
    for (const signal of Object.values(state.signals))
      if (
        signal.kind === "repeat_park" ||
        signal.kind === "flaky_test" ||
        signal.kind === "run_no_pr" ||
        signal.kind === "controller_unanswered" ||
        (signal.kind === "hub_error" && signal.key.startsWith("report:"))
      )
        signal.toldAt = now;
    for (const entry of Object.values(state.triage)) entry.told = true;
    state.initialized = true;
  }
  save(store, repo, state);
  return {
    signals: Object.values(state.signals)
      .filter(
        (s) =>
          (s.kind !== "repeat_park" || onBoard.has(s.key.split(":")[0] ?? "")) &&
          (s.toldAt === null || active.has(signalId(s))),
      )
      .map(({ toldAt, lastSeen: _lastSeen, ...s }) => ({ ...s, told: toldAt !== null })),
    triage: Object.values(state.triage)
      .filter((t) => !t.told)
      .map(({ told: _told, at: _at, ...t }) => t),
  };
}

export function markFlightSignalsShown(store: Store, state: FlightState, now: number): void {
  const saved = read(store, state.repo, now);
  for (const signal of state.signals) {
    const entry = saved.signals[signalId(signal)];
    if (entry) entry.toldAt = now;
  }
  for (const triage of state.triage) {
    const entry = saved.triage[triageId(triage)];
    if (entry) entry.told = true;
  }
  save(store, state.repo, saved);
}

/** Includes delivered and resolved causes retained for the daily retrospective. */
export function flightSignalHistory(
  store: Store,
  repo: string,
  now: number,
): (FlightSignal & { lastSeen: number })[] {
  return Object.values(read(store, repo, now).signals).map(({ toldAt, ...signal }) => ({
    ...signal,
    lastSeen: signal.lastSeen ?? signal.since,
    told: toldAt !== null,
  }));
}

const flightSeatId = (config: CcConfig): string | null =>
  config.crew?.sessions.flatMap((x) => x.seats).find((x) => seatDef(x).loop === "watch")?.id ??
  null;

/**
 * A seat's call to FLIGHT: kept as an untold `seat_call` signal, so the next wake lists it with the
 * seat's reason. The same seat, ref and reason within the hour is one call.
 */
export function recordSeatCall(store: Store, repo: string, call: SeatCall): boolean {
  const state = read(store, repo, call.at);
  const evidence = `${call.seat} calls FLIGHT${call.ref === null ? "" : ` about ${call.ref}`}: ${call.reason}`;
  // the same call still waiting to be told is one call; once told, a repeat is a new one
  if (
    Object.values(state.signals).some(
      (x) => x.kind === "seat_call" && x.toldAt === null && x.evidence === evidence,
    )
  )
    return false;
  raiseSignal(
    state,
    { kind: "seat_call", key: `${call.seat}:${call.at}`, since: call.at, evidence },
    call.at,
  );
  save(store, repo, state);
  return true;
}

let lastHubCallAt = 0;
/**
 * A millisecond no other hub call has used: a call's signal key is seat:at, so two hub calls in
 * one millisecond would overwrite each other. Shared by every caller that calls as `hub`.
 */
export function hubCallAt(now: number): number {
  lastHubCallAt = Math.max(now, lastHubCallAt + 1);
  return lastHubCallAt;
}

/**
 * Records a seat's call where FLIGHT reads its wake facts. Calls from another crew session must
 * not stay in that session's repository signal record, because FLIGHT watches its own session.
 */
export function recordSeatCallForFlight(
  config: CcConfig,
  store: Store,
  repo: string,
  call: SeatCall,
): boolean {
  return recordSeatCall(store, flightSeat(config)?.session.repoId ?? repo, call);
}

/**
 * The engine's wakeFlightIfIdle: a seat closed a ticket and its repo's Ready column is empty, so
 * FLIGHT is called once to promote the next ticket.
 */
export function idleSeatWake(
  config: CcConfig,
  store: Store,
  now: () => number,
  attention: () => void,
): (seatId: string, repoId: string, issue: number) => void {
  return (seatId, repoId, issue) => {
    recordSeatCallForFlight(config, store, repoId, {
      seat: seatId,
      reason: `No Ready ticket after closing #${issue}; promote the next ticket.`,
      ref: `${repoId}#${issue}`,
      at: now(),
    });
    attention();
  };
}

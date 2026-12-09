/**
 * Keeps FLIGHT running and wakes it. The hub starts the watch seat, restarts it after a hub
 * restart or a crash (at most FLIGHT_STARTS_MAX an hour), gives it a fresh session after
 * FLIGHT_MAX_WAKES wakes, and writes it a digest line, between turns, when what needs FLIGHT
 * changes. The operator's Stop holds. It starts only the watch seat, never another seat or a loop.
 */

import { createHash } from "node:crypto";
import {
  BACKGROUND_STALL_MS,
  FLIGHT_BATCH_MS,
  FLIGHT_CONTEXT_GROWTH_TOKENS,
  FLIGHT_CONTEXT_ROTATE_TOKENS,
  FLIGHT_DEBOUNCE_MS,
  FLIGHT_DOWN_NOTE_KEY,
  FLIGHT_DOWN_STALL_MS,
  FLIGHT_FIRST_CONTEXT_SETTING,
  FLIGHT_FULL_BUILTINS,
  FLIGHT_GHOST_MS,
  FLIGHT_GUARD_AGAIN_COOLDOWN_MS,
  FLIGHT_GUARD_COOLDOWN_MS,
  FLIGHT_GUARD_SETTING,
  FLIGHT_HANDOVER_ASK,
  FLIGHT_HANDOVER_TOPIC,
  FLIGHT_HOUR_MS,
  FLIGHT_IDLE_SEAT_WAKE_MS,
  FLIGHT_MAX_WAKES,
  FLIGHT_MESSAGE_UNDELIVERED_MS,
  FLIGHT_MIN_WAKE_GAP_MS,
  FLIGHT_NOTE_KEY,
  FLIGHT_OPERATOR_WAKE_GAP_MS,
  FLIGHT_QUESTION_REWAKE_MS,
  FLIGHT_REVIEW_STALL_MS,
  FLIGHT_REWORK_UNSENT_MS,
  FLIGHT_ROTATIONS_MAX,
  FLIGHT_RUN_TOOLS_SETTING,
  FLIGHT_STALL_RESTART_MS,
  FLIGHT_STALL_RESTARTS_MAX,
  FLIGHT_STALL_SETTING,
  FLIGHT_STARTS_MAX,
  FLIGHT_TICK_MS,
  FLIGHT_TOOLS,
  FLIGHT_WAKE_REMINDER,
  type FlightState,
  flightDownText,
  flightRotationLoopText,
  flightStallLoopText,
  flightStartFailedText,
  flightWakeId,
  freshStartLine,
  HUD_STATE_LABEL,
  type HudState,
  handoverKey,
  memoryTopicKey,
  type SeatSessionRow,
  type TestLockState,
  wakeKey,
  wakeLine,
} from "@mc/core";
import { runAccountId } from "../accounts/bindings.ts";
import { markAuditShown } from "../audit/wake.ts";
import { BoundedMap, BoundedSet } from "../bounded.ts";
import type { ChangeBus } from "../bus.ts";
import type { CcConfig } from "../config.ts";
import { accountAtStop } from "../engine/queue.ts";
import { parseJson, rethrowJson } from "../json.ts";
import type { Supervisor } from "../runtime/supervisor.ts";
import { ACTIVE_SEAT_STATES, type Store } from "../store.ts";
import { wakePieces } from "../telemetry/prompt-cost.ts";
import {
  FLIGHT_UPDATE_WAKE_MS,
  HUB_UPDATE_HELD_KEY,
  heldUpdateSince,
  startsHeldText,
} from "../update.ts";
import { operatorOnlyFacts, readFlightMode } from "./mode.ts";
import { markRetrospectiveShown, prepareRetrospective, retrospectiveDue } from "./retrospective.ts";
import { autoLiftRunaway } from "./runaway.ts";
import { crewRepoIds, crewSeats } from "./seat.ts";
import { idleSeatsOwed, markFlightSignalsShown, reworkOwed, stalledPrs } from "./signals.ts";
import {
  crewAreas,
  deliveredFacts,
  type FlightWakeSnapshot,
  flightLive,
  flightSeat,
  flightState,
  flightWake,
  flightWakes,
  idleSeatLine,
  lastRecordedWake,
  markIdleSeatsShown,
  markItemsShown,
  markPointersShown,
  markPrsShown,
  markUpdateShown,
  nextWakeAt,
  onlySettled,
  operatorItems,
  recordFlightWake,
  recordNextFlightWake,
  recordWakeReasons,
  trackIdleSeat,
  undeliveredChange,
  unreadOperatorComms,
  urgentChange,
  wakeFacts,
} from "./state.ts";

export const ANNOUNCED_MAX = 1000;
const FIRST_CONTEXT_MAX = 200;

export interface FlightWatchDeps {
  /** How many announced missed items are remembered; tests lower it. */
  announcedMax?: number;
  config: CcConfig;
  refreshAuthors?: (repoId: string) => Promise<void>;
  store: Store;
  bus: ChangeBus;
  supervisor: Pick<
    Supervisor,
    | "on"
    | "send"
    | "seatFacts"
    | "sessionAlive"
    | "startWatch"
    | "endRunByEngine"
    | "resumeRun"
    | "busy"
    | "status"
  >;
  /** main.ts passes engineOn: off in a preview, with MC_NO_LOOP_WRITES=1, or with no crew. */
  enabled: boolean;
  /** The hub's own `gh` login, to tell another login's draft PRs from its own; null when unread. */
  login?: string | null;
  lockState?: () => TestLockState;
  /** The repo's area labels and globs, for the seats a Ready ticket fits; absent or undefined: any seat. */
  areas?: (repoId: string) => Promise<Record<string, string[]> | undefined>;
  /** Files whose merge conflicts between the repo's open PRs; absent or undefined: none known. */
  conflicts?: (repoId: string) => Promise<{ file: string; prs: number[] }[] | undefined>;
  /** True while the seat has a pending change; FLIGHT is not started until it settles. */
  blocked?: (seatId: string) => boolean;
  now?: () => number;
  log?: (line: string) => void;
  /** A durable hub-start notice that belongs in FLIGHT's first fresh-session message. */
  startupNotice?: () => string | null;
  clearStartupNotice?: () => void;
}

export interface FlightWatch {
  start(): void;
  stop(): void;
  /** One pass; serialised; never throws. */
  check(): Promise<void>;
  /** Refreshes FLIGHT between turns without consuming a crash restart. */
  rotate(): void;
  /** The full state just returned to this run by flight_state. */
  seen(runId: string, state: FlightState): void;
}

/** Whether any list of a `wakeFacts` string has an entry. */
const hasFacts = (facts: string): boolean =>
  Object.values(parseJson<Record<string, unknown[]>>(facts, {})).some((l) => l.length > 0);

/** Describe changes against the same baseline used to decide whether a wake is due. */
export const changedWakeFacts = (previous: string, current: string): string[] => {
  const before = parseJson<Record<string, unknown[]>>(previous, {});
  const after = parseJson<Record<string, unknown[]>>(current, {});
  return Object.keys(after)
    .filter((key) => JSON.stringify(before[key] ?? []) !== JSON.stringify(after[key]))
    .map((key) => {
      if (key === "update") return `Update waiting, ${(after[key] ?? [startsHeldText(0)])[0]}`;
      const old = new Set((before[key] ?? []).map((v) => JSON.stringify(v)));
      const current = new Set((after[key] ?? []).map((v) => JSON.stringify(v)));
      const count =
        [...current].filter((v) => !old.has(v)).length +
        [...old].filter((v) => !current.has(v)).length;
      return `${key} (${count})`;
    });
};

/**
 * The tool set a FLIGHT run started with is what it keeps: a digest of the names it was offered,
 * hub tools and built-ins. A resumed session keeps its old context, so a change to either list
 * starts a fresh one.
 */
export const flightToolsDigest = (): string =>
  createHash("sha256")
    .update([...FLIGHT_TOOLS, ...FLIGHT_FULL_BUILTINS].sort().join(","))
    .digest("hex")
    .slice(0, 16);

export function createFlightWatch(deps: FlightWatchDeps): FlightWatch {
  const { config, store, bus, supervisor, enabled } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  /** The wake's preface with a pending hub-start notice after it: it sits above the digest line. */
  const withStartupNotice = (preface: string, notice = deps.startupNotice?.() ?? ""): string =>
    [preface, notice].filter((part) => part !== "").join(" ");

  /** The run that has been asked for its handover, and when. */
  let handover: { runId: string; at: number } | null = null;
  let lastFacts = "";
  let lastWakeAt = 0;
  /** A hub restart keeps the failure gap: the last wake comes back from the stored record. */
  let wakeRestored = false;
  let delivered: { runId: string; snapshot: FlightWakeSnapshot } | null = null;
  /** When FLIGHT's last turn ended: the gap runs from this too, so a long turn can't wake itself. */
  let lastTurnEndAt = 0;
  let stopped = false;
  /** When FLIGHT itself was started; a rotation is left out. */
  let starts: number[] = [];
  let rotating = false;
  /** When FLIGHT was handed a fresh session this hour: rotations count against their own cap. */
  let rotations: number[] = [];
  /** Each run's context at its first turn, so the handover line is growth, not the start's size. */
  const firstContext = new BoundedMap<string, number>(FIRST_CONTEXT_MAX);
  let rotationRequested = false;
  /** Restarts of a silent run in a row; the run last ended for it, to tell new output from old. */
  interface Stalls {
    count: number;
    lastRunId: string | null;
  }
  /** Stored, so a hub restart keeps the count. */
  const readStalls = (): Stalls => {
    const kept = parseJson(store.getSetting(FLIGHT_STALL_SETTING), null) as {
      count?: unknown;
      lastRunId?: unknown;
    } | null;
    return {
      count: typeof kept?.count === "number" && Number.isFinite(kept.count) ? kept.count : 0,
      lastRunId: typeof kept?.lastRunId === "string" ? kept.lastRunId : null,
    };
  };
  const writeStalls = (v: Stalls): void =>
    store.setSetting(FLIGHT_STALL_SETTING, JSON.stringify(v));
  /** The failure in plain words for the operator's alert; the raw error stays in the hub log. */
  let lastReason: string | null = null;
  /**
   * The handover guard's cooldown: when the hub starts FLIGHT again after the guard stopped it
   * (`retryAt`, null when no retry is set), and when it last did (a trip within an hour of that
   * is the second in a row). Stored, so a hub restart keeps both.
   */
  interface Guard {
    retryAt: number | null;
    restartedAt: number | null;
    /** The `retryAt` is a start-failed retry: the note stays open while the hub tries again. */
    startFailed?: boolean;
  }
  const readGuard = (): Guard => {
    try {
      const v = parseJson(store.getSetting(FLIGHT_GUARD_SETTING), null) as {
        retryAt?: unknown;
        restartedAt?: unknown;
        startFailed?: unknown;
      } | null;
      return {
        retryAt: typeof v?.retryAt === "number" ? v.retryAt : null,
        restartedAt: typeof v?.restartedAt === "number" ? v.restartedAt : null,
        startFailed: v?.startFailed === true,
      };
    } catch {
      return { retryAt: null, restartedAt: null };
    }
  };
  /** Checks again when the guard's cooldown ends, so the restart does not wait for the next tick. */
  let guardTimer: NodeJS.Timeout | null = null;
  const armGuard = (retryAt: number | null): void => {
    if (guardTimer !== null) clearTimeout(guardTimer);
    guardTimer = null;
    if (retryAt === null || stopped) return;
    guardTimer = setTimeout(
      () => {
        guardTimer = null;
        if (!stopped) void check();
      },
      Math.max(0, retryAt - now()),
    );
    guardTimer.unref();
  };
  const writeGuard = (g: Guard): void => {
    store.setSetting(FLIGHT_GUARD_SETTING, JSON.stringify(g));
    armGuard(g.retryAt);
  };
  /** The last start threw and made no session: it is retried sooner than a run that died. */
  let lastStartThrew = false;
  /** The watch ended a run whose process was gone, and FLIGHT has not started since. */
  let processGone = false;
  /** Missed-triage identities already announced; the oldest go once the cap is passed. */
  const announced = new BoundedSet<string>(deps.announcedMax ?? ANNOUNCED_MAX);
  let preparingDay: string | null = null;
  let attemptedDay: string | null = null;
  let retryAt = 0;
  function prepareDaily(t: number): void {
    const day = retrospectiveDue(config, store, t);
    if (day === null || day === attemptedDay || preparingDay !== null || stopped || t < retryAt)
      return;
    preparingDay = day;
    attemptedDay = day;
    void prepareRetrospective(config, store, t)
      .catch((e) => {
        attemptedDay = null;
        retryAt = now() + FLIGHT_HOUR_MS;
        log(`flight retrospective: ${e instanceof Error ? e.message : e}`);
      })
      .finally(() => {
        preparingDay = null;
        if (!stopped) void check();
      });
  }

  const noteOpen = (): boolean => store.notes().some((n) => n.key === FLIGHT_NOTE_KEY);
  const downOpen = (): boolean => store.notes().some((n) => n.key === FLIGHT_DOWN_NOTE_KEY);
  /** Says FLIGHT is down (parked, at a stop line, silent mid-turn) until it is back. */
  const raiseDown = (
    seatId: string,
    repoId: string,
    reason: string,
    t: number,
    refresh = false,
  ): void => {
    const text = flightDownText(reason);
    const current = store.notes().find((n) => n.key === FLIGHT_DOWN_NOTE_KEY);
    if (current !== undefined && (!refresh || current.text === text)) return;
    store.refreshNote({
      key: FLIGHT_DOWN_NOTE_KEY,
      kind: "blocked",
      runId: null,
      seatId,
      repoId,
      text,
      at: t,
    });
    bus.emit("attention");
  };
  const clearDown = (t: number): void => {
    if (!downOpen()) return;
    store.clearNote(FLIGHT_DOWN_NOTE_KEY, t);
    bus.emit("attention");
  };

  /** FLIGHT's run that its row holds while the hub has no session for it, and when that was seen. */
  let ghost: { runId: string; since: number } | null = null;

  /**
   * A run FLIGHT's row holds while the hub has no live session for it (its CLI died unseen, or a
   * take-back left it behind) would refuse every start "already has a run", for days. It is taken
   * back once, as at a restart (its session resumed with its context, or failed with the reason);
   * one still without a session FLIGHT_GHOST_MS later is ended (`endedBy: engine`, the reason in
   * Activity), so FLIGHT starts afresh. A pause, a CLI hold or a pending change keeps it as it is.
   * True while it waits.
   */
  async function settleGhost(
    id: string,
    row: SeatSessionRow | null,
    alive: boolean | null,
    t: number,
  ): Promise<boolean> {
    const run = row?.runId == null ? null : store.run(row.runId);
    if (
      alive !== false ||
      row === null ||
      run === null ||
      run.endedAt !== null ||
      !ACTIVE_SEAT_STATES.includes(row.state) ||
      deps.blocked?.(id) === true
    ) {
      ghost = null;
      return false;
    }
    if (ghost?.runId !== run.id) {
      ghost = { runId: run.id, since: t };
      log(`flight watch: run #${run.seq} has no live session; taking it back`);
      // a take-back that works, or fails and ends the run, emits an event that checks again
      await supervisor.resumeRun(run.id);
      later(FLIGHT_GHOST_MS);
      return true;
    }
    const left = ghost.since + FLIGHT_GHOST_MS - t;
    if (left > 0) {
      later(left);
      return true;
    }
    ghost = null;
    log(`flight watch: run #${run.seq}'s CLI session is gone; ending it to start FLIGHT afresh`);
    const from: HudState =
      row.state === "starting" ? "running" : row.state === "needs-input" ? "blocked" : row.state;
    try {
      store.addAgentEvent({
        agentId: id,
        at: t,
        from,
        to: "idle",
        text: `${HUD_STATE_LABEL[from]} → ${HUD_STATE_LABEL.idle}: its CLI session was gone (run #${run.seq} ended to start FLIGHT afresh)`,
      });
    } catch (e) {
      log(`flight watch: could not record the end: ${e instanceof Error ? e.message : e}`);
    }
    processGone = true;
    await supervisor.endRunByEngine(run.id);
    return false;
  }

  /**
   * Seats idle with tickets open are timed and logged whether or not FLIGHT can be woken now: it
   * may be in a turn, rate limited or rotating, and those hours still count. Runs after the
   * pass, however it ended, so the pass reads the state in its usual order.
   */
  async function noteIdleSeats(): Promise<void> {
    if (stopped || !enabled) return;
    const found = flightSeat(config);
    if (found === null) return;
    const t = now();
    try {
      const state = flightState({
        config,
        store,
        busy: supervisor.busy(),
        now: t,
        hubLogin: deps.login ?? null,
        lock: deps.lockState?.(),
        areas: await deps.areas?.(found.session.repoId),
        crewAreas: await crewAreas(config, deps.areas),
        conflicts: await deps.conflicts?.(found.session.repoId),
      });
      trackIdleSeat(store, state, t);
      logIdleSeats(state);
    } catch (e) {
      log(`flight watch: idle seats: ${e instanceof Error ? e.message : e}`);
    }
  }

  async function pass(): Promise<void> {
    try {
      await passOnce();
    } finally {
      await noteIdleSeats();
    }
  }

  /** Outside crew mode only the operator's own facts wake FLIGHT; read live, so a change needs no restart. */
  const modeFacts = (facts: string): string =>
    readFlightMode(store) === "crew" ? facts : operatorOnlyFacts(facts);

  async function passOnce(): Promise<void> {
    if (stopped) return;
    // a tripped runaway breaker waits for nobody: the hub lifts it once its wait has passed
    autoLiftRunaway(store, bus, now());
    const found = flightSeat(config);
    // with no FLIGHT seat or the watch off, there is no outage of its own to report
    if (!enabled || !supervisor.status().enabled || found === null) {
      clearDown(now());
      return;
    }
    const id = found.seat.id;
    const t = now();
    await deps.refreshAuthors?.(found.session.repoId);
    if (stopped) return;
    let added = false;
    const missedNow = new Set<string>();
    let nextDue = Infinity;
    for (const item of operatorItems(
      config,
      store,
      t,
      deps.login ?? null,
      undefined,
      deps.lockState?.(),
    )) {
      if (item.flightTriage === "waiting" && item.triageDueAt !== undefined)
        nextDue = Math.min(nextDue, item.triageDueAt);
      const identity = `${item.key}:${item.at}`;
      if (item.flightTriage === "missed") missedNow.add(identity);
      if (item.flightTriage === "missed" && !announced.has(identity)) {
        announced.add(identity);
        added = true;
      }
    }
    // an item that is no longer missed leaves the set, so it holds only what is missed now
    for (const identity of announced) if (!missedNow.has(identity)) announced.delete(identity);
    if (triageTimer !== null) clearTimeout(triageTimer);
    triageTimer = null;
    if (Number.isFinite(nextDue)) {
      triageTimer = setTimeout(
        () => {
          triageTimer = null;
          if (stopped) return;
          bus.emit("attention");
          void check();
        },
        Math.max(0, nextDue - now()),
      );
      triageTimer.unref();
    }
    if (added) bus.emit("attention");

    const row = store.seatSession(id);
    // judged from FLIGHT's session, not only its run row: a run with no session is not live
    const alive = supervisor.sessionAlive?.(id) ?? null;
    if (!flightLive(config, store, () => alive)) {
      const accountId = runAccountId(store, row?.runId ?? null, found.seat.accountId);
      const atStop = accountAtStop(config, store, accountId, t);
      const operatorWaiting = unreadOperatorComms(store, id).length > 0;
      const startHeld = deps.blocked?.(id) === true;
      // Parked or held at a stop line is an outage; the operator's own Stop is not, and a failed
      // start already says so. Once its reason passes, FLIGHT is restarting, not down.
      if (row?.state === "parked" && !noteOpen())
        raiseDown(id, found.session.repoId, "it is parked", t);
      else if (atStop && !operatorWaiting && row?.state !== "stopped" && !noteOpen())
        raiseDown(id, found.session.repoId, `account ${accountId} is at its usage stop line`, t);
      else if (operatorWaiting && startHeld && row?.state !== "stopped" && !noteOpen())
        raiseDown(
          id,
          found.session.repoId,
          "a pending change holds its start. Your message is saved",
          t,
          true,
        );
      else clearDown(t);
      // A usage stop holds background work, not an answer the operator explicitly requested.
      // The same start path still enforces operator Stop, unavailable seats and runtime guards.
      if (row?.state === "stopped" || row?.state === "parked" || (atStop && !operatorWaiting))
        return;
      // outside crew mode only the operator's message starts FLIGHT
      if (readFlightMode(store) !== "crew" && !operatorWaiting) return;
      // A run left without a session must settle before a new start, which would refuse it.
      if (await settleGhost(id, row, alive, t)) return;
      // the handover guard's cooldown is over: FLIGHT starts again, and a trip soon after is the second in a row
      const guard = readGuard();
      const due = guard.retryAt !== null && t >= guard.retryAt && noteOpen();
      // A start that threw is tried again every cooldown until FLIGHT runs. The note stays open
      // meanwhile (a live FLIGHT clears it), so the operator is told once, not per try.
      const retrying = due && guard.startFailed === true;
      if (due && !retrying) {
        store.clearNote(FLIGHT_NOTE_KEY, t);
        writeGuard({ retryAt: null, restartedAt: t });
        rotations = [];
        bus.emit("attention");
      }
      if (noteOpen() && !retrying) return;
      starts = starts.filter((s) => s > t - FLIGHT_HOUR_MS);
      rotations = rotations.filter((s) => s > t - FLIGHT_HOUR_MS);
      // a handover loop: each rotation is a full session start, so they have a cap of their own
      if (rotating && rotations.length >= FLIGHT_ROTATIONS_MAX) {
        clearDown(t);
        const last = row?.runId ?? null;
        const tripped = readGuard();
        const again = tripped.restartedAt !== null && t - tripped.restartedAt < FLIGHT_HOUR_MS;
        writeGuard({
          retryAt: t + (again ? FLIGHT_GUARD_AGAIN_COOLDOWN_MS : FLIGHT_GUARD_COOLDOWN_MS),
          restartedAt: null,
        });
        store.raiseNote({
          key: FLIGHT_NOTE_KEY,
          kind: "blocked",
          runId: null,
          seatId: id,
          repoId: found.session.repoId,
          text: flightRotationLoopText(
            rotations.length,
            last === null ? null : (firstContext.get(last) ?? null),
            again,
          ),
          at: t,
        });
        rotating = false;
        bus.emit("attention");
        return;
      }
      if (starts.length >= FLIGHT_STARTS_MAX && !rotating && !retrying) {
        clearDown(t);
        // a start that threw costs nothing, so it is tried again soon; runs that started and died
        // were each a paid session, so they wait longer
        const wait = lastStartThrew ? FLIGHT_GUARD_COOLDOWN_MS : FLIGHT_GUARD_AGAIN_COOLDOWN_MS;
        store.raiseNote({
          key: FLIGHT_NOTE_KEY,
          kind: "blocked",
          runId: null,
          seatId: id,
          repoId: found.session.repoId,
          text: flightStartFailedText(lastReason ?? "it stopped 3 times in an hour", wait),
          at: t,
        });
        writeGuard({
          retryAt: t + wait,
          restartedAt: readGuard().restartedAt,
          startFailed: true,
        });
        processGone = false; // said once, in this note
        bus.emit("attention");
        return;
      }
      if (startHeld) return;
      prepareDaily(t);
      const state = flightState({
        config,
        store,
        busy: supervisor.busy(),
        now: t,
        hubLogin: deps.login ?? null,
        lock: deps.lockState?.(),
        areas: await deps.areas?.(found.session.repoId),
        crewAreas: await crewAreas(config, deps.areas),
        conflicts: await deps.conflicts?.(found.session.repoId),
      });
      // A fresh session re-reads the whole crew and is paid for: with a wake already delivered and
      // nothing new in the facts since, only an operator's message, a hub-start notice or a deliberate
      // rotation (a hung run, a handover, a stale tool set) starts it (#2557).
      if (
        lastFacts !== "" &&
        !retrying &&
        !lastStartThrew &&
        !due &&
        !operatorWaiting &&
        !rotating &&
        !rotationRequested
      ) {
        const wake = modeFacts(wakeFacts(state));
        if (onlySettled(lastFacts, wake)) lastFacts = wake;
        if (wake === lastFacts || !hasFacts(wake)) {
          if (!hasFacts(wake)) lastFacts = wake;
          if ((deps.startupNotice?.() ?? "") === "") return;
        }
      }
      // the next try is booked before this one, so a start that threw still gets one
      if (retrying) writeGuard({ ...guard, retryAt: t + FLIGHT_GUARD_COOLDOWN_MS });
      if (!rotating) starts.push(t);
      else rotations.push(t);
      rotating = false;
      rotationRequested = false; // the fresh session already sees the current config
      try {
        const { digest, snapshot } = flightWake(state, undefined, store.flightMemory(state.repo));
        const causes = changedWakeFacts(lastFacts, modeFacts(wakeFacts(state)));
        const note = store
          .flightMemory(state.repo)
          .find((m) => memoryTopicKey(m.topic) === FLIGHT_HANDOVER_TOPIC);
        const { runId } = await supervisor.startWatch(id, {
          firstPieces: wakePieces(digest),
          first: wakeLine(
            state,
            digest,
            causes.length > 0 ? causes : ["initial"],
            withStartupNotice(freshStartLine(note ?? null)),
          ),
        });
        deps.clearStartupNotice?.();
        clearDown(t);
        processGone = false;
        lastStartThrew = false;
        // a session was made: if it dies, that is a paid start, so the next retry waits longer
        if (retrying)
          writeGuard({
            retryAt: t + FLIGHT_GUARD_AGAIN_COOLDOWN_MS,
            restartedAt: guard.restartedAt,
            startFailed: true,
          });
        store.setSetting(
          FLIGHT_RUN_TOOLS_SETTING,
          JSON.stringify({ runId, tools: flightToolsDigest() }),
        );
        delivered = { runId, snapshot };
        markFlightSignalsShown(store, state, t);
        markPrsShown(store, state);
        markItemsShown(store, state);
        markIdleSeatsShown(store, state, t);
        markRetrospectiveShown(store, state);
        markAuditShown(store, state);
        markUpdateShown(store, state);
        markPointersShown(store, config, state, t);
        lastFacts = modeFacts(deliveredFacts(state));
        lastWakeAt = t;
        const woke = causes.length > 0 ? causes : ["initial"];
        recordFlightWake(store, found.session.repoId, t, woke);
        recordWakeReasons(store, runId, t, woke, flightWakeId(runId, 0));
        recordNextFlightWake(store, found.session.repoId, nextWakeAt(state, t));
      } catch (e) {
        const said = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        lastStartThrew = true;
        // under the open start-failed note a failed retry is the same outage, not a second one
        if (operatorWaiting && !noteOpen())
          raiseDown(id, found.session.repoId, "it could not start. Your message is saved", t);
        const failure = processGone ? `its process is gone, and a restart failed: ${said}` : said;
        lastReason = processGone
          ? "its process is gone and it would not restart; the server log has the error"
          : "it would not start; the server log has the error";
        log(`flight watch: start failed: ${failure}`);
      }
      return;
    }

    if (noteOpen()) {
      store.clearNote(FLIGHT_NOTE_KEY, t);
      // the retry went with the note; when the cooldown restart was is kept for "twice in a row"
      writeGuard({ retryAt: null, restartedAt: readGuard().restartedAt });
      starts = [];
      bus.emit("attention");
    }
    const runId = row?.runId;
    const facts = supervisor.seatFacts(id);
    const run = runId == null ? null : store.run(runId);
    // Unknown facts (just after a hub restart) say nothing either way.
    if (facts !== null && run != null) {
      const digest = store.digest(run.id);
      // Context reads touch the transcript without adding a turn, so only its folded event time
      // can show FLIGHT made progress here.
      const output = digest?.lastEventAt ?? run.startedAt;
      // the same allowance a loop gets while a background task of its own writes nothing
      const limit =
        (digest?.background.length ?? 0) > 0
          ? Math.max(FLIGHT_DOWN_STALL_MS, BACKGROUND_STALL_MS)
          : FLIGHT_DOWN_STALL_MS;
      if (facts.inTurn && t - output >= limit)
        raiseDown(
          id,
          found.session.repoId,
          `no output for ${Math.floor((t - output) / 60_000)} min in a turn`,
          t,
        );
      else clearDown(t);
      // assistant output from a run after the one ended for silence means the restart worked; the
      // startup input and turn-start frames set lastEventAt but are not output
      let stalls = readStalls();
      if (
        (digest?.lastOutputAt ?? null) !== null &&
        run.id !== stalls.lastRunId &&
        stalls.count > 0
      ) {
        stalls = { count: 0, lastRunId: null };
        writeStalls(stalls);
      }
      // the hub ends a hung run itself: nothing is waiting on the hung FLIGHT to triage it
      if (facts.inTurn && t - output >= Math.max(FLIGHT_STALL_RESTART_MS, limit)) {
        const tripped = stalls.count >= FLIGHT_STALL_RESTARTS_MAX;
        log(
          `flight watch: run #${run.seq} wrote nothing for ${Math.floor((t - output) / 60_000)} min in a turn; ending it${tripped ? "" : " to start FLIGHT afresh"}`,
        );
        if (tripped) {
          clearDown(t);
          store.raiseNote({
            key: FLIGHT_NOTE_KEY,
            kind: "blocked",
            runId: null,
            seatId: id,
            repoId: found.session.repoId,
            text: flightStallLoopText(stalls.count),
            at: t,
          });
          writeStalls({ count: 0, lastRunId: null });
          bus.emit("attention");
        } else {
          writeStalls({ count: stalls.count + 1, lastRunId: run.id });
          rotating = true;
        }
        await supervisor.endRunByEngine(run.id);
        return;
      }
    }
    if (runId == null || facts === null || facts.inTurn) return;
    if (facts.rateLimitedUntil !== null && facts.rateLimitedUntil > t) return;
    const n = flightWakes(store, runId);
    if (rotationRequested || n >= FLIGHT_MAX_WAKES || toolsStale(runId)) {
      rotating = true;
      await supervisor.endRunByEngine(runId);
      rotationRequested = false;
      return;
    }
    // past the context limit: one handover wake, then the fresh session once that turn has ended
    const context = store.digest(runId)?.contextTokens ?? null;
    if (context !== null && !firstContext.has(runId)) {
      // a hub restart empties the map: the stored reading is still this run's first turn
      const kept = parseJson(store.getSetting(FLIGHT_FIRST_CONTEXT_SETTING), null) as {
        runId?: unknown;
        tokens?: unknown;
      } | null;
      // another run's reading is never this run's: a fresh session above the line must not
      // inherit a low baseline and hand over at once (the 7 November loop)
      const stored =
        kept?.runId === runId && typeof kept.tokens === "number" && Number.isFinite(kept.tokens)
          ? kept.tokens
          : null;
      firstContext.set(runId, stored ?? context);
      if (stored === null)
        store.setSetting(FLIGHT_FIRST_CONTEXT_SETTING, JSON.stringify({ runId, tokens: context }));
    }
    const grown = context === null ? 0 : context - (firstContext.get(runId) ?? context);
    if (
      context !== null &&
      context > FLIGHT_CONTEXT_ROTATE_TOKENS &&
      grown >= FLIGHT_CONTEXT_GROWTH_TOKENS
    ) {
      let asked = handover?.runId === runId ? handover : null;
      if (asked === null) {
        const sent = await supervisor.send(runId, handoverKey(runId), FLIGHT_HANDOVER_ASK);
        if (sent === "sent") asked = handover = { runId, at: t };
        // a handover already sent (before a hub restart) is taken as written
        else if (sent === "dup") asked = handover = { runId, at: 0 };
        else return;
        if (sent === "sent") return;
      }
      if (lastTurnEndAt >= asked.at) {
        rotating = true;
        await supervisor.endRunByEngine(runId);
      }
      return;
    }
    if (!wakeRestored) {
      wakeRestored = true;
      lastWakeAt = Math.max(lastWakeAt, lastRecordedWake(store, found.session.repoId));
    }
    prepareDaily(t);
    const state = flightState({
      config,
      store,
      busy: supervisor.busy(),
      now: t,
      hubLogin: deps.login ?? null,
      lock: deps.lockState?.(),
      areas: await deps.areas?.(found.session.repoId),
      crewAreas: await crewAreas(config, deps.areas),
      conflicts: await deps.conflicts?.(found.session.repoId),
    });
    const wake = modeFacts(wakeFacts(state));
    // A FLIGHT session can outlive a hub restart. Its restart cause is a wake fact of its own,
    // so it is delivered even when nothing else changed while the hub was down.
    const startupNotice = deps.startupNotice?.() ?? "";
    const startupNoticePending = startupNotice !== "";
    const listed = hasFacts(wake);
    // a seat's question still unanswered at 10 minutes wakes FLIGHT a second time (#2285)
    const asked = new Set(state.questions.map((q) => q.id));
    for (const q of store.openQuestions())
      if (asked.has(q.id) && t - q.at < FLIGHT_QUESTION_REWAKE_MS)
        later(q.at + FLIGHT_QUESTION_REWAKE_MS - t);
    // a message an idle seat has not taken is looked at again when its 5 minutes are up (#2342)
    for (const { owed } of idleSeatsOwed(store, crewSeats(config), t))
      for (const m of owed)
        if (t - m.at < FLIGHT_MESSAGE_UNDELIVERED_MS)
          later(m.at + FLIGHT_MESSAGE_UNDELIVERED_MS - t);
    // a blocking review whose rework has not gone is looked at again when its 10 minutes are up
    for (const { at } of reworkOwed(store, crewRepoIds(config), t - FLIGHT_REWORK_UNSENT_MS, t))
      if (t - at < FLIGHT_REWORK_UNSENT_MS) later(at + FLIGHT_REWORK_UNSENT_MS - t);
    // a run's PR that may be stalled is looked at again when its 30 or 60 minutes are up (#2503)
    for (const { at, limit } of stalledPrs(
      store,
      crewRepoIds(config),
      t - 2 * FLIGHT_REVIEW_STALL_MS,
      t,
    ))
      if (t - at < limit) later(at + limit - t);
    // a held Update is looked at again when its 5 minutes are up
    const heldUpdate = store.notes().find((x) => x.key === HUB_UPDATE_HELD_KEY);
    const heldSince = heldUpdate === undefined ? null : heldUpdateSince(store, heldUpdate);
    if (heldSince !== null && t - heldSince < FLIGHT_UPDATE_WAKE_MS)
      later(heldSince + FLIGHT_UPDATE_WAKE_MS - t);
    recordNextFlightWake(store, found.session.repoId, nextWakeAt(state, t));
    // FLIGHT's writes are stopped until the operator lifts the breaker: a wake could only idle
    if (state.breaker.tripped) {
      // what the breaker is holding back is not delivered: a lift alone wakes FLIGHT
      lastFacts = wake;
      return;
    }
    // only things that went away since the last wake (a question answered, a message read) tell FLIGHT nothing new
    if (onlySettled(lastFacts, wake)) lastFacts = wake;
    // only a changed fact wakes FLIGHT: a wait, or work it has not got to, stays silent until it changes
    const due = (wake !== lastFacts && listed) || startupNoticePending;
    // an operator message, a seat's question and the like wake FLIGHT at once; a failure waits out the gap
    const urgent = startupNoticePending || urgentChange(lastFacts, wake);
    const since = Math.max(lastWakeAt, lastTurnEndAt);
    const gap = undeliveredChange(lastFacts, wake)
      ? 0
      : urgent
        ? (state.wake?.operator?.length ?? 0) > 0
          ? FLIGHT_OPERATOR_WAKE_GAP_MS
          : FLIGHT_MIN_WAKE_GAP_MS
        : FLIGHT_BATCH_MS;
    if (due && t - since < gap) {
      later(since + gap - t);
      recordNextFlightWake(store, found.session.repoId, nextWakeAt(state, t, since + gap));
      return;
    }
    if (due) {
      const { digest, snapshot } = flightWake(
        state,
        delivered?.runId === runId ? delivered.snapshot : undefined,
        store.flightMemory(state.repo),
      );
      const causes = changedWakeFacts(lastFacts, wake);
      if (
        (await supervisor.send(
          runId,
          wakeKey(runId, n + 1),
          wakeLine(state, digest, causes, withStartupNotice("", startupNotice)),
          { wake: n + 1, pieces: wakePieces(digest) },
        )) === "sent"
      ) {
        // a FLIGHT that outlived the hub's restart hears its cause here, once
        deps.clearStartupNotice?.();
        delivered = { runId, snapshot };
        markFlightSignalsShown(store, state, t);
        markPrsShown(store, state);
        markItemsShown(store, state);
        markIdleSeatsShown(store, state, t);
        markRetrospectiveShown(store, state);
        markAuditShown(store, state);
        markUpdateShown(store, state);
        markPointersShown(store, config, state, t);
        const woke = causes.length > 0 ? causes : [FLIGHT_WAKE_REMINDER];
        lastFacts = modeFacts(deliveredFacts(state));
        lastWakeAt = t;
        recordFlightWake(store, found.session.repoId, t, woke);
        recordWakeReasons(store, runId, t, woke, flightWakeId(runId, n + 1));
        recordNextFlightWake(store, found.session.repoId, nextWakeAt(state, t));
      }
    } else if (!listed) {
      lastFacts = wake;
    }
  }

  /**
   * Whether the run was started with fewer or other tools than FLIGHT is granted now (a tool that
   * went live after it began): it is rotated at its next idle wake, the fresh run seeing them all.
   * A run with no record (started before this was kept) is left to rotate on its wake count.
   */
  function toolsStale(runId: string): boolean {
    const raw = store.getSetting(FLIGHT_RUN_TOOLS_SETTING);
    if (raw === null) return false;
    try {
      const kept = parseJson<unknown>(raw, undefined, rethrowJson) as {
        runId?: unknown;
        tools?: unknown;
      };
      return kept.runId === runId && kept.tools !== flightToolsDigest();
    } catch {
      return false;
    }
  }

  let chain: Promise<void> = Promise.resolve();
  function check(): Promise<void> {
    chain = chain
      .then(pass)
      .catch((e) => log(`flight watch: ${e instanceof Error ? e.message : e}`));
    return chain;
  }

  let triageTimer: NodeJS.Timeout | null = null;
  let timer: NodeJS.Timeout | null = null;
  function schedule(): void {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void check();
    }, FLIGHT_DEBOUNCE_MS);
    timer.unref();
  }

  let gapTimer: NodeJS.Timeout | null = null;
  /** Each idle seat's last logged 30-minute period: one line per seat period. */
  const loggedIdle = new Map<string, number>();
  /** Every period over 30 minutes with a free seat and open tickets: how long, and why. */
  function logIdleSeats(state: FlightState): void {
    const idle = state.wake?.idle;
    for (const id of [...loggedIdle.keys()]) {
      if (!idle?.seats.some((x) => x.id === id)) loggedIdle.delete(id);
    }
    if (idle === undefined) return;
    const due = idle.seats.filter((x) => {
      const period = Math.floor(x.ms / FLIGHT_IDLE_SEAT_WAKE_MS);
      return period >= 1 && (loggedIdle.get(x.id) ?? 0) < period;
    });
    if (due.length === 0) return;
    for (const x of due) loggedIdle.set(x.id, Math.floor(x.ms / FLIGHT_IDLE_SEAT_WAKE_MS));
    log(idleSeatLine(idle, due));
  }

  /** Checks again once the wake gap has passed; one pending re-check at a time. */
  /** When the pending timer fires, in the watch's clock. */
  let gapDueAt = 0;
  /** Re-checks in `ms`; a timer already set for sooner stays, a later one is replaced. */
  function later(ms: number): void {
    if (stopped) return;
    const due = now() + ms;
    if (gapTimer !== null) {
      if (gapDueAt <= due) return;
      clearTimeout(gapTimer);
    }
    gapDueAt = due;
    gapTimer = setTimeout(() => {
      gapTimer = null;
      void check();
    }, ms);
    gapTimer.unref();
  }

  let interval: NodeJS.Timeout | null = null;
  let offSupervisor: (() => void) | null = null;
  let offBus: (() => void) | null = null;

  return {
    check,
    seen(runId, state) {
      const seatId = flightSeat(config)?.seat.id;
      if (!seatId || store.seatSession(seatId)?.runId !== runId) return;
      delivered = {
        runId,
        snapshot: flightWake(state, delivered?.runId === runId ? delivered.snapshot : undefined)
          .snapshot,
      };
    },
    rotate() {
      rotationRequested = true;
      void check();
    },
    start() {
      // left by the retired wake audit and waits: an open note is cleared and the stored waits go.
      // One-off clean-up: delete this block once every hub has started on a build that has it.
      const left = "flight:left";
      if (store.notes().some((n) => n.key === left)) {
        store.clearNote(left, now());
        bus.emit("attention");
      }
      store.deleteSetting("flight.waits");
      if (interval !== null) return;
      stopped = false;
      // a schedule kept from before a restart is not this watch's; idle passes recompute it
      const found = flightSeat(config);
      if (found !== null) recordNextFlightWake(store, found.session.repoId, null);
      offSupervisor = supervisor.on((e) => {
        if (e.seatId === flightSeat(config)?.seat.id) {
          if (e.kind === "idle") lastTurnEndAt = now();
          if (!flightLive(config, store, (seatId) => supervisor.sessionAlive?.(seatId) ?? null))
            bus.emit("attention");
          void check();
        } else schedule();
      });
      offBus = bus.subscribe((topic) => {
        if (topic === "attention" || topic === "boards" || topic === "flight") schedule();
      });
      interval = setInterval(() => void check(), FLIGHT_TICK_MS);
      interval.unref();
      // a cooldown kept from before a restart still ends on time
      armGuard(readGuard().retryAt);
      void check();
    },
    stop() {
      stopped = true;
      ghost = null;
      processGone = false;
      offSupervisor?.();
      offBus?.();
      offSupervisor = null;
      offBus = null;
      if (interval !== null) clearInterval(interval);
      interval = null;
      if (triageTimer !== null) clearTimeout(triageTimer);
      triageTimer = null;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (gapTimer !== null) clearTimeout(gapTimer);
      gapTimer = null;
      if (guardTimer !== null) clearTimeout(guardTimer);
      guardTimer = null;
    },
  };
}

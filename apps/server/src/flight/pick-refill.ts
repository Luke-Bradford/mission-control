/**
 * Keeps each repo's pick column from staying empty while developer seats idle and the backlog has
 * work (#2515). An empty column with an idle seat and promotable cards wakes FLIGHT with a promote
 * order after 10 minutes; after 30 the hub moves the top cards to the column itself. With no
 * promotable card, FLIGHT gets a triage call instead, naming the cards that keep the column empty,
 * and again hourly only when those cards change (#2546). Cards In progress with no live run are
 * listed for FLIGHT to return. The only GitHub write is a card's Status move, the one FLIGHT already
 * makes under `promote_backlog`.
 */
import {
  areaLabelsFor,
  areaLabelsOf,
  auditRepeatNoteKey,
  auditRepeatTriageText,
  type BoardItem,
  claimedByOther,
  FLIGHT_PICK_EMPTY_PROMOTE_MS,
  FLIGHT_PICK_EMPTY_WAKE_MS,
  FLIGHT_PICK_REFILL_SETTING,
  FLIGHT_PICK_REFILL_TICK_MS,
  FLIGHT_PICK_WAKE_REPEAT_MS,
  FLIGHT_STUCK_IN_PROGRESS_MS,
  hudColumnOf,
  inLane,
  isAuditRepeatComment,
  isAuditRepeatTitle,
  planHolds,
  priorityRank,
  type RepoRules,
  type Run,
  seatDef,
  WAITING_OPERATOR_LABEL,
} from "@mc/core";
import { activeAway } from "../away.ts";
import { pausedSeat } from "../config/crew-pause.ts";
import type { CcConfig, CrewSeatConfig } from "../config.ts";
import { accountAtStop } from "../engine/queue.ts";
import { RepoRulesError } from "../engine/rules.ts";
import type { Move, MoveResult } from "../github/board.ts";
import { parseJson } from "../json.ts";
import type { Store } from "../store.ts";
import { prototypeBlock, readyBlock, readyEarlyBlock } from "./ready-checks.ts";
import { crewSeats, flightSeat } from "./seat.ts";
import { hubCallAt, recordSeatCallForFlight } from "./signals.ts";
import { seatFree } from "./tools.ts";

/** The seat name on the calls the hub makes to FLIGHT. */
const HUB_CALLER = "hub";

interface RepoRecord {
  /** When the pick column was first seen empty with an idle seat and promotable cards. */
  emptySince: number;
  /** When FLIGHT was last told to promote: repeated hourly while the seat stays idle. */
  wokeAt: number | null;
  promoted: boolean;
  /** Cards the promote checks refused this spell, by ref, with why: not fetched or tried again. */
  refused: Record<string, string>;
  /** FLIGHT has been told about the refused cards. */
  refusedTold: boolean;
}
/** An empty pick column with an idle seat and no promotable card, by repo (#2546). */
interface TriageRecord {
  since: number;
  wokeAt: number | null;
  /** The cards the last call named, by ref: an hour later the same cards raise nothing. */
  named?: string[];
}
interface RefillState {
  repos: Record<string, RepoRecord>;
  triage: Record<string, TriageRecord>;
  /** Cards already flagged as stuck In progress, by ref. */
  stuck: string[];
  /** Audit repeat cards first seen unready in the backlog, by ref, with when (#2578). */
  repeats: Record<string, number>;
}

export interface PickRefillDeps {
  config: CcConfig;
  store: Store;
  /** Off in a preview, with MC_NO_LOOP_WRITES=1, or with no crew: the hub writes nothing. */
  enabled: () => boolean;
  rules: (repoId: string) => Promise<RepoRules | RepoRulesError>;
  /** A ticket's body and prototype-link problem, or null when it cannot be read. */
  fetchBody: (
    repoId: string,
    issue: number,
  ) => Promise<{ body: string; prototypeProblem?: string | null } | null>;
  /** The issue's newest comment that `skip` does not pass over; null when there is none. */
  lastComment: (
    repoId: string,
    issue: number,
    skip: (c: { author: string | null; body: string }) => boolean,
  ) => Promise<{ author: string | null; body: string } | null>;
  board: { move: (m: Move) => Promise<MoveResult> };
  hubLogin: string | null;
  now: () => number;
  log: (line: string) => void;
  attention: () => void;
}
export interface PickRefill {
  tick(): Promise<void>;
  start(): void;
  stop(): void;
}

const refOf = (repoId: string, issue: number): string => `${repoId}#${issue}`;

/** A Blocked card whose newest comment starts with this has its blocker recorded there. */
export const BLOCKED_COMMENT_PREFIX = "Blocked:";

/** The reason the ticket's newest run was parked with, if any: a Blocked card's recorded blocker. */
const parkedReason = (runs: readonly Run[]): string | null => {
  const newest = runs.reduce<Run | undefined>(
    (a, r) => (!a || r.startedAt > a.startedAt ? r : a),
    undefined,
  );
  return newest?.loop?.hold?.reason || null;
};

export function createPickRefill(deps: PickRefillDeps): PickRefill {
  const { config, store } = deps;
  let interval: ReturnType<typeof setInterval> | null = null;
  let running = false;
  /** Whether a Blocked card's newest comment records its blocker, by ref, read at its updatedAt. */
  const blockedComments = new Map<string, { updatedAt: number; recorded: boolean }>();

  const read = (): RefillState => {
    const v = parseJson(
      store.getSetting(FLIGHT_PICK_REFILL_SETTING),
      null,
    ) as Partial<RefillState> | null;
    return {
      repos: v?.repos ?? {},
      triage: v?.triage ?? {},
      stuck: Array.isArray(v?.stuck) ? v.stuck : [],
      repeats: v?.repeats ?? {},
    };
  };
  const save = (state: RefillState): void => {
    const value = JSON.stringify(state);
    if (store.getSetting(FLIGHT_PICK_REFILL_SETTING) !== value)
      store.setSetting(FLIGHT_PICK_REFILL_SETTING, value);
  };
  const call = (repoId: string, reason: string, ref: string | null): void => {
    recordSeatCallForFlight(config, store, repoId, {
      seat: HUB_CALLER,
      reason,
      ref,
      at: hubCallAt(deps.now()),
    });
    deps.attention();
  };

  /** The build seats of the repo's crew sessions that hold no run and may start one. */
  const idleSeats = (repoId: string, at: number): CrewSeatConfig[] =>
    (config.crew?.sessions ?? [])
      .filter((s) => s.repoId === repoId)
      .flatMap((s) => s.seats)
      .filter(
        (s) =>
          seatDef(s).loop === "build" &&
          !s.retiring &&
          pausedSeat(store, s.id) === null &&
          store.seatSession(s.id)?.state !== "stopped" &&
          seatFree(store, [], s.id) &&
          !accountAtStop(config, store, s.accountId, at),
      );

  /** Backlog and Refinement cards a promote could move now, best first. */
  const promotable = (
    repoId: string,
    rules: RepoRules,
    seats: readonly CrewSeatConfig[],
  ): BoardItem[] => {
    const lane = config.crew?.lane;
    const needsSize = rules.needs.includes("size");
    const laneDefault = config.crew?.laneDefault ?? false;
    const active = store.activeTickets();
    return store
      .board(repoId)
      .filter((card) => {
        const column = hudColumnOf(card);
        if (card.closed || (column !== "Backlog" && column !== "Refinement")) return false;
        if (!inLane(card.labels, lane, laneDefault)) return false;
        if (card.labels.includes(WAITING_OPERATOR_LABEL)) return false;
        // what the promote checks would refuse anyway, known without fetching the body
        if (needsSize && card.size === null) return false;
        if (card.blockedBy.some((b) => !b.closed)) return false;
        if (claimedByOther(card, deps.hubLogin)) return false;
        if (active.has(refOf(repoId, card.issueNumber))) return false;
        if (planHolds(rules.planSignoff, store.plans.get(repoId, card.issueNumber))) return false;
        const areas = areaLabelsOf(rules, card);
        return (
          areas.length === 1 &&
          seats.some((s) => areaLabelsFor(rules, s.area).includes(areas[0] ?? ""))
        );
      })
      .sort(
        (a, b) =>
          priorityRank(a.priority) - priorityRank(b.priority) ||
          a.createdAt - b.createdAt ||
          a.issueNumber - b.issueNumber,
      );
  };

  /**
   * Moves up to `limit` of `cards` to Ready. A card the promote checks or the board refuse is put in
   * `refused` with why, and never fetched again this spell.
   */
  const promote = async (
    repoId: string,
    rules: RepoRules,
    cards: readonly BoardItem[],
    limit: number,
    refused: Record<string, string>,
  ): Promise<BoardItem[]> => {
    const moved: BoardItem[] = [];
    const repo = config.repos.find((r) => r.id === repoId);
    for (const card of cards) {
      if (moved.length >= limit) break;
      const ref = refOf(repoId, card.issueNumber);
      if (ref in refused) continue;
      try {
        const early = readyEarlyBlock(store, ref, card);
        if (early !== null) {
          refused[ref] = early;
          continue;
        }
        const ticket = await deps.fetchBody(repoId, card.issueNumber);
        if (ticket === null) continue;
        const block =
          prototypeBlock(ref, ticket, repo?.github) ??
          readyBlock({ store, repoId, ref, card, body: ticket.body, rules });
        if (block !== null) {
          refused[ref] = block;
          continue;
        }
        const result = await deps.board.move({
          runId: `refill:${repoId}`,
          repoId,
          issue: card.issueNumber,
          column: "Ready",
        });
        if (!result.ok) {
          deps.log(`pick refill: ${ref} not moved: ${result.reason}`);
          refused[ref] = result.reason;
          continue;
        }
        moved.push(card);
      } catch (e) {
        deps.log(`pick refill: ${ref} not moved: ${e instanceof Error ? e.message : e}`);
      }
    }
    return moved;
  };

  async function repoPass(repoId: string, state: RefillState, at: number): Promise<void> {
    const repo = config.repos.find((r) => r.id === repoId);
    const rules = repo?.autonomy === "merge" ? await deps.rules(repoId) : null;
    if (rules === null || rules instanceof RepoRulesError || !rules.promoteBacklog) {
      delete state.repos[repoId];
      delete state.triage[repoId];
      repeatPass(repoId, null, state, at);
      return;
    }
    repeatPass(repoId, rules, state, at);
    const board = store.board(repoId);
    const picked = board.some((c) => !c.closed && hudColumnOf(c) === "Ready");
    const seats = idleSeats(repoId, at);
    const cards = picked || seats.length === 0 ? [] : promotable(repoId, rules, seats);
    if (cards.length === 0) {
      delete state.repos[repoId];
      if (picked || seats.length === 0) delete state.triage[repoId];
      else await triagePass(repoId, rules, seats, state, at);
      return;
    }
    delete state.triage[repoId];
    const record = state.repos[repoId] ?? {
      emptySince: at,
      wokeAt: null,
      promoted: false,
      refused: {},
      refusedTold: false,
    };
    state.repos[repoId] = record;
    const empty = at - record.emptySince;
    if (
      empty >= FLIGHT_PICK_EMPTY_WAKE_MS &&
      !record.promoted &&
      (record.wokeAt === null || at - record.wokeAt >= FLIGHT_PICK_WAKE_REPEAT_MS)
    ) {
      // repeated hourly while the seat stays idle, so a promote nobody made is never forgotten
      record.wokeAt = at;
      const top = cards.slice(0, 5).map((c) => `${refOf(repoId, c.issueNumber)} ${c.title}`);
      const later =
        empty < FLIGHT_PICK_EMPTY_PROMOTE_MS
          ? `The hub promotes the top cards itself in ${Math.round((FLIGHT_PICK_EMPTY_PROMOTE_MS - empty) / 60_000)} minutes if you do not.`
          : "The hub could not promote them itself; move them to Ready.";
      call(
        repoId,
        `Promote now: ${repoId}'s pick column has been empty for ${Math.round(empty / 60_000)} minutes, ${seats.length} developer seat${seats.length === 1 ? " is" : "s are"} idle and ${cards.length} promotable card${cards.length === 1 ? "" : "s"} wait in the backlog (${seats.map((s) => s.id).join(", ")}). Top: ${top.join("; ")}. ${later}`,
        null,
      );
    }
    if (empty >= FLIGHT_PICK_EMPTY_PROMOTE_MS) {
      if (record.promoted || activeAway(store, at, config.operator.timezone)) return;
      record.refused ??= {};
      const moved = await promote(repoId, rules, cards, seats.length * 2, record.refused);
      const refusedNow = Object.entries(record.refused);
      const refusedText = `Refused by the promote checks and left in the backlog: ${refusedNow.map(([ref, why]) => `${ref} (${why})`).join("; ")}.`;
      if (moved.length === 0) {
        // told once per spell: later ticks skip the refused cards and say nothing
        if (refusedNow.length === 0 || record.refusedTold) return;
        record.refusedTold = true;
        call(
          repoId,
          `${repoId}: its pick column stayed empty for ${Math.round(empty / 60_000)} minutes with ${seats.length} idle seat${seats.length === 1 ? "" : "s"}, but the hub could move no card to Ready. ${refusedText}`,
          null,
        );
        return;
      }
      record.promoted = true;
      if (refusedNow.length > 0) record.refusedTold = true;
      call(
        repoId,
        `${repoId}: its pick column stayed empty for ${Math.round(empty / 60_000)} minutes with ${seats.length} idle seat${seats.length === 1 ? "" : "s"}, so the hub moved ${moved.length} card${moved.length === 1 ? "" : "s"} to Ready: ${moved.map((c) => `${refOf(repoId, c.issueNumber)} ${c.title}`).join("; ")}.${refusedNow.length > 0 ? ` ${refusedText}` : ""}`,
        refOf(repoId, moved[0]?.issueNumber ?? 0),
      );
      deps.log(
        `pick refill: ${repoId}: moved ${moved.map((c) => c.issueNumber).join(", ")} to Ready`,
      );
      return;
    }
  }

  /**
   * An Audit repeat card that stays in the backlog with no single area label (or no Size, where the
   * repo needs one) after one wake becomes a FLIGHT triage item, whatever the seats are doing: FLIGHT
   * folds it, makes it pickable and promotes it, or closes it with evidence (#2578). The note clears
   * when the card is ready, closed or has left the backlog.
   */
  function repeatPass(
    repoId: string,
    rules: RepoRules | null,
    state: RefillState,
    at: number,
  ): void {
    const prefix = `${repoId}#`;
    const pending = new Map<string, { card: BoardItem; missing: string }>();
    for (const c of store.board(repoId)) {
      if (rules === null) break;
      const column = hudColumnOf(c);
      if (c.closed || !isAuditRepeatTitle(c.title)) continue;
      if (column !== "Backlog" && column !== "Refinement") continue;
      const areas = areaLabelsOf(rules, c).length;
      const missing = [
        ...(areas === 0 ? ["no area label"] : areas > 1 ? ["more than one area label"] : []),
        ...(rules.needs.includes("size") && c.size === null ? ["no Size"] : []),
      ].join(" and ");
      if (missing !== "") pending.set(refOf(repoId, c.issueNumber), { card: c, missing });
    }
    for (const ref of Object.keys(state.repeats))
      if (ref.startsWith(prefix) && !pending.has(ref)) {
        delete state.repeats[ref];
        store.clearNote(auditRepeatNoteKey(ref), at);
      }
    for (const [ref, { card, missing }] of pending) {
      const since = state.repeats[ref] ?? at;
      state.repeats[ref] = since;
      if (at - since < FLIGHT_PICK_EMPTY_WAKE_MS) continue;
      // a dismissed note comes back one wake later: the card is still unpickable
      const key = auditRepeatNoteKey(ref);
      const open = store.notes().find((n) => n.key === key);
      if (open?.dismissedAt != null && at - open.dismissedAt >= FLIGHT_PICK_EMPTY_WAKE_MS)
        store.clearNote(key, at);
      store.raiseNote({
        key,
        kind: "flag",
        runId: null,
        seatId: null,
        repoId,
        text: auditRepeatTriageText(ref, card.title, missing),
        at,
      });
    }
  }

  /**
   * The pick column is empty, seats idle and no card is promotable: wake FLIGHT from 10 minutes with
   * the cards that need triage, and hourly after only when those cards change (#2546). Cards with a
   * recorded blocker raise nothing.
   */
  async function triagePass(
    repoId: string,
    rules: RepoRules,
    seats: readonly CrewSeatConfig[],
    state: RefillState,
    at: number,
  ): Promise<void> {
    const lane = config.crew?.lane;
    const laneDefault = config.crew?.laneDefault ?? false;
    const open = store
      .board(repoId)
      .filter((c) => !c.closed && inLane(c.labels, lane, laneDefault));
    // a recorded blocker: an open blocked_by, waiting:operator, or the newest run's parked reason
    const recorded = (c: BoardItem): boolean =>
      c.blockedBy.some((b) => !b.closed) ||
      c.labels.includes(WAITING_OPERATOR_LABEL) ||
      parkedReason(store.runsOnTicket(repoId, refOf(repoId, c.issueNumber))) !== null;
    // unfinished cards a seat could work on but none can start: in review or with a live run is moving
    let waiting = open.filter((c) => {
      if (recorded(c)) return false;
      const column = hudColumnOf(c);
      if (column === "In progress") return !liveOrInReview(repoId, c);
      return column === "Backlog" || column === "Refinement" || column === "Blocked";
    });
    if (waiting.length === 0) {
      delete state.triage[repoId];
      return;
    }
    const record = state.triage[repoId] ?? { since: at, wokeAt: null };
    state.triage[repoId] = record;
    const empty = at - record.since;
    if (empty < FLIGHT_PICK_EMPTY_WAKE_MS) return;
    if (record.wokeAt !== null && at - record.wokeAt < FLIGHT_PICK_WAKE_REPEAT_MS) return;
    // read last, only when a call is due: a Blocked card's newest comment may record its blocker
    const commented = new Set<BoardItem>();
    for (const c of waiting)
      if (hudColumnOf(c) === "Blocked" && (await blockerInComment(repoId, c))) commented.add(c);
    waiting = waiting.filter((c) => !commented.has(c));
    const refs = waiting.map((c) => refOf(repoId, c.issueNumber)).sort();
    if (waiting.length === 0) {
      // nothing is named now, so a card whose comment blocker is later removed is a change
      record.named = [];
      return;
    }
    if (refs.join(" ") === (record.named ?? []).join(" ")) return;
    const unlabelled = waiting.filter((c) => {
      const column = hudColumnOf(c);
      return (
        (column === "Backlog" || column === "Refinement") && areaLabelsOf(rules, c).length === 0
      );
    });
    const unexplained = waiting.filter((c) => hudColumnOf(c) === "Blocked");
    const runless = waiting.filter((c) => hudColumnOf(c) === "In progress");
    const named = new Set([...unlabelled, ...unexplained, ...runless]);
    const other = waiting.filter((c) => !named.has(c));
    record.wokeAt = at;
    record.named = refs;
    const list = (cs: readonly BoardItem[]): string =>
      `${cs
        .slice(0, 5)
        .map((c) => refOf(repoId, c.issueNumber))
        .join(", ")}${cs.length > 5 ? ` and ${cs.length - 5} more` : ""}`;
    const counted = (cs: readonly BoardItem[]): string =>
      cs.length > 0 ? `${cs.length} (${list(cs)})` : "0";
    const parts = [
      `open cards with no area label: ${counted(unlabelled)}`,
      `Blocked cards with no recorded blocker: ${counted(unexplained)}`,
      `cards In progress with no live run: ${counted(runless)}`,
      ...(other.length > 0
        ? [
            `unblocked backlog cards the promote checks refuse (size, plan, claim, area fit or more than one area label): ${counted(other)}`,
          ]
        : []),
    ];
    call(
      repoId,
      `Triage: ${repoId}'s pick column has been empty for ${Math.round(empty / 60_000)} minutes, ${seats.length} developer seat${seats.length === 1 ? " is" : "s are"} idle (${seats.map((s) => s.id).join(", ")}) and no card is promotable. ${parts.join("; ")}. Label, size, unblock or return them so a seat can start one.`,
      null,
    );
  }

  /**
   * The card's newest comment that is not one of the hub's own Audit repeat comments starts with "Blocked:",
   * read once per change to the card.
   */
  const blockerInComment = async (repoId: string, c: BoardItem): Promise<boolean> => {
    const ref = refOf(repoId, c.issueNumber);
    const known = blockedComments.get(ref);
    if (known?.updatedAt === c.updatedAt) return known.recorded;
    try {
      const last = await deps.lastComment(
        repoId,
        c.issueNumber,
        (x) => deps.hubLogin !== null && x.author === deps.hubLogin && isAuditRepeatComment(x.body),
      );
      const recorded = last?.body.trimStart().startsWith(BLOCKED_COMMENT_PREFIX) === true;
      blockedComments.set(ref, { updatedAt: c.updatedAt, recorded });
      return recorded;
    } catch (e) {
      deps.log(`pick refill: ${ref} comment not read: ${e instanceof Error ? e.message : e}`);
      return false;
    }
  };

  /** A live run on the card, or an open PR for it. */
  const liveOrInReview = (repoId: string, c: BoardItem): boolean => {
    const ref = refOf(repoId, c.issueNumber);
    return (
      store.hasLiveRunOnTicket(repoId, ref) ||
      store
        .pullRequests(repoId)
        .some(
          (pr) =>
            pr.state === "open" &&
            (pr.ticket === ref || pr.closingIssues?.includes(c.issueNumber) === true),
        )
    );
  };

  /** Cards In progress for over two hours with no live run and no open PR: FLIGHT returns them. */
  function stuckPass(repoId: string, state: RefillState, at: number): void {
    const stuckNow = store
      .board(repoId)
      .filter(
        (c) =>
          !c.closed &&
          hudColumnOf(c) === "In progress" &&
          at - c.updatedAt >= FLIGHT_STUCK_IN_PROGRESS_MS &&
          !liveOrInReview(repoId, c),
      )
      .map((c) => c);
    const refs = new Set(stuckNow.map((c) => refOf(repoId, c.issueNumber)));
    state.stuck = state.stuck.filter((r) => !r.startsWith(`${repoId}#`) || refs.has(r));
    const fresh = stuckNow.filter((c) => !state.stuck.includes(refOf(repoId, c.issueNumber)));
    if (fresh.length === 0) return;
    for (const c of fresh) state.stuck.push(refOf(repoId, c.issueNumber));
    call(
      repoId,
      `${fresh.length} card${fresh.length === 1 ? " is" : "s are"} In progress in ${repoId} with no live run and no open PR for over 2 hours; return ${fresh.length === 1 ? "it" : "them"} to the pick column: ${fresh
        .slice(0, 10)
        .map((c) => `${refOf(repoId, c.issueNumber)} ${c.title}`)
        .join("; ")}${fresh.length > 10 ? `; and ${fresh.length - 10} more` : ""}.`,
      null,
    );
  }

  async function tick(): Promise<void> {
    if (running || !deps.enabled() || flightSeat(config) === null) return;
    running = true;
    try {
      const at = deps.now();
      const state = read();
      const repos = [
        ...new Set(
          crewSeats(config).length === 0 ? [] : (config.crew?.sessions ?? []).map((s) => s.repoId),
        ),
      ];
      for (const repoId of repos) {
        try {
          await repoPass(repoId, state, at);
          stuckPass(repoId, state, at);
        } catch (e) {
          deps.log(`pick refill: ${repoId}: ${e instanceof Error ? e.message : e}`);
        }
        // saved per repo: a move that landed is never forgotten by a later repo's failure
        save(state);
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (interval !== null) return;
      interval = setInterval(() => void tick(), FLIGHT_PICK_REFILL_TICK_MS);
      interval.unref();
      void tick();
    },
    stop() {
      if (interval !== null) clearInterval(interval);
      interval = null;
    },
  };
}

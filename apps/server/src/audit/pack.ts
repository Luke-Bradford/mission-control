import {
  AUDIT_PACK_ROWS_MAX,
  type AuditReport,
  type FlightPrFlowRow,
  hudColumnOf,
  type WasteSpend,
  wrapExternalText,
} from "@mc/core";
import type { CcConfig } from "../config.ts";
import { BLOCKED_COMMENT_PREFIX } from "../flight/pick-refill.ts";
import { flightSeat } from "../flight/seat.ts";
import { flightState } from "../flight/state.ts";
import type { SeatBusy } from "../runtime/supervisor.ts";
import { wasteCounts, wasteReport } from "../spend/waste.ts";
import type { Store } from "../store.ts";
import { ciWeek } from "./ci.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How far back the pack's flow counts look. */
const PACK_WINDOW_DAYS = 7;
const hours = (ms: number): number => Math.round((ms / HOUR_MS) * 10) / 10;
const top = <T>(rows: readonly T[]): T[] => rows.slice(0, AUDIT_PACK_ROWS_MAX);

const spendRow = (s: WasteSpend) => ({
  window: s.window,
  merged: s.merged,
  runs: s.runs,
  tokens: s.tokens,
  costUsd: s.costUsd,
  perMergeTokens: s.perMergeTokens,
  perMergeUsd: s.perMergeUsd,
  buildingShareTokens: s.buildingShareTokens,
});

/** The most of a Blocked card's comment the pack carries. */
const BLOCKER_CHARS_MAX = 300;
/** The longest the Audit start waits for all the comment reads together. */
const BLOCKER_READ_DEADLINE_MS = 10_000;
const BLOCKER_READS_AT_ONCE = 5;
const NO_BLOCKER = "no blocker recorded";
/** The comment could not be read: not the same as none, so Audit must not call the card stuck. */
const BLOCKER_UNAVAILABLE =
  "blocker not readable now (comment read failed): do not report this card as stuck";
/** What the read of one card's comments found: its blocker text, none, or a failed read. */
export const READ_FAILED = Symbol("blocker comment read failed");
export type BlockerRead = string | null | typeof READ_FAILED;

/** The open Blocked cards of the AUDIT seat's repo, as the pack lists them. */
export const blockedCardsOf = (
  store: Store,
  repoId: string,
): { issueNumber: number; title: string }[] =>
  repoId === ""
    ? []
    : store
        .board(repoId)
        .filter((b) => !b.closed && hudColumnOf(b) === "Blocked")
        .map((b) => ({ issueNumber: b.issueNumber, title: b.title }));

/**
 * Each Blocked card's newest "Blocked:" comment (the one pick-refill reads), by issue number; null
 * when there is none, READ_FAILED when the read failed or did not finish by the deadline. Always
 * resolves by then: the Audit start waits on it.
 */
export async function readBlockerComments(
  cards: readonly { issueNumber: number }[],
  lastComment: (issue: number) => Promise<{ body: string } | null>,
  log: (line: string) => void,
  deadlineMs: number = BLOCKER_READ_DEADLINE_MS,
): Promise<Map<number, BlockerRead>> {
  const out = new Map<number, BlockerRead>();
  const failed = (issue: number, why: string): void => {
    out.set(issue, READ_FAILED);
    log(`audit: could not read the comments of #${issue}: ${why}`);
  };
  let expired = false;
  let next = 0;
  const reader = async (): Promise<void> => {
    for (let c = cards[next++]; c !== undefined && !expired; c = cards[next++]) {
      try {
        const last = await lastComment(c.issueNumber);
        // an answer after the deadline is dropped: the card is already marked unread
        if (expired) return;
        const body = last?.body.trimStart() ?? "";
        out.set(c.issueNumber, body.startsWith(BLOCKED_COMMENT_PREFIX) ? body : null);
      } catch (e) {
        if (expired) return;
        failed(c.issueNumber, e instanceof Error ? e.message : String(e));
      }
    }
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(Array.from({ length: BLOCKER_READS_AT_ONCE }, reader)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, deadlineMs);
    }),
  ]);
  clearTimeout(timer);
  expired = true;
  for (const c of cards) {
    if (!out.has(c.issueNumber)) failed(c.issueNumber, `not read within ${deadlineMs} ms`);
  }
  return out;
}

/** A report as the next one reads it: the verdict and each finding's problem, never its evidence again. */
const previousOf = (r: AuditReport | null, now: number) =>
  r === null
    ? null
    : {
        id: r.id,
        hoursAgo: hours(now - r.at),
        verdict: r.verdict,
        findings: r.findings.map((f) => ({
          rank: f.rank,
          area: f.area,
          ...(f.key === undefined ? {} : { key: f.key }),
          problem: f.problem,
        })),
      };

/**
 * The crew's own record, bounded for the AUDIT seat: one JSON line the brief calls data. Lists hold
 * at most AUDIT_PACK_ROWS_MAX rows, except `blocked`, which has every Blocked card; titles from the
 * board and blocker comments are outside text, wrapped as data.
 */
export function buildAuditPack(i: {
  config: CcConfig;
  store: Store;
  busy: readonly SeatBusy[];
  now: number;
  /** The AUDIT seat the pack is for: its session's repo, seats and board are what the pack shows. */
  seatId: string;
  /** Each Blocked card's latest "Blocked:" comment by issue number, read by readBlockerComments. */
  blockers?: ReadonlyMap<number, BlockerRead>;
}): string {
  const { store, busy, now } = i;
  const session = i.config.crew?.sessions.find((s) => s.seats.some((seat) => seat.id === i.seatId));
  // FLIGHT sits in one session only, yet watches every repo: a session without it borrows the real
  // FLIGHT seat for the state read, so its own repo, seats, board and PRs are not read as empty.
  const found = flightSeat(i.config);
  const watched =
    session === undefined || found === null || session.seats.some((s) => s.id === found.seat.id)
      ? session
      : { ...session, seats: [found.seat, ...session.seats] };
  // Only that session is visible to the state and spend reads below, so a second repo's auditor
  // never sees the first one's seats, board or PRs.
  const config: CcConfig = {
    ...i.config,
    crew:
      i.config.crew === undefined
        ? undefined
        : { ...i.config.crew, sessions: watched ? [watched] : [] },
  } as CcConfig;
  const repoId = session?.repoId ?? "";
  const state = flightState({ config, store, busy, now });
  // Every open ticket on the board, its own read: FLIGHT's list keeps only the ones it may start,
  // so Blocked, In review and tickets waiting on the operator would never reach Audit.
  const openCards = repoId === "" ? [] : store.board(repoId).filter((b) => !b.closed);
  const byColumn: Record<string, number> = {};
  for (const b of openCards) {
    const column = hudColumnOf(b);
    byColumn[column] = (byColumn[column] ?? 0) + 1;
  }
  const buildSeats = state.seats.filter((s) => s.loop === "build");
  const since = now - PACK_WINDOW_DAYS * DAY_MS;
  const counts = repoId === "" ? null : wasteCounts(config, store, repoId, "", since, now);
  const waste = wasteReport(config, store, now, repoId);
  const rows: FlightPrFlowRow[] = state.prFlow?.rows ?? [];
  const flightId = found?.seat.id;
  const flightStarts = store.waste
    .runsSince(now - DAY_MS)
    .filter((r) => r.agentId === flightId).length;
  const review = store.reviewPackFor(repoId, since, now);
  const seatIds = new Set(session?.seats.map((x) => x.id) ?? []);
  // The same decision more than once (subject, kind and text): the ones that may have gone round in
  // circles. The subject alone is not enough: every message to a seat shares one.
  const bySame = new Map<string, { about: string; kind: string; count: number }>();
  for (const d of store.flightDecisions(since, 500)) {
    // only this session's FLIGHT, or a decision about a ticket of this repo
    if (!(d.seatId != null && seatIds.has(d.seatId)) && !(d.ref ?? "").startsWith(`${repoId}#`))
      continue;
    const key = JSON.stringify([d.about, d.kind, d.decision]);
    const row = bySame.get(key) ?? { about: d.about, kind: d.kind, count: 0 };
    row.count += 1;
    bySame.set(key, row);
  }
  const repeatedDecisions = [...bySame.values()]
    .filter((r) => r.count >= 2)
    .sort((a, b) => b.count - a.count)
    .map((r) => ({ about: wrapExternalText(r.about), kind: r.kind, count: r.count }));
  return JSON.stringify({
    at: now,
    repo: state.repo,
    flightMissing: found === null,
    // The role prompts are Mission Control's: only its own checkout has `roles/`.
    rolePrompts:
      i.config.hubRepo === undefined || repoId === i.config.hubRepo
        ? { applicable: true, dir: "roles" }
        : {
            applicable: false,
            why: "the role prompts live in Mission Control's checkout, not this repo's: skip the Prompts and models lens and report nothing about it",
          },
    seats: top(
      state.seats.map((s) => ({
        id: s.id,
        role: s.role,
        loop: s.loop,
        state: s.state,
        free: s.free,
        ticket: s.ticket,
        idleMin: s.idleMin,
        stalled: s.stalled,
        atStop: s.atStop,
        paused: s.pause !== null,
        stopped: s.stop !== null,
        openQuestion: s.openQuestion,
      })),
    ),
    buildSeats: {
      configured: buildSeats.length,
      running: buildSeats.filter((s) => !s.free).length,
      idle: buildSeats.filter((s) => s.free).length,
    },
    board: { open: openCards.length, byColumn, startable: state.tickets.length },
    // why each Blocked card waits: its latest "Blocked:" comment, outside text
    // every one: the board count and this list agree, however many there are
    blocked: blockedCardsOf(store, repoId).map((b) => {
      // a card the read never covered is unread, not blocker-less
      const read = i.blockers?.has(b.issueNumber)
        ? (i.blockers.get(b.issueNumber) as BlockerRead)
        : READ_FAILED;
      return {
        ticket: b.issueNumber,
        title: wrapExternalText(b.title),
        blocker:
          read === READ_FAILED
            ? BLOCKER_UNAVAILABLE
            : read === null
              ? NO_BLOCKER
              : // by code points, so the cut never splits one
                wrapExternalText(Array.from(read).slice(0, BLOCKER_CHARS_MAX).join("")),
      };
    }),
    prs: top(
      rows
        .slice()
        .sort((a, b) => a.stageSince - b.stageSince)
        .map((p) => ({
          pr: p.pr,
          ticket: p.ticket,
          title: wrapExternalText(p.title),
          stage: p.stage,
          stageHours: hours(now - p.stageSince),
          openHours: hours(now - p.openSince),
          owner: p.owner,
          ownerKind: p.ownerKind ?? null,
          waitsOn: p.waitsOn.slice(0, 5),
          lastAction: p.lastAction,
        })),
    ),
    questions: top(
      state.questions.map((q) => ({
        id: q.id,
        seat: q.seat,
        ticket: q.ticket,
        ageMin: q.ageMin,
      })),
    ),
    flow:
      counts === null
        ? null
        : {
            days: PACK_WINDOW_DAYS,
            ticketsOpened: counts.ticketsOpened,
            ticketsClosed: counts.ticketsClosed,
            runsPerTicket: counts.runsPerTicket,
            reviewRounds: counts.reviewRounds,
            idleSeatHours: Math.round(counts.idleSeatHours * 10) / 10,
          },
    flightStarts24h: flightStarts,
    spend: waste.spend.map(spendRow),
    review7d: {
      rounds: top(review.rounds),
      late: top(review.late),
      specFailed: review.specFailed,
      scopeFindings: review.scopeFindings,
      superseded: review.superseded,
      failed: review.failed,
    },
    flightRepeatedDecisions7d: top(repeatedDecisions),
    // every configured repo, not only this session's: a repo without an AUDIT seat is seen here
    ci7d: ciWeek(
      store,
      i.config.repos.map((r) => r.id),
      since,
    ),
    // the tickets the hub filed for repeated findings, held under the repo each key names; the issue
    // is on filedOn's GitHub (the hub repo): the next report says whether each measure moved
    tickets: i.config.repos.flatMap((r) =>
      store
        .auditTickets(r.id)
        .filter((t) => t.state === "open")
        .map((t) => ({
          repo: r.id,
          key: t.key,
          issue: t.issue,
          filedOn: t.filedRepo,
          hoursOpen: hours(now - t.openedAt),
        })),
    ),
    previous: previousOf(repoId === "" ? null : store.latestAuditReport(repoId), now),
  });
}

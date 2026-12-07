import { fillLoopText, RATE_LIMIT_RETRY_MS } from "./loop-shared.ts";

export { fillLoopText, RATE_LIMIT_RETRY_MS } from "./loop-shared.ts";

/** The first loop's texts: what a seat is told when `mc report_evidence` is taken or refused. */
import { clockHm } from "./hud.ts";
import { COMMIT_PATHS_NAMED, noteIsPartOf, REFERENCE_ADVICE } from "./mcp.ts";
import type { MoveColumn } from "./repos.ts";
import {
  carriedFrom,
  failedAttempts,
  fixesSent,
  fixKey,
  fixText,
  headMovedNoteKey,
  headMovedText,
  type LoopReviewFacts,
  nextAttempt,
  REVIEW_ATTEMPTS,
  REVIEW_ROUNDS,
  REVIEW_STATUS_CONTEXT,
  readyHardRuleNoteKey,
  readyHardRuleText,
  readyNoteKey,
  readyRuledText,
  readyText,
  readyWaivedText,
  reviewFailedParkText,
  reviewFor,
  reviewParkText,
} from "./review.ts";
import { FLIGHT_FLOOR_ENFORCING_PATHS, FLIGHT_FLOOR_PATHS } from "./rule-paths.ts";
import { globMatches } from "./runtime.ts";
import type { SeatState } from "./runtime-model.ts";
import type { MergeStep, PrCheck, PullRequestView, RunHold, RunLoop } from "./types.ts";
import type { TicketView } from "./views.ts";

/** What a PR head's checks say about CI, with the names behind it. */
export interface CiVerdict {
  ci: PullRequestView["ci"];
  failing: string[];
  pending: string[];
  missing: string[];
}

const CHECK_RANK: Record<PrCheck["state"], number> = { passing: 0, pending: 1, failing: 2 };

function worstStates(checks: readonly PrCheck[]): Map<string, PrCheck["state"]> {
  const worst = new Map<string, PrCheck["state"]>();
  for (const c of checks) {
    const seen = worst.get(c.name);
    if (seen === undefined || CHECK_RANK[c.state] > CHECK_RANK[seen]) worst.set(c.name, c.state);
  }
  return worst;
}

/** The worst state of the checks with this name; null when there are none. */
export function checkState(checks: readonly PrCheck[], name: string): PrCheck["state"] | null {
  return worstStates(checks).get(name) ?? null;
}

/**
 * The CI verdict of a head's checks. `mc/review` is left out. With `required` set only those names
 * decide pending and missing (one not reported is missing), but a failing check of any name fails
 * CI; else every name decides.
 */
export function ciVerdict(checks: readonly PrCheck[], required: readonly string[]): CiVerdict {
  const worst = worstStates(checks.filter((c) => c.name !== REVIEW_STATUS_CONTEXT));
  if (worst.size === 0) return { ci: null, failing: [], pending: [], missing: [] };
  const judged = required.length > 0 ? [...new Set(required)] : [...worst.keys()];
  const failing = [...worst.keys()].filter((n) => worst.get(n) === "failing");
  const pending = judged.filter((n) => worst.get(n) === "pending");
  const missing = judged.filter((n) => !worst.has(n));
  const ci =
    failing.length > 0
      ? "failing"
      : pending.length > 0 || missing.length > 0
        ? "pending"
        : "passing";
  return { ci, failing, pending, missing };
}

/** The run has no loop state: Mission Control is not driving it. */
export const EVIDENCE_NO_LOOP =
  "Not recorded: Mission Control is not driving this run, so there is no one to report to.";
/** The run's loop is parked, waiting on the operator. */
export const EVIDENCE_PARKED =
  "Not recorded: this run is parked and waiting on the operator; Mission Control will message you when it resumes.";
/** Parks a new committed report can clear without weakening an operator or budget hold. */
export const EVIDENCE_UNPARK_KINDS = ["review"] as const;

/** Whether a report of newly committed work is allowed to resume this park. */
export function evidenceCanUnpark(hold: RunLoop["hold"]): hold is RunHold & { kind: string } {
  return (
    hold != null &&
    hold.kind !== null &&
    !hold.ended &&
    (EVIDENCE_UNPARK_KINDS as readonly string[]).includes(hold.kind)
  );
}

/** A hold with no park: only the worktree the run kept; null when nothing is left to hold. */
const keptOnly = (hold: RunHold | null | undefined): RunHold | null =>
  hold?.worktree
    ? {
        kind: null,
        reason: null,
        ended: false,
        worktree: hold.worktree,
        wake: hold.wake,
        ...(hold.ask !== undefined ? { ask: hold.ask } : {}),
      }
    : null;

/** Park the run, keeping any worktree it has left on. */
export function parkHold(
  hold: RunHold | null | undefined,
  kind: string,
  reason: string,
  ended: boolean,
): RunHold {
  return {
    kind,
    reason,
    ended,
    worktree: hold?.worktree ?? null,
    wake: hold?.wake ?? false,
    ...(hold?.ask !== undefined ? { ask: hold.ask } : {}),
  };
}

/** Lift the park; a run off its seat stays off it. */
export function liftPark(hold: RunHold | null | undefined): RunHold | null {
  return keptOnly(hold);
}

/** The run leaves its seat, keeping `worktree`; any park it is under stays. */
export function leaveSeat(
  hold: RunHold | null | undefined,
  worktree: string,
  wake: boolean,
  ask?: number,
): RunHold {
  return {
    kind: hold?.kind ?? null,
    reason: hold?.reason ?? null,
    ended: hold?.ended ?? false,
    worktree,
    wake,
    ...(ask !== undefined ? { ask } : {}),
  };
}

/** The run is back on its seat; any park it is under stays. */
export function rejoinSeat(hold: RunHold | null | undefined): RunHold | null {
  if (!hold || hold.kind === null) return null;
  return { kind: hold.kind, reason: hold.reason, ended: hold.ended, worktree: null, wake: false };
}
/** The last push is in CI. */
export const EVIDENCE_IN_CI =
  "CI is running on your last push; Mission Control will message you the result.";
/** The worktree holds changes no commit has. */
export const evidenceUncommittedText = (paths: readonly string[]): string =>
  `Not recorded: uncommitted changes in ${pathsText(paths)}. Commit them with mc commit, then report again.`;
/** The first COMMIT_PATHS_NAMED paths, comma-separated, then "and {n} more". */
export const pathsText = (paths: readonly string[]): string => {
  const shown = paths.slice(0, COMMIT_PATHS_NAMED).join(", ");
  const more =
    paths.length > COMMIT_PATHS_NAMED ? ` and ${paths.length - COMMIT_PATHS_NAMED} more` : "";
  return `${shown}${more}`;
};
/** No commit since the last report, or the newest commit is the one CI failed on. */
export const EVIDENCE_NO_COMMIT =
  "Not recorded: there is no new commit since your last report (or CI already failed on your newest one). Commit your change with mc commit, then report again. A note that starts with Ruling: needs no commit.";
/** A held head cannot return to review until its author makes the requested change. */
export const evidenceFlightHoldText = (reason: string): string =>
  `Not recorded: FLIGHT holds this PR: ${reason}. Make a new commit that addresses this, then report evidence again.`;
/** The note would notify or reference something on GitHub, or holds a secret (`what` says which). */
export const evidenceTextText = (what: string): string =>
  `Not recorded: the note is posted to GitHub and must not notify anyone, reference another item or hold a secret (${what}); reword it, then report again. ${REFERENCE_ADVICE}`;
/** The note is stored. */
export const EVIDENCE_RECORDED =
  "Recorded. Mission Control is pushing and will message you when CI has run.";
/** A note starting with this reports a ruling, not a change: it needs no new commit. */
export const EVIDENCE_RULING_PREFIX = "Ruling:";

/** A failed CI run is retried this many times before the run parks. */
export const CI_TRIES = 3;
/** The push or PR is refused this many times before the run parks. */
export const REFUSAL_TRIES = 3;
/** The push, the PR or the first CI report is waited for this long. */
export const NO_CI_AFTER_MS = 10 * 60_000;
/** The park kind of a push or PR that has not shown up on GitHub; the engine lifts it once it does. */
export const STUCK_PARK = "stuck";
/** Pending CI is waited for at least this long before its author is woken. */
export const CI_STUCK_MIN_MS = 30 * 60_000;
/** How long a head's CI may stay pending: twice the repo's median CI time, at least the floor. */
export const ciStuckLimitMs = (medianMs: number | null | undefined): number =>
  Math.max(CI_STUCK_MIN_MS, 2 * (medianMs ?? 0));
/** The line that wakes the author of a head whose CI hangs: once per sha. */
export const ciStuckKey = (runId: string, sha: string): string => `ci-stuck:${runId}:${sha}`;
/** FLIGHT's flag for the same head; it clears once CI stops pending. */
export const ciStuckNoteKey = (runId: string, sha: string): string =>
  `flag:${runId}:ci-stuck:${sha}`;
/** A job still running on a hung head, and the step it is in (null: gh did not say). */
export interface CiStuckStep {
  job: string;
  step: string | null;
}
const stuckWhere = (steps: readonly CiStuckStep[], checks: readonly string[]): string =>
  steps.length > 0
    ? steps.map((x) => (x.step === null ? x.job : `${x.job} at step "${x.step}"`)).join("; ")
    : checks.length > 0
      ? checks.join(", ")
      : "no check was named";
export const ciStuckText = (
  sha: string,
  waitedMin: number,
  limitMin: number,
  steps: readonly CiStuckStep[],
  checks: readonly string[],
): string =>
  `CI on ${sha.slice(0, 7)} has been pending for ${waitedMin} minutes, past this repo's limit of ${limitMin} minutes. Still running: ${stuckWhere(steps, checks)}. A hung test or step is the usual cause: find it, fix it, commit and report again. FLIGHT has been told and may re-run it instead.`;
export const ciStuckNoteText = (
  ref: string,
  call: string,
  sha: string,
  limitMin: number,
  checks: readonly string[],
): string =>
  `${ref}: CI on ${sha.slice(0, 7)} has been pending past its ${limitMin}-minute limit (${checks.length > 0 ? `still running: ${checks.join(", ")}` : "no check named"}). ${call} was woken to fix it; re-run the CI if the hang is not in the change.`;

/** The engine reconciles every looped run this often. */
export const ENGINE_TICK_MS = 60_000;
/** How long a green PR may wait without its seat recording evidence. */
export const EVIDENCE_REMIND_MS = 20 * 60_000;
/** Seats' queues are refilled to this many issues. */
export const QUEUE_DEPTH = 3;
/** A queue row taken this long ago whose run never began is given back. */
export const TAKE_STALE_MS = 5 * 60_000;
/** A CI failure's excerpt is the last this many lines of the failed log, cut to this many bytes. */
export const CI_EXCERPT_LINES = 80;
export const CI_EXCERPT_MAX = 8192;

/** The `cardFor` mark of a phase and epoch: the card move for it is done. */
export const cardMark = (phase: string, epoch: number): string => `${phase}:${epoch}`;
/** The mark's phase for a review with blocking findings: the card is back In progress. */
export const REWORK_PHASE = "rework";
/** The key of a run's blocked note for one epoch. */
export const blockedNoteKey = (runId: string, epoch: number): string => `blocked:${runId}:${epoch}`;
/** The start every park note key of `runId` shares, whatever its epoch. */
export const blockedNotePrefix = (runId: string): string => `blocked:${runId}:`;
/** The prefix of an attention item made from a hub note. */
export const NOTE_ITEM_PREFIX = "note:";
/** The start of the Needs-you item key for any park of `runId`. */
export const blockedItemPrefix = (runId: string): string =>
  `${NOTE_ITEM_PREFIX}${blockedNotePrefix(runId)}`;

/** Shared prefixes for CI activity events and parking reasons. */
export const CI_PASSED_EVENT_PREFIX = "CI passed on ";
export const CI_FAILED_EVENT_PREFIX = "CI failed on ";
export const CI_FLAKED_EVENT_PREFIX = "CI flaked on ";
export const CI_RERUN_FAILED_EVENT_PREFIX = "CI failed again on the re-run of ";
/** A CI failure owed to a seat still unsent this long after it was recorded is recovered. */
export const CI_RELAY_RECOVER_MS = 2 * 60_000;
/** A blocking review's fix line still unsent this long after the review reported is recovered. */
export const FIX_RELAY_RECOVER_MS = 30_000;
/** An attach still replaying this long, with a line owed to the seat, is finished by the hub. */
export const RELAY_ATTACH_STUCK_MS = 60_000;
/** How far back the recovery looks for the failure's event. */
export const CI_RELAY_LOOKBACK_MS = 24 * 60 * 60_000;
export const CI_PARK_FAILED_PREFIX = "CI failed ";

/** The events and re-run state for a sha that CI now shows green; a re-run of that sha was a flake. */
function ciPassed(loop: RunLoop, sha: string): { actions: LoopAction[]; rerun: RunLoop["rerun"] } {
  const flaked = loop.rerun?.sha === sha;
  const actions: LoopAction[] = [{ kind: "event", text: `${CI_PASSED_EVENT_PREFIX}${sha7(sha)}` }];
  if (flaked)
    actions.push({
      kind: "event",
      text: `${CI_FLAKED_EVENT_PREFIX}${sha7(sha)}: passed on re-run`,
    });
  return { actions, rerun: loop.rerun && flaked ? { ...loop.rerun, flaked: true } : loop.rerun };
}

/** Failure outcomes shared by Overview and the FLIGHT ledger. */
export function isCiFailureEvent(text: string): boolean {
  return (
    !text.includes("no run could be re-run") &&
    (text.startsWith(CI_FAILED_EVENT_PREFIX) ||
      text.startsWith(CI_FLAKED_EVENT_PREFIX) ||
      text.startsWith(CI_RERUN_FAILED_EVENT_PREFIX) ||
      text.startsWith(parkedEventText(CI_PARK_FAILED_PREFIX)))
  );
}

/** `{sha7}` is the first 7 characters of the failed sha; the excerpt follows. */
export const CI_FAILED_TEXT = `${CI_FAILED_EVENT_PREFIX}{sha7}. Fix it, commit, and call mc report_evidence again. If it is a flaky test that is not yours, report with a note starting "${EVIDENCE_RULING_PREFIX}" and say why; the operator will decide. The failing output:\n`;
/** The park kind of a run whose author ruled on a CI failure instead of fixing it. */
export const RULING_PARK = "ruling";
/** The park kind of a run whose ticket lists a controller check; only a recorded verdict (FLIGHT's, on a superuser repo) settles it. */
export const CONTROLLER_CHECK_PARK = "controller-check";
/** The park kind of a run whose merge FLIGHT or the controller holds; released by the same route. */
export const MERGE_HOLD_PARK = "merge-hold";
/** The park kind of a run that passed review and CI but waits for the operator's acceptance (UAT). */
export const UAT_PARK = "uat";
/** The park kind of a run whose repo's configured review-bot check never appeared on its PR. */
export const REVIEW_CHECK_MISSING_PARK = "review-check-missing";
/** The park of a run that stopped after its carry-on resumes without reporting. */
export const SILENT_PARK = "silent";
/** The park reason: the sha waiting and why the repo's `uat` rule matched. */
export const uatParkText = (sha: string, why: string): string =>
  `waiting for your acceptance on ${sha.slice(0, 7)} (${why})`;
/** Why a plain resume or message cannot lift this park. */
export const UAT_USE_ROUTE =
  "this run waits for the operator's acceptance: POST /api/prs/:repo/:n/uat";
/** The rework line for a PR the operator sent back at UAT; `note` is the operator's. */
export const uatSendBackText = (sha: string, note: string): string =>
  `The operator sent ${sha.slice(0, 7)} back at acceptance.\n\n${note}\n\nFix it, commit, and report again.`;
/** The heading a ticket's controller-check section opens with (the canonical spelling). */
export const CONTROLLER_CHECK_HEADING = "## Controller check";
/** Any heading line (also quoted or in a list) that names a controller check holds the merge. */
const CONTROLLER_CHECK_RE =
  /^ {0,3}(?:>[ \t]?)*(?:[-*+][ \t]+)?(#{1,6})[ \t]+[^\n]*?\bcontroller[ \t-]*checks?\b.*$/im;
const MAX_CHECK_REASON = 300;
/**
 * `body` with each properly closed fenced code block (``` or ~~~) blanked to spaces, the same
 * length. A fence is opened only by a line that can open one, and closed only by a bare fence of
 * the same character and at least the same length; one never closed blanks nothing.
 */
function withoutFences(body: string): string {
  const lines = body.split("\n");
  const out = [...lines];
  let open: { ch: string; len: number; from: number } | null = null;
  lines.forEach((line, i) => {
    if (open === null) {
      const m = /^ {0,3}(`{3,})[^`]*$/.exec(line) ?? /^ {0,3}(~{3,}).*$/.exec(line);
      if (m?.[1] !== undefined) open = { ch: m[1].slice(0, 1), len: m[1].length, from: i };
      return;
    }
    const m = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
    if (m?.[1]?.startsWith(open.ch) && m[1].length >= open.len) {
      for (let j = open.from; j <= i; j++) out[j] = " ".repeat(lines[j]?.length ?? 0);
      open = null;
    }
  });
  return out.join("\n");
}
/** The text of a ticket's controller-check section (up to the next heading of its level or above); null without one. */
export function controllerCheckOf(body: string | null | undefined): string | null {
  if (!body) return null;
  // an unclosed or odd fence blanks nothing, so a heading after it still holds (fail closed)
  const plain = withoutFences(body);
  const m = CONTROLLER_CHECK_RE.exec(plain);
  if (m === null) return null;
  const level = m[1]?.length ?? 2;
  const rest = plain.slice(m.index + m[0].length);
  const next = new RegExp(`^ {0,3}#{1,${level}}(?:[ \\t]|$)`, "m").exec(rest);
  const start = m.index + m[0].length;
  return body.slice(start, next === null ? undefined : start + next.index).trim();
}
/** The checklist text of a bullet line (`- x`, `* x`, `- [ ] x`), else null. */
const bulletText = (line: string): string | null =>
  /^[-*+][ \t]+(?:\[[ xX]\][ \t]+)?(.*)$/.exec(line.trim())?.[1]?.trim() ?? null;
/** A line's leading block-quote markers (`> > `). */
const QUOTE_RE = /^ {0,3}(?:>[ \t]?)*/;
const DONE_WHEN_RE = /^ {0,3}(#{1,6})[ \t]+done[ \t-]*when\b.*$/im;
const SIZE_OR_SECURITY_RE = /^ {0,3}##[ \t]+(?:size|security)\b.*$/im;
/**
 * A heading line of `level` or above opens at `from`: the offset it starts at, or the end. In a
 * quoted section (`quoted`), a heading behind block-quote markers ends it too.
 */
const sectionEnd = (plain: string, from: number, level: number, quoted = false): number => {
  const lead = quoted ? " {0,3}(?:>[ \\t]?)*" : " {0,3}";
  const next = new RegExp(`^${lead}#{1,${level}}(?:[ \\t]|$)`, "m").exec(plain.slice(from));
  return next === null ? plain.length : from + next.index;
};
/**
 * `body` with `item` added as a bullet under its controller-check section (made before `## Size`,
 * `## Security` or the end when missing), and an identical line in the done-when section removed.
 * Nothing else in the body changes. `added` and `removed` say which of the two happened.
 */
export function withControllerCheckItem(
  body: string,
  item: string,
): { body: string; added: boolean; removed: boolean } {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const want = item.trim();
  let out = body;
  let removed = false;
  const done = DONE_WHEN_RE.exec(withoutFences(out));
  if (done !== null) {
    const from = done.index + done[0].length;
    const end = sectionEnd(withoutFences(out), from, done[1]?.length ?? 2);
    // a controller-check section nested under done-when is not done-when's own text
    const nested = CONTROLLER_CHECK_RE.exec(withoutFences(out).slice(from, end));
    const to = nested === null ? end : from + nested.index;
    const blanked = withoutFences(out)
      .slice(from, to)
      .split(/(?<=\n)/);
    const kept = out
      .slice(from, to)
      .split(/(?<=\n)/)
      .filter((_line, i) => {
        // a bullet inside a code fence is example text, not a done-when item
        const same = bulletText(blanked[i] ?? "") === want;
        removed ||= same;
        return !same;
      });
    out = out.slice(0, from) + kept.join("") + out.slice(to);
  }
  const plain = withoutFences(out);
  const m = CONTROLLER_CHECK_RE.exec(plain);
  const line = `- ${want}`;
  if (m !== null) {
    const start = m.index + m[0].length;
    // a quoted heading's items are quoted too; a fenced bullet is example text, not an item
    const quote = (QUOTE_RE.exec(m[0])?.[0] ?? "").trim();
    const end = sectionEnd(plain, start, m[1]?.length ?? 2, quote !== "");
    const section = out.slice(start, end);
    if (
      plain
        .slice(start, end)
        .split("\n")
        .some((l) => bulletText(l.replace(QUOTE_RE, "")) === want)
    )
      return { body: out, added: false, removed };
    const at = start + section.trimEnd().length;
    const lead = section.trim() === "" ? `${eol}${quote}${eol}` : eol;
    const quoted = quote === "" ? line : `${quote} ${line}`;
    return { body: out.slice(0, at) + lead + quoted + out.slice(at), added: true, removed };
  }
  const block = `${CONTROLLER_CHECK_HEADING}${eol}${eol}${line}${eol}`;
  const before = SIZE_OR_SECURITY_RE.exec(plain);
  if (before !== null)
    return {
      body: `${out.slice(0, before.index)}${block}${eol}${out.slice(before.index)}`,
      added: true,
      removed,
    };
  const gap = out === "" ? "" : out.endsWith("\n") ? eol : `${eol}${eol}`;
  return { body: `${out}${gap}${block}`, added: true, removed };
}
/**
 * The controller check a read ticket carries: the section's text, "" when it has one with no text
 * or when the body was cut and the reader could not say, null for none. A ticket that cannot be
 * told holds (fail closed).
 */
export function ticketControllerCheck(
  ticket: Pick<TicketView, "body" | "bodyTruncated" | "controllerCheck">,
): string | null {
  if (ticket.controllerCheck !== undefined) return ticket.controllerCheck;
  const found = controllerCheckOf(ticket.body);
  if (found === null && ticket.bodyTruncated) return "";
  return found;
}
/** The park reason: the sha held and the ticket's controller-check text, cut to a short brief. */
export const controllerCheckParkText = (sha: string, check: string): string => {
  const text = check.replace(/\s+/g, " ").trim();
  const cut =
    text.length > MAX_CHECK_REASON ? `${text.slice(0, MAX_CHECK_REASON)}... (see ticket)` : text;
  return `controller check on ${sha.slice(0, 7)}${cut === "" ? " (see ticket)" : `: ${cut}`}`;
};
/** The park reason when the ticket could not be read to decide whether it lists a check. */
export const controllerCheckUnreadableText = (sha: string, why: string): string =>
  `controller check on ${sha.slice(0, 7)}: ticket could not be read: ${why}`;
/** Why a plain resume or message cannot lift this park. */
export const CONTROLLER_CHECK_USE_ROUTE =
  "this run waits for a recorded check: POST /api/runs/:id/controller-check";
/** The park reason of a held merge: who holds it and why. */
export const mergeHoldParkText = (by: string, reason: string): string =>
  `merge held by ${by}: ${reason}`;
/** Why a plain resume or message cannot lift this park. */
export const MERGE_HOLD_USE_ROUTE =
  "this run's merge is held: release the hold with POST /api/runs/:id/merge-hold";
/** The rework line for a failed controller check; `note` is the controller's. */
export const controllerCheckFailText = (sha: string, note: string | undefined): string =>
  `The controller's check failed on ${sha.slice(0, 7)}.${note ? `\n\n${note}` : ""} Fix it, commit, and report again.`;
/** The key of the line sent when FLIGHT's re-run of the failed jobs on `sha` failed too. */
export const rerunFailedKey = (runId: string, sha: string): string => `rerun:${runId}:${sha}`;
/** `{sha7}` is the first 7 characters of the failed sha; the excerpt of the re-run's failure follows. */
export const CI_RERUN_FAILED_TEXT = `CI failed again on {sha7} when FLIGHT re-ran it, so your ruling was not accepted. Fix it, commit, and report again. The failing output:\n`;
export const NO_NEW_COMMIT_TEXT = `No new commit since CI failed on {sha7}. Fix it and commit first, then report; or report with a note starting "${EVIDENCE_RULING_PREFIX}" if the failure is not yours.`;
/** How a failed merge step is named in the park reason; the server parks it with kind `merge-step`. */
export const MERGE_STEP_WORDS = {
  ready: "mark ready",
  merge: "merge",
  close: "close the issue",
  "delete-remote": "delete the remote branch",
} as const satisfies Partial<Record<MergeStep, string>>;
/** The blocked note for a merged run's local branch that could not be deleted. */
export const cleanupBranchNoteKey = (runId: string): string => `cleanup-branch:${runId}`;
/** A housekeeping note (a branch or a worktree that could not be removed): the controller's. */
export const isCleanupNoteKey = (key: string): boolean =>
  key.startsWith("cleanup-") || key.startsWith("cleanup:");
const FNV_64_OFFSET = 0xcbf29ce484222325n;
const FNV_64_PRIME = 0x100000001b3n;
const FNV_64_MASK = 0xffffffffffffffffn;

/** A stable browser-safe hash for a set of hard-rule files, regardless of order or duplicates. */
export const hardRulesFilesHash = (paths: readonly string[]): string => {
  let hash = FNV_64_OFFSET;
  for (const byte of new TextEncoder().encode(JSON.stringify([...new Set(paths)].sort()))) {
    hash = ((hash ^ BigInt(byte)) * FNV_64_PRIME) & FNV_64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
};
/** The flag note while a run's PR touches a particular set of hard-rule files. */
export const hardRulesFlagKey = (runId: string, paths: readonly string[]): string =>
  `flag:${runId}:hard-rules:${hardRulesFilesHash(paths)}`;
/** A run id may itself contain colons (`guido-1:20261021T165337Z`), so only the hash is anchored. */
export const isHardRulesFlagKey = (key: string): boolean =>
  /^flag:.+:hard-rules:(?:[0-9a-f]{16}|[0-9a-f]{40}(?:[0-9a-f]{24})?)$/.test(key);
/** The flag note for a CI failure that passed on its one re-run, per sha. */
export const flakeNoteKey = (runId: string, sha: string): string => `flake:${runId}:${sha}`;
/** A flake record is the controller's to follow up. */
export const isFlakeNoteKey = (key: string): boolean => key.startsWith("flake:");
/** The engine's own flag for a green head left without evidence; the planner leaves it alone. */
export const evidenceNoteKey = (runId: string, sha: string): string => `evidence:${runId}:${sha}`;
export const isEvidenceNoteKey = (key: string): boolean => key.startsWith("evidence:");
export const flakeText = (ref: string, sha: string, runs: { id: number; name: string }[]): string =>
  `${ref}: CI failed on ${sha.slice(0, 7)} and passed on re-run (a flake): ${
    runs.length === 0 ? "run not read" : runs.map((r) => `${r.name} run ${r.id}`).join(", ")
  }`;
/** The flag note when a merged PR's remote branch cannot be deleted for want of a sha to lease on. */
export const noShaDeleteNoteKey = (runId: string): string => `flag:${runId}:no-sha-delete`;
export const noShaDeleteText = (ref: string): string =>
  `${ref}: merged, but the remote branch could not be deleted (no sha to lease on); the operator can delete it`;
/** The Activity rows of the merge steps. */
const prRef = (pr: number | null): string => (pr === null ? "the PR" : `PR #${pr}`);
export const readyMarkedText = (pr: number | null): string => `marked ${prRef(pr)} ready`;
export const mergedText = (pr: number | null): string => `merged ${prRef(pr)} (merge commit)`;
export const closedIssueText = (issue: number): string => `closed #${issue}`;
export const leftOpenText = (issue: number): string =>
  `left #${issue} open: the PR is part of the ticket`;

/**
 * Whether a merged PR's body is a stage of ticket `issue` and never closes that ticket. The stage
 * markers are shared with PR drafting; a bare `#N` is this repo's, and `owner/name#N` must name it.
 */
export function prIsPartOf(body: string, repo: string, issue: number): boolean {
  const mine = (words: string): boolean =>
    [
      ...body.matchAll(
        new RegExp(`\\b(?:${words})\\b:?\\s+(?:([\\w.-]+/[\\w.-]+))?#${issue}(?!\\d)`, "gi"),
      ),
    ].some((m) => m[1] === undefined || m[1].toLowerCase() === repo.toLowerCase());
  return noteIsPartOf(body, issue, repo) && !mine("close[sd]?|fix(?:e[sd])?|resolve[sd]?");
}
export const deletedRemoteText = (branch: string): string => `deleted origin's ${branch}`;
export const deletedLocalText = (branch: string): string => `deleted the local branch ${branch}`;
export const localNotDeletedText = (branch: string, why: string): string =>
  `could not delete the local branch ${branch}: ${why}`;
export const mergeStepFailedText = (step: string, why: string): string => `${step} failed: ${why}`;
/** The gate parks a run for these; the reason says which. */
export const gateStrayParkText = (call: string, paths: readonly string[]): string =>
  `changes outside ${call}'s area: ${paths.join(", ")}`;
export const GATE_FOREIGN_COMMITS_PARK = "commits on the branch that Mission Control did not make";
/** The line a conflicted merge of main sends the seat, keyed so it goes once per main sha. */
export const conflictKey = (runId: string, mainSha: string): string =>
  `conflict:${runId}:${mainSha}`;
export const conflictText = (files: readonly string[]): string =>
  `Merging main into your branch conflicted in: ${files.join(", ")}. Resolve the conflict markers in those files, keeping what both sides meant, then call mc commit and mc report_evidence.`;
/** The line a PR that conflicts with main sends its seat, keyed so it goes once per pushed sha. */
export const mergeMainKey = (runId: string, sha: string): string => `merge-main:${runId}:${sha}`;
export const MERGE_MAIN_TEXT =
  "Your PR conflicts with main. Call mc sync_main to merge main into your branch, resolve any conflicts it names, then call mc commit and mc report_evidence.";
/** A Comms pointer to a conflict list delivered directly to the author seat. */
export const conflictCommsText = (files: readonly string[]): string =>
  `Merging main conflicted in ${files.length} files; the list was sent to the seat.`;
/** The Activity rows for merging main into a run's branch. */
export const mergedMainText = (mainSha: string): string =>
  `merged main ${mainSha.slice(0, 7)} into the branch`;
export const reviewCarriedText = (from: string, to: string): string =>
  `review of ${from.slice(0, 7)} carried to ${to.slice(0, 7)} (main merged, PR diff unchanged)`;
/** The line a seat gets once the hub has moved its worktree onto a head someone pushed on top. */
export const branchMovedText = (sha: string, n: number): string =>
  `Your branch moved to ${sha.slice(0, 7)} (${n} ${n === 1 ? "commit" : "commits"} pushed on top); files may have changed, re-read before editing.`;
export const mainConflictText = (mainSha: string, n: number): string =>
  `merging main ${mainSha.slice(0, 7)} conflicted in ${n} ${n === 1 ? "file" : "files"}`;
/** The Activity row for a park. */
export const parkedEventText = (reason: string): string => `parked: ${reason}`;
export const RESUME_TEXT =
  "Carry on with {ref}: Mission Control restarted, or your rate limit has reset. There is no turn or time limit: work until it is done or truly blocked; if blocked, name the blocker. When the work is committed, call mc report_evidence.";
/** What a resume says to a seat whose last QUIET_TURNS_BEFORE_PUSH turns each ended with no new commit. */
export const RESUME_PUSH_TEXT =
  "Push what you have and report: call mc report_evidence for {ref} now. Your last turns ended with no new commit. If you are blocked, name the blocker in the report.";
export const QUIET_TURNS_BEFORE_PUSH = 2;
/** The lines that resume a seat (a restart, a reset rate limit): a waiting message goes ahead of them. */
export const isResumeLineKey = (key: string): boolean =>
  key.startsWith("resume:") || key.startsWith("ratelimit:") || key.startsWith("rv-resume:");
const resumeText = (seat: { quietTurns: number }, ref: string): string =>
  fillLoopText(seat.quietTurns >= QUIET_TURNS_BEFORE_PUSH ? RESUME_PUSH_TEXT : RESUME_TEXT, {
    ref,
  });
export const NUDGE_TEXT =
  "Carry on with {ref}: commit and report evidence when done. There is no turn or time limit; work until it is done or truly blocked, and name the blocker if so.";
export const NUDGE_TRIES = 3;
/** What a seat whose turn ended while its hub tool call ran is told once the call has ended. */
export const TOOL_READY_TEXT =
  "Your Mission Control tool call has finished. If it was moved to the background, read its result there, then carry on with {ref}.";

/** The HUD's line for each loop phase (`loopText`). */
export const LOOP_TEXT_WORKING = "Working on {ref}";
export const LOOP_TEXT_CI = "CI on {sha7}";
/** CI with no pushed sha recorded. */
export const LOOP_TEXT_CI_REF = "CI on {ref}";
export const LOOP_TEXT_REVIEW_PR = "In review · PR #{n}";
export const LOOP_TEXT_REVIEW = "In review";
export const LOOP_TEXT_PARKED = "Blocked: {reason}";
export const LOOP_TEXT_DONE_PR = "Done · PR #{n}";
export const LOOP_TEXT_DONE = "Done";
/** `ref` of a run with no ticket. */
export const LOOP_NO_TICKET_REF = "the ticket";

/** What a crew row says about a looped run's step; `ref` is the row's ticket, or null. */
export const loopText = (ref: string | null, loop: RunLoop): string => {
  const at = ref ?? LOOP_NO_TICKET_REF;
  switch (loop.phase) {
    case "working":
      return fillLoopText(LOOP_TEXT_WORKING, { ref: at });
    case "ci":
      return loop.pushFor === null
        ? fillLoopText(LOOP_TEXT_CI_REF, { ref: at })
        : fillLoopText(LOOP_TEXT_CI, { sha7: loop.pushFor.slice(0, 7) });
    case "review":
      return loop.prNumber === null
        ? LOOP_TEXT_REVIEW
        : fillLoopText(LOOP_TEXT_REVIEW_PR, { n: String(loop.prNumber) });
    case "parked":
      return fillLoopText(LOOP_TEXT_PARKED, { reason: loop.hold?.reason ?? "" });
    case "done":
      return loop.prNumber === null
        ? LOOP_TEXT_DONE
        : fillLoopText(LOOP_TEXT_DONE_PR, { n: String(loop.prNumber) });
  }
};

/** A run's loop before anything has happened. */
export const NEW_LOOP: RunLoop = {
  awaitingFlight: null,
  phase: "working",
  reportedEvidenceId: 0,
  prNumber: null,
  pushStartedAt: null,
  pushFor: null,
  unparkedAt: null,
  ciFails: 0,
  ciFailedSha: null,
  relayedSha: null,
  transient: 0,
  lastRefusal: null,
  epoch: 0,
  budgetExtra: 0,
  hold: null,
  touches: null,
  cardFor: null,
  reviewWaivedSha: null,
  prBody: null,
};

/** A run in review leaves its seat when the session has a review seat. */
export const asideEventText = (call: string): string =>
  `in review; ${call} is free for its next ticket`;
/** A run in CI leaves its seat once its PR is open and its turn has ended. */
export const asideInCiEventText = (call: string): string =>
  `in CI; ${call} is free for its next ticket`;
/** A run still being built leaves its seat for rework due on another of the seat's PRs. */
export const asideForAnswerEventText = (call: string): string =>
  `waiting on the operator's answer; ${call} is free for its next ticket and this one comes back once answered`;
/** The line a run gets when its parked question is answered: the answer itself waits in its Comms inbox. */
export const answeredLineText =
  "The operator answered your question. The answer is in your Comms inbox: read it and carry on with the ticket.";
export const answerLineKey = (runId: string, questionId: number): string =>
  `answer:${runId}:${questionId}`;
/** The line a run gets when FLIGHT wakes it after its process ended mid-build: nothing else is queued for it. */
export const strandedWakeLineText =
  "Your session ended before you were done. Your work is still in the worktree: check where you were and carry on with the ticket.";
export const strandedWakeLineKey = (runId: string, at: number): string => `woke:${runId}:${at}`;
export const wokenEventText = (call: string): string => `back to ${call} for rework`;
export const wakeFailedText = (reason: string): string =>
  `could not go back to its seat: ${reason}`;
/** A wake that failed twice running for the same reason: the hub keeps trying, FLIGHT is told once. */
export const WAKE_STUCK_KEY_SUFFIX = ":wake-stuck";
export const wakeStuckKey = (runId: string): string => `${runId}${WAKE_STUCK_KEY_SUFFIX}`;
export const wakeStuckText = (reason: string): string =>
  `could not go back to its seat, twice running: ${reason}; the hub keeps trying`;
export const reworkFirstText = (call: string, ref: string): string =>
  `${call} has rework waiting on ${ref}; that goes first`;

/** A hub-recorded item that arrived while a seat was in a turn. */
export interface PendingSeatWork {
  key: string;
  kind: "findings" | "ci" | "message";
  at: number;
  text: string;
}

export interface PendingSeatWorkInput {
  lastTurnStartedAt: number | null;
  reviews: readonly {
    id: number;
    round: number;
    state: string;
    blocking: number;
    verdict: { spec: "pass" | "fail"; quality: "pass" | "fail" } | null;
    endedAt: number | null;
  }[];
  events: readonly { key: string; text: string; at: number }[];
  messages: readonly { key: string; from: string; at: number }[];
  woken: readonly string[];
  /** The seat id FLIGHT's messages come from, as the config names it; null when none is configured. */
  flightSeatId: string | null;
}

/**
 * Purely classifies hub records which reached a seat after its current turn began.  Callers give
 * it only records for the seat's current run; `woken` is the durable set of earlier wake causes.
 */
export function pendingSeatWork(input: PendingSeatWorkInput): PendingSeatWork[] {
  const since = input.lastTurnStartedAt;
  if (since === null) return [];
  const out: PendingSeatWork[] = [];
  for (const r of input.reviews) {
    const failed = r.verdict?.spec === "fail" || r.verdict?.quality === "fail";
    if (
      r.state === "reported" &&
      r.blocking > 0 &&
      failed &&
      r.endedAt !== null &&
      r.endedAt >= since
    )
      out.push({
        key: `review:${r.id}`,
        kind: "findings",
        at: r.endedAt,
        text: `RETRO round ${r.round} findings`,
      });
  }
  for (const e of input.events) {
    if (e.at < since || !e.text.startsWith(CI_FAILED_EVENT_PREFIX)) continue;
    const sha =
      e.text.slice(CI_FAILED_EVENT_PREFIX.length).match(/^[0-9a-f]{7,}/i)?.[0] ?? "the PR head";
    out.push({
      key: `ci:${e.key}`,
      kind: "ci",
      at: e.at,
      text: `a CI failure on ${sha.slice(0, 7)}`,
    });
  }
  for (const m of input.messages) {
    if (
      m.at >= since &&
      (m.from === "CAPCOM" || (input.flightSeatId !== null && m.from === input.flightSeatId))
    )
      out.push({
        key: `message:${m.key}`,
        kind: "message",
        at: m.at,
        text: `a message from ${m.from}`,
      });
  }
  const woken = new Set(input.woken);
  return out
    .filter((x) => !woken.has(x.key))
    .sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
}

/** The one short line that restarts an idle seat for its newly-arrived work. */
export const pendingWakeText = (
  work: readonly PendingSeatWork[],
  ref: string,
  tz: string,
): string =>
  `Waking you: ${work.map((x) => `${x.text} (${clockHm(x.at, tz)})`).join(" and ")} are waiting for ${ref}.`;
export const ticketInReviewText = (ref: string): string =>
  `${ref} is in review; it comes back to its seat when it needs rework`;
export const NOT_ASIDE = "the run is not waiting on its review";
export const seatBusyText = (call: string): string =>
  `${call} is busy (waking a run or starting one); try again in a moment`;

/** When one hub tool call ran. */
export interface HubToolSpan {
  startedAt: number;
  endedAt: number;
}

/** A run's hub tool calls: whether one is still running, and the last that ended. */
export interface HubToolActivity {
  busy: boolean;
  last: HubToolSpan | null;
}

/** Two sources of a run's tool activity as one: busy if either is, and the later call that ended. */
export const mergeToolActivity = (a: HubToolActivity, b: HubToolActivity): HubToolActivity => ({
  busy: a.busy || b.busy,
  last:
    a.last === null
      ? b.last
      : b.last === null || a.last.endedAt >= b.last.endedAt
        ? a.last
        : b.last,
});

/** One run's facts, read by the caller; `reconcile` reads no clock and does no I/O. */
export interface LoopSnapshot {
  runId: string;
  runStartedAt: number;
  loop: RunLoop;
  ticket: { ref: string; title: string; issue: number };
  now: number;
  /** The operator's IANA time zone, for the rate-limit reset time; null leaves the time out. */
  tz: string | null;
  hubStartedAt: number;
  seat: {
    call: string;
    state: SeatState;
    inTurn: boolean;
    lastTurnEndedAt: number | null;
    resumedAt: number | null;
    /** Turns in a row that ended with no new commit. */
    quietTurns: number;
    rateLimitedUntil: number | null;
    openQuestion: boolean;
    /** The seat row holds this unended run. */
    holdsRun: boolean;
    /**
     * One of the run's hub tool calls is still running (an mc call not yet answered, or a terminal
     * command the hub holds as busy): the seat is waiting on Mission Control, not stopped.
     */
    toolBusy?: boolean;
    /** The run's last hub tool call that ended, while none is in flight; null or absent: none. */
    lastTool?: HubToolSpan | null;
  };
  /** The run's session has a review seat, so the run may leave its seat in CI or review. */
  asideOk: boolean;
  /**
   * The run has an open question that waits on the operator. Its seat is not held for the answer:
   * the run is parked off the seat, which takes the next ticket, and the run comes back once answered.
   */
  operatorAsk?: boolean;
  /** The latest evidence. */
  evidence: { id: number; at: number; ruling: boolean; note?: string } | null;
  evidenceCount: number;
  /** The newest run_commits sha. */
  headCommit: string | null;
  /** From run_pushes. */
  pushed: { sha: string; at: number } | null;
  pr: {
    number: number;
    state: "open" | "merged" | "closed";
    headSha: string | null;
    ci: "passing" | "failing" | "pending" | null;
    mergeable: string | null;
    polledAt: number;
    isDraft?: boolean;
    /** The names behind `ci`; absent or empty: the texts say none. */
    checks?: {
      failing: string[];
      pending: string[];
      missing: string[];
      /** When each running check started (ms), by name; absent: queued or not known. */
      startedAt?: Record<string, number>;
      /** Which checks decided `ci`, as one phrase for the park note; absent: not said. */
      decidedBy?: string;
    };
    /** The state of `mc/review` on GitHub; null when not reported. Absent: not reported. */
    reviewStatus?: PrCheck["state"] | null;
  } | null;
  /**
   * In ci, the PR's head is a descendant of the pushed sha: someone else pushed on top of the seat's
   * push. Read by the caller only when the two differ. Absent: false.
   */
  prDescends?: boolean;
  /** The recent p90 run time (ms) of each CI job in the repo, by check name; absent: no history. */
  ciP90Ms?: Record<string, number>;
  /** The median time (ms) of the repo's last passing CI runs; null or absent: no history. */
  ciMedianMs?: number | null;
  /**
   * The id of an unread Comms message about this run's ticket that should wake its seat; the run is
   * woken for it and told to read it. Null or absent: none waits.
   */
  waitingMessage?: string | null;
  /** The repo is a `merge` workspace: the engine merges a PR that passes the gate. Absent: false. */
  autoMerge?: boolean;
  /**
   * The repo's rules set `hard_rules` themselves. Without it the gate never passes: the run stops
   * at "ready for a human". Absent: false.
   */
  hardRulesSet?: boolean;
  flightPowers?: "standard" | "superuser";
  flightHeld?: boolean;
  /**
   * A controller approved FLIGHT clearing this head past the floor paths (`CLAUDE.md`, `.github/**`):
   * FLIGHT may then clear it, and the engine merges it once it does. Absent: false.
   */
  floorApproved?: boolean;
  /** The run's profile limits: CI tries and review rounds. Absent: `CI_TRIES` and `REVIEW_ROUNDS`. */
  limits?: { tries: number; rounds: number };
  /** This repository uses its own bot for review, so unattended rework stops after three rounds. */
  repoBotReview?: boolean;
  /** The card's column from the poll. */
  card: string | null;
  /** This run's seat_lines keys, with the time each was claimed. */
  claimed: Record<string, number>;
  /** This run's uncleared note keys. */
  openNotes: string[];
  lastEngineLineAt: number | null;
  tokens: number;
  budget: number;
  /** Claude's reported spend and its template cap; null when no dollar cap applies. */
  costUsd?: number | null;
  budgetUsd?: number | null;
  ended: { reason: string } | null;
  /** null or absent: no reviewer for this run's session (7a behaviour). */
  review?: LoopReviewFacts | null;
}

/** The Needs-you kinds the loop raises as notes. */
export type LoopNoteKind = "blocked" | "flag" | "review" | "ready" | "ratelimit";

export type LoopAction =
  | { kind: "push" }
  | { kind: "open-pr" }
  | { kind: "send"; key: string; text: string }
  | { kind: "ci-excerpt"; key: string; sha: string; again?: boolean }
  /** CI on `sha` hangs past its limit: the engine reads the running jobs' steps and tells the seat. */
  | {
      kind: "ci-stuck";
      key: string;
      sha: string;
      checks: string[];
      waitedMin: number;
      limitMin: number;
    }
  | { kind: "rerun-ci"; sha: string }
  /**
   * Records the PR's head, a descendant of the push, as the run's push; the hub moves the seat's
   * worktree and the seat's next line says its branch moved. `from` is the push the head sits on:
   * the engine adopts only while that is still the run's push.
   */
  | { kind: "adopt-head"; sha: string; from: string }
  /** `mark`: the `cardFor` the move sets when it is not the phase's (rework is a state of review). */
  | { kind: "move-card"; column: MoveColumn; mark?: string }
  | { kind: "note"; key: string; noteKind: LoopNoteKind; text: string }
  | { kind: "clear-note"; key: string }
  | { kind: "end-run" }
  | { kind: "take-next" }
  /** Starts the next slice of a ticket a part-only PR left open. */
  | { kind: "continue-ticket" }
  | { kind: "event"; text: string }
  | { kind: "request-review"; sha: string; attempt: number }
  | { kind: "supersede-review"; reviewId: number }
  | { kind: "pr-body"; reviewId: number }
  | { kind: "set-aside" }
  | { kind: "wake" }
  | { kind: "update-branch"; mainSha: string }
  | { kind: "mark-ready" }
  | { kind: "merge"; sha: string }
  | { kind: "close-issue" }
  | { kind: "file-minor-issue" }
  | { kind: "delete-remote-branch"; sha: string }
  | { kind: "delete-local-branch" };

interface Step {
  loop: RunLoop;
  actions: LoopAction[];
}

const sha7 = (sha: string): string => sha.slice(0, 7);

const minutes = (ms: number): number => Math.round(ms / 60_000);

/**
 * The pushed head whose CI has stayed pending past the repo's limit, with what is still running;
 * null when there is none. The wait counts from when CI on the head was first seen pending, an
 * un-park or a re-run, the latest.
 */
function ciStuck(
  s: LoopSnapshot,
  loop: RunLoop,
): { key: string; sha: string; checks: string[]; waitedMs: number; limitMs: number } | null {
  const { pushed, pr } = s;
  if (
    loop.phase !== "ci" ||
    s.ended !== null ||
    pushed === null ||
    pr === null ||
    pr.state !== "open" ||
    pr.ci !== "pending" ||
    pr.headSha !== pushed.sha ||
    s.headCommit !== pushed.sha ||
    loop.ciPending?.sha !== pushed.sha
  )
    return null;
  const since = Math.max(
    loop.ciPending.at,
    loop.unparkedAt ?? 0,
    loop.rerun?.sha === pushed.sha ? loop.rerun.at : 0,
  );
  const limitMs = ciStuckLimitMs(s.ciMedianMs);
  const waitedMs = s.now - since;
  if (waitedMs <= limitMs) return null;
  const checks = [...(pr.checks?.pending ?? []), ...(pr.checks?.missing ?? [])];
  return { key: ciStuckKey(s.runId, pushed.sha), sha: pushed.sha, checks, waitedMs, limitMs };
}

/** The author has not yet been told that its head's CI hangs. */
const ciStuckDue = (s: LoopSnapshot, loop: RunLoop): boolean => {
  const stuck = ciStuck(s, loop);
  return stuck !== null && !(stuck.key in s.claimed);
};

/** The line that points a run in ci or review at a message waiting for it, once per message. */
export const messageLineKey = (runId: string, messageId: string): string =>
  `message:${runId}:${messageId}`;
export const MESSAGE_WAITING_TEXT =
  "A Comms message about this ticket was waiting for you while you were off your seat. It is in your Comms inbox: read it and act on it.";

/** A message waits for a run in ci or review that its seat may not be in a turn to read. */
const messageDue = (s: LoopSnapshot, loop: RunLoop): boolean =>
  (loop.phase === "ci" || loop.phase === "review") &&
  s.ended === null &&
  s.waitingMessage != null &&
  !(messageLineKey(s.runId, s.waitingMessage) in s.claimed);

const READY = "Ready" satisfies MoveColumn;
const IN_PROGRESS = "In progress" satisfies MoveColumn;
const IN_REVIEW = "In review" satisfies MoveColumn;
const BLOCKED = "Blocked" satisfies MoveColumn;
const DONE = "Done" satisfies MoveColumn;

/** ` until HH:MM` in the operator's zone; nothing without a zone or for a time that has no clock. */
function untilText(at: number | null, tz: string | null): string {
  if (at === null || tz === null) return "";
  try {
    return ` until ${clockHm(at, tz)}`;
  } catch {
    return "";
  }
}

/**
 * A park that waits on FLIGHT, the controller or the operator, not on the seat: the seat may be
 * free while it stands. The run rejoins its seat's queue when the park is lifted.
 */
const isDecisionPark = (kind: string | null | undefined): boolean =>
  kind === CONTROLLER_CHECK_PARK ||
  kind === UAT_PARK ||
  kind === MERGE_HOLD_PARK ||
  kind === RULING_PARK ||
  kind === REVIEW_CHECK_MISSING_PARK ||
  kind === "review" ||
  kind === "review-ruling" ||
  kind === "review-failed";

/**
 * A run that cannot go on stops: it ends with the reason on its card and timeline, and its seat
 * takes the next ticket. A live park waits for later GitHub state or a decision.
 */
const park = (loop: RunLoop, kind: string, reason: string): Step =>
  isDecisionPark(kind)
    ? {
        loop: { ...loop, phase: "parked", hold: parkHold(loop.hold, kind, reason, false) },
        actions: [{ kind: "event", text: parkedEventText(reason) }],
      }
    : {
        loop: { ...loop, phase: "parked", hold: parkHold(loop.hold, kind, reason, true) },
        actions: [
          { kind: "event", text: parkedEventText(reason) },
          { kind: "end-run" },
          { kind: "take-next" },
        ],
      };

const unchanged = (loop: RunLoop): Step => ({ loop, actions: [] });

/** The budget park's reason when the run has spent its template's dollar cap, else null. */
const dollarCapReason = (s: LoopSnapshot): string | null =>
  s.budgetUsd != null && s.costUsd != null && s.costUsd >= s.budgetUsd
    ? `used $${s.costUsd.toFixed(2)} of a $${s.budgetUsd.toFixed(2)} budget`
    : null;

/** Whether a budget park's reason is the dollar cap's: Resume cannot lift it (the CLI keeps its cap). */
export const isDollarCapReason = (reason: string): boolean =>
  /^used \$[\d.]+ of a \$[\d.]+ budget$/.test(reason);

const nudgePrefix = (s: LoopSnapshot): string =>
  `nudge:${s.runId}:${s.loop.epoch}:${s.evidenceCount}`;
const nudges = (s: LoopSnapshot): number[] =>
  Object.entries(s.claimed).flatMap(([key, at]) =>
    key === nudgePrefix(s) || key.startsWith(`${nudgePrefix(s)}:`) ? [at] : [],
  );
const toolReadyPrefix = (runId: string): string => `toolready:${runId}:`;
const toolReadyKey = (runId: string, endedAt: number): string =>
  `${toolReadyPrefix(runId)}${endedAt}`;
/**
 * When the run's last long hub tool call ended: one the seat's turn ended while it ran (Claude Code
 * moved it to the background). A short call that ended inside the seat's own turn is not counted.
 */
const longToolEndedAt = (s: LoopSnapshot): number | null => {
  const ends = Object.keys(s.claimed).flatMap((key) =>
    key.startsWith(toolReadyPrefix(s.runId))
      ? [Number(key.slice(toolReadyPrefix(s.runId).length))]
      : [],
  );
  const tool = s.seat.lastTool ?? null;
  const turnEnded = s.seat.lastTurnEndedAt;
  if (
    tool !== null &&
    turnEnded !== null &&
    turnEnded >= tool.startedAt &&
    turnEnded < tool.endedAt
  ) {
    ends.push(tool.endedAt);
  }
  const known = ends.filter(Number.isFinite);
  return known.length === 0 ? null : Math.max(...known);
};
/** The nudges that count toward the silent park: those sent since the run's last long hub tool call ended. */
const countedNudges = (s: LoopSnapshot): number[] => {
  const from = longToolEndedAt(s);
  return from === null ? nudges(s) : nudges(s).filter((at) => at > from);
};
const nudgeKey = (s: LoopSnapshot): string => `${nudgePrefix(s)}:${nudges(s).length + 1}`;

/** Working, or in review with a fix committed but not yet reported: the seat owes a report. */
const owesReport = (s: LoopSnapshot): boolean => {
  if (s.loop.phase === "working") return true;
  if (s.loop.phase !== "review") return false;
  if (s.headCommit !== (s.pushed?.sha ?? null)) return true;
  // the fix line for the current review was sent: the author owes a report
  const rv = reviewView(s, s.loop);
  return rv.blocked && rv.cur !== null && fixKey(s.runId, s.loop.epoch, rv.cur.id) in s.claimed;
};

/** What the review facts say about the pushed sha under `loop`; `on`: a review decides this pass. */
function reviewView(s: LoopSnapshot, loop: RunLoop) {
  const R = s.review ?? null;
  const P = s.pushed?.sha ?? null;
  const from = P !== null ? carriedFrom(loop.carry, loop.reviewWaivedSha, P) : null;
  const cur = R !== null && P !== null ? reviewFor(R.rows, loop.epoch, P, from) : null;
  const waived = P !== null && (loop.reviewWaivedSha ?? null) === P;
  const on =
    R !== null &&
    P !== null &&
    loop.phase === "review" &&
    s.ended === null &&
    s.pr?.state === "open" &&
    s.pr.headSha === P &&
    !waived;
  const blocked = cur !== null && cur.state === "reported" && cur.blocking > 0;
  return { R, P, from, cur, waived, on, blocked };
}

/** A repository bot cannot review a draft, so green CI releases it before the bot's verdict. */
export function repoBotReadySha(s: LoopSnapshot, loop: RunLoop): string | null {
  const P = s.pushed?.sha ?? null;
  return s.repoBotReview &&
    s.autoMerge === true &&
    P !== null &&
    loop.phase === "review" &&
    s.ended === null &&
    s.pr?.state === "open" &&
    s.pr.headSha === P &&
    s.headCommit === P &&
    s.pr.ci === "passing"
    ? P
    : null;
}

/** Floors 2 and 7, with unreadable rules held for the operator. */
export function flightFloorBlocked(loop: Pick<RunLoop, "touches" | "gate">): boolean {
  return (
    loop.touches?.paths.some(
      (p) =>
        FLIGHT_FLOOR_PATHS.some((g) => globMatches(g, p, true)) &&
        !(p.toLowerCase() === "claude.md" && loop.gate?.missionControlChanged === false),
    ) ?? true
  );
}

/**
 * The merge gate's facts for the pushed sha in a `merge` workspace. `on`: the review, CI and head
 * facts hold, so the engine's reads (`gate`, `touches`) decide; each is null when missing or for
 * another sha.
 */
export function gateView(s: LoopSnapshot, loop: RunLoop) {
  const rv = reviewView(s, loop);
  const P = rv.P;
  const on =
    s.autoMerge === true &&
    rv.R !== null &&
    P !== null &&
    loop.phase === "review" &&
    s.ended === null &&
    s.pr?.state === "open" &&
    s.pr.headSha === P &&
    s.headCommit === P &&
    s.pr.ci === "passing" &&
    s.pr.reviewStatus === "passing" &&
    ((s.flightPowers === "superuser" && rv.waived) ||
      (loop.ciFailedSha !== P &&
        !rv.waived &&
        rv.cur !== null &&
        rv.cur.state === "reported" &&
        rv.cur.blocking === 0));
  const touches = P !== null && loop.touches?.sha === P ? loop.touches : null;
  const gate = P !== null && loop.gate?.sha === P ? loop.gate : null;
  const elevated = s.flightPowers === "superuser";
  const cleared =
    elevated &&
    P !== null &&
    (loop.flightClearedSha === P ||
      (loop.carry?.to === P && loop.carry.from === loop.flightClearedSha));
  // On a superuser repo FLIGHT's own clearance covers every path, outside commit and stray file;
  // a standard repo keeps the floor, which only an approval for this head lifts.
  const approved = s.floorApproved === true;
  const outside = gate !== null && (gate.strays.length > 0 || !gate.hubOnly);
  const flightCall =
    touches !== null &&
    (touches.paths.length > 0 ||
      gate?.missionControlChanged === true ||
      outside ||
      loop.adopted === true);
  const clear = elevated
    ? touches !== null && (!flightCall || cleared)
    : touches !== null &&
      (gate?.missionControlChanged !== true || approved) &&
      touches.paths.length === 0;
  const otherGates =
    on &&
    s.pr?.mergeable !== "CONFLICTING" &&
    s.hardRulesSet === true &&
    gate !== null &&
    (elevated || (gate.hubOnly && gate.strays.length === 0)) &&
    (!elevated || (!s.flightHeld && (s.seat.state !== "stopped" || !!loop.hold?.worktree)));
  const awaiting = elevated && otherGates && flightCall && !cleared;
  const passes = otherGates && clear;
  return { on, P, touches, gate, clear, passes, awaiting };
}

/**
 * The floor and guard paths first, every one named; then the rest up to five paths in all, with the
 * count of those left out. A protected path is never folded into "and N more".
 */
const clearancePaths = (paths: readonly string[]): string => {
  const isFloor = (path: string) =>
    [...FLIGHT_FLOOR_PATHS, ...FLIGHT_FLOOR_ENFORCING_PATHS].some((g) =>
      globMatches(g, path, true),
    );
  const floor = paths.filter(isFloor);
  const rest = paths.filter((path) => !isFloor(path));
  const room = Math.max(0, 5 - floor.length);
  const named = [...floor, ...rest.slice(0, room)];
  const more = rest.length - Math.min(rest.length, room);
  return more > 0 ? `${named.join(", ")} and ${more} more` : named.join(", ");
};

/** The reason line for protected paths a merge changed. */
export const touchesReason = (paths: readonly string[]): string =>
  `touches ${clearancePaths(paths)}`;

/** Why this head needed FLIGHT's call. Empty: it did not. */
export function flightClearanceReasons(
  loop: Pick<RunLoop, "touches" | "gate"> & { adopted?: RunLoop["adopted"] },
  sha: string,
): string[] {
  const touches = loop.touches?.sha === sha ? loop.touches : null;
  const gate = loop.gate?.sha === sha ? loop.gate : null;
  const reasons: string[] = [];
  if (touches !== null && touches.paths.length > 0) reasons.push(touchesReason(touches.paths));
  const strays = (gate?.strays ?? []).filter((p) => !(touches?.paths ?? []).includes(p));
  if (strays.length > 0) reasons.push(`files outside the seat's area: ${clearancePaths(strays)}`);
  if (gate !== null && !gate.hubOnly) reasons.push("a commit from outside the run");
  if (loop.adopted === true) reasons.push("a head adopted from outside the run");
  return reasons;
}

/** The move of a merged run's card to Done, once per epoch: a later move by hand is left alone. */
function doneMove(loop: RunLoop): LoopAction[] {
  return loop.cardFor === cardMark("done", loop.epoch) ? [] : [{ kind: "move-card", column: DONE }];
}

/** The steps after a merge, in order, minus those already done. */
function afterMerge(s: LoopSnapshot): LoopAction[] {
  const done = s.loop.merging?.done ?? [];
  const todo = (step: MergeStep): boolean => !done.includes(step);
  const sha = s.loop.merging?.sha ?? s.pr?.headSha ?? s.pushed?.sha ?? null;
  const actions: LoopAction[] = [];
  if (todo("close")) actions.push({ kind: "close-issue" });
  if (todo("file-minor")) actions.push({ kind: "file-minor-issue" });
  if (todo("delete-remote")) {
    if (sha !== null) actions.push({ kind: "delete-remote-branch", sha });
    else {
      const key = noShaDeleteNoteKey(s.runId);
      if (!s.openNotes.includes(key)) {
        actions.push({ kind: "note", key, noteKind: "flag", text: noShaDeleteText(s.ticket.ref) });
      }
    }
  }
  actions.push(...doneMove(s.loop), { kind: "end-run" });
  if (todo("delete-local")) actions.push({ kind: "delete-local-branch" });
  actions.push({ kind: s.loop.leftOpen === true ? "continue-ticket" : "take-next" });
  return actions;
}

/** The state step: the first matching row of the table changes the loop. */
function stateStep(s: LoopSnapshot): Step {
  const { loop, pr, evidence, headCommit, pushed, now, seat } = s;
  const prNumber = pr?.number ?? loop.prNumber;
  const merged = pr?.state === "merged" || (loop.merging?.done ?? []).includes("merge");

  // the server parked this run after the merge: its step failed, and the operator decides
  if (loop.phase === "parked" && loop.hold?.kind === "merge-step") return unchanged(loop);
  if (merged && loop.phase !== "done") {
    const mergedSha = pr?.headSha ?? pushed?.sha ?? null;
    const merging =
      s.autoMerge === true && loop.merging == null && mergedSha !== null
        ? { sha: mergedSha, done: ["merge" as const] }
        : loop.merging;
    return {
      loop: { ...loop, phase: "done", ...(merging === undefined ? {} : { merging }) },
      actions:
        s.autoMerge === true
          ? [...afterMerge(s), { kind: "event", text: "merged" }]
          : [
              ...doneMove(loop),
              { kind: "end-run" },
              { kind: "take-next" },
              { kind: "event", text: "merged" },
            ],
    };
  }
  if (loop.phase === "done") {
    return {
      loop,
      actions:
        s.autoMerge === true
          ? afterMerge(s)
          : [...doneMove(loop), { kind: "end-run" }, { kind: "take-next" }],
    };
  }
  if (s.ended !== null && !loop.hold?.ended) {
    // the CLI stops itself at its cap: the end keeps the dollar figure the cap hit parked with
    const capReason = dollarCapReason(s);
    const stop =
      loop.hold?.kind === "budget"
        ? parkHold(loop.hold, "budget", loop.hold.reason ?? "", true)
        : capReason !== null
          ? parkHold(loop.hold, "budget", capReason, true)
          : parkHold(loop.hold, "ended", `run ended (${s.ended.reason})`, true);
    // A park that ended with blocking findings owes its card the Ready move even if the park
    // already moved it to Blocked: clear the mark so desiredStep plans it. A budget stop stays, and so
    // does a closed PR (nobody wants that work restarted).
    const reviewed = reviewView(s, loop);
    const owesReady =
      stop.kind !== "budget" && s.pr?.state === "open" && reviewed.blocked && !reviewed.waived;
    return {
      loop: { ...loop, phase: "parked", hold: stop, ...(owesReady ? { cardFor: null } : {}) },
      actions:
        capReason !== null && loop.hold?.kind !== "budget"
          ? [{ kind: "event", text: parkedEventText(capReason) }]
          : [],
    };
  }
  // a ruling on a red head is void once the seat's newer push shows green checks: back to review
  if (
    loop.phase === "parked" &&
    (loop.hold?.kind === RULING_PARK || loop.hold?.kind === "review-ruling") &&
    !loop.hold.ended &&
    loop.ciFailedSha !== null &&
    pr?.state === "open" &&
    pr.ci === "passing" &&
    pr.headSha !== null &&
    pr.headSha !== loop.ciFailedSha &&
    pushed?.sha === pr.headSha &&
    headCommit === pr.headSha
  ) {
    const lifted: RunLoop = {
      ...loop,
      phase: "review",
      hold: liftPark(loop.hold),
      ciFails: 0,
      transient: 0,
      lastRefusal: null,
      unparkedAt: now,
    };
    // a review park lifted ends FLIGHT's rework grant, as the engine's lift of one does
    if (loop.hold.kind === "review-ruling") delete lifted.flightReworkGrantEpoch;
    return {
      loop: lifted,
      actions: [
        {
          kind: "event",
          text: `CI green on ${sha7(pr.headSha)}; ruling on ${sha7(loop.ciFailedSha)} void`,
        },
      ],
    };
  }
  if (loop.phase === "parked") {
    // Old databases can still hold parks from before non-decision parks became stops. End those
    // runs here so an upgrade cannot leave a seat held by a park nothing can lift.
    if (
      loop.hold?.kind != null &&
      !loop.hold.ended &&
      !isDecisionPark(loop.hold.kind) &&
      loop.hold.kind !== "ci"
    ) {
      return {
        loop: { ...loop, hold: { ...loop.hold, ended: true } },
        actions: [{ kind: "end-run" }, { kind: "take-next" }],
      };
    }
    // a stop whose run is still live (the hub went down between saving the stop and ending the run)
    // ends it now
    return loop.hold?.ended && s.ended === null
      ? { loop, actions: [{ kind: "end-run" }, { kind: "take-next" }] }
      : unchanged(loop);
  }
  // A sha that failed CI and now shows green on GitHub is no longer the failed sha. A run can be
  // in review or working with it still recorded: a ruling park resumes straight into review, and
  // the merge step and the ruling park both read ciFailedSha, so a stale one wedged the run.
  if (
    (loop.phase === "review" || loop.phase === "working") &&
    loop.ciFailedSha !== null &&
    pushed?.sha === loop.ciFailedSha &&
    headCommit === pushed.sha &&
    pr?.state === "open" &&
    pr.headSha === pushed.sha &&
    pr.ci === "passing"
  ) {
    const passed = ciPassed(loop, pushed.sha);
    return { loop: { ...loop, ciFailedSha: null, rerun: passed.rerun }, actions: passed.actions };
  }
  if (pr?.state === "closed") {
    return park(loop, "pr-closed", `PR #${prNumber} was closed without merging`);
  }

  const rv = reviewView(s, loop);
  const reporting = loop.phase === "working" || loop.phase === "review";
  // A developer may answer a RETRO finding without changing the head.  That answer belongs to
  // RETRO, not the operator: remember which review it answers and request one fresh judgement.
  if (
    loop.phase === "review" &&
    rv.P !== null &&
    rv.cur !== null &&
    evidence !== null &&
    evidence.id > loop.reportedEvidenceId &&
    headCommit === rv.P &&
    rv.blocked &&
    !rv.waived
  ) {
    return unchanged({ ...loop, reportedEvidenceId: evidence.id, reviewReplyTo: rv.cur.id });
  }
  if (reporting && evidence !== null && evidence.id > loop.reportedEvidenceId) {
    const seen = { ...loop, reportedEvidenceId: evidence.id };
    if (headCommit !== null && headCommit === loop.ciFailedSha) {
      if (evidence.ruling) {
        return park(
          seen,
          RULING_PARK,
          `${seat.call} ruled on the CI failure on ${sha7(headCommit)} instead of fixing it; see its last report`,
        );
      }
      return unchanged({ ...seen, phase: "working" });
    }
    if (headCommit === null) {
      if (evidence.ruling) {
        return park(
          seen,
          "close-out",
          `${seat.call} reported a close-out with no commit; FLIGHT should close or reopen the ticket`,
        );
      }
      return park(
        seen,
        "nothing",
        `${seat.call} reported, but nothing was committed, so there is nothing to push`,
      );
    }
    return {
      loop: {
        ...seen,
        phase: "ci",
        pushStartedAt: now,
        pushFor: headCommit,
        transient: 0,
        lastRefusal: null,
        ...(loop.mainMerge ? { mainMerge: null } : {}),
      },
      actions: [{ kind: "event", text: "reported; pushing" }],
    };
  }

  if (rv.on && rv.R !== null && rv.P !== null && rv.cur !== null) {
    const { R, P, cur } = rv;
    const rounds = reviewRoundLimit(s, loop, P);
    if (cur.state === "failed") {
      const n = failedAttempts(R.rows, loop.epoch, P);
      if (n >= REVIEW_ATTEMPTS) {
        return park(
          loop,
          "review-failed",
          reviewFailedParkText(R.retro, P, n, cur.failure ?? "unknown"),
        );
      }
    } else if (
      rv.blocked &&
      !(fixKey(s.runId, loop.epoch, cur.id) in s.claimed) &&
      loop.reviewReplyTo !== cur.id &&
      fixesSent(s.claimed, s.runId, loop.epoch) + 1 >= rounds
    ) {
      return park(
        loop,
        "review",
        reviewParkText(
          R.retro,
          P,
          rounds,
          evidence?.note !== undefined && evidence.id === loop.reportedEvidenceId
            ? { developer: evidence.note, findings: R.findings }
            : undefined,
        ),
      );
    }
  }

  // A hard-rule touch is the operator's to merge, so the hard-rule paths it brings are not strays;
  // it does not hide foreign commits or other strays.
  const gv = gateView(s, loop);
  if (s.flightPowers !== "superuser" && gv.on && gv.touches !== null && gv.gate !== null) {
    const hard = gv.touches.paths;
    const strays = gv.gate.strays.filter((p) => !hard.includes(p));
    if (strays.length > 0) return park(loop, "gate", gateStrayParkText(seat.call, strays));
    if (!gv.gate.hubOnly) return park(loop, "gate", GATE_FOREIGN_COMMITS_PARK);
  }

  // The hub keeps trying to move the seat's worktree onto an adopted head; a seat that cannot take
  // it in the window is the operator's to look at, not left to commit onto the old head.
  const held = loop.branchMoved;
  if (held !== undefined && now - held.since > NO_CI_AFTER_MS) {
    return park(
      { ...loop, branchMoved: undefined },
      STUCK_PARK,
      `the hub could not move ${s.seat.call}'s worktree onto ${sha7(held.sha)}, the commit added on top of its push, after ${minutes(NO_CI_AFTER_MS)} minutes${held.why === undefined ? "" : ` (${held.why})`}; bring the worktree up to it before the seat commits again`,
    );
  }

  if (loop.phase === "ci") {
    // A commit made while in ci is a new push: its clock and its refusals start over.
    if (typeof loop.pushFor === "string" && loop.pushFor !== headCommit) {
      return unchanged({
        ...loop,
        pushFor: headCommit,
        pushStartedAt: now,
        transient: 0,
        lastRefusal: null,
      });
    }
    if (loop.transient >= REFUSAL_TRIES) {
      return park(loop, "refused", loop.lastRefusal ?? "the push or PR was refused");
    }
    if (pushed === null || pr === null || pushed.sha !== headCommit || pr.headSha !== pushed.sha) {
      // someone else's commit on top of the seat's push (a main merge, a doc edit): the PR head is
      // the run's push now, and the hub moves the seat's worktree onto it. The engine adopts it only
      // while the seat is idle, so a seat that stays busy past the window is parked as stuck below.
      if (
        pushed !== null &&
        pr !== null &&
        pr.state === "open" &&
        pushed.sha === headCommit &&
        pr.headSha !== null &&
        pr.headSha !== pushed.sha &&
        s.prDescends === true &&
        (!s.seat.inTurn ||
          !s.seat.holdsRun ||
          loop.pushStartedAt === null ||
          now - loop.pushStartedAt <= NO_CI_AFTER_MS)
      ) {
        return { loop, actions: [{ kind: "adopt-head", sha: pr.headSha, from: pushed.sha }] };
      }
      return unchanged(loop);
    }
    const short = sha7(pushed.sha);
    if (pr.mergeable === "CONFLICTING") {
      // a merge workspace merges main into the branch instead (see branchUpdateDue), for as long
      // as CI may stay pending
      const waitedFrom = Math.max(pushed.at, loop.unparkedAt ?? 0);
      if (s.autoMerge === true && !loop.mainMerge && now - waitedFrom <= NO_CI_AFTER_MS) {
        return unchanged(loop);
      }
      // the seat merges main itself, once per pushed sha; a seat already told, or a merge of main
      // already on the seat, is the operator's
      const key = mergeMainKey(s.runId, pushed.sha);
      if (loop.mainMerge || key in s.claimed) {
        return park(loop, "conflict", `PR #${pr.number} conflicts with main`);
      }
      return {
        loop: { ...loop, phase: "working", pendingLine: { key, text: MERGE_MAIN_TEXT } },
        actions: [
          { kind: "event", text: `PR #${pr.number} conflicts with main; the seat merges it` },
        ],
      };
    }
    if (pr.ci === "passing") {
      const passed = ciPassed(loop, pushed.sha);
      return {
        loop: {
          ...loop,
          phase: "review",
          ciFails: 0,
          // a pass makes any recorded failure stale: every reader compares it with the current head
          ciFailedSha: null,
          rerun: passed.rerun,
        },
        actions: passed.actions,
      };
    }
    if (pr.ci === "failing") {
      if (loop.ciFailedSha === pushed.sha) return unchanged({ ...loop, phase: "working" });
      if (loop.rerun?.sha !== pushed.sha) {
        // the first failure on a sha is re-run once before the seat hears of it
        return {
          loop: { ...loop, rerun: { sha: pushed.sha, at: now, runs: [] } },
          actions: [{ kind: "rerun-ci", sha: pushed.sha }],
        };
      }
      // a poll from before the re-run still shows the old failure
      if (pr.polledAt <= loop.rerun.at) return unchanged(loop);
      const failed = { ...loop, ciFails: loop.ciFails + 1, ciFailedSha: pushed.sha };
      const decided = pr.checks?.decidedBy ? `; ${pr.checks.decidedBy}` : "";
      const named = pr.checks?.failing.length
        ? ` (failing: ${pr.checks.failing.join(", ")}${decided})`
        : "";
      if (failed.ciFails >= (s.limits?.tries ?? CI_TRIES)) {
        return park(
          failed,
          "ci",
          `${CI_PARK_FAILED_PREFIX}${failed.ciFails} times; last on ${short}${named}`,
        );
      }
      return {
        loop: { ...failed, phase: "working" },
        actions: [{ kind: "event", text: `${CI_FAILED_EVENT_PREFIX}${short}${named}` }],
      };
    }
    return unchanged(loop);
  }

  // like the token park, after the report step: a cap passed on the last turn still pushes the PR
  const capReason = loop.phase === "working" ? dollarCapReason(s) : null;
  if (capReason !== null) return park(loop, "budget", capReason);
  if (loop.phase === "working" && s.tokens > s.budget + loop.budgetExtra) {
    // s.tokens is input + output tokens, as the engine supplies them (cache reads are not counted)
    return park(
      loop,
      "budget",
      `used ${s.tokens} input + output tokens of a ${s.budget + loop.budgetExtra}-token budget`,
    );
  }
  if (owesReport(s)) {
    const tried = countedNudges(s);
    const t = tried.length === 0 ? undefined : Math.max(...tried);
    if (
      tried.length >= NUDGE_TRIES &&
      t !== undefined &&
      seat.state === "idle" &&
      !seat.inTurn &&
      // a seat waiting on its own hub tool call has not stopped
      seat.toolBusy !== true &&
      !seat.openQuestion &&
      seat.lastTurnEndedAt !== null &&
      seat.lastTurnEndedAt > t
    ) {
      return park(
        loop,
        SILENT_PARK,
        `stopped after ${NUDGE_TRIES} carry-on resumes without reporting`,
      );
    }
  }
  return unchanged(loop);
}

/**
 * What a budget park asks of the operator, added to its note (the hold's own reason stays as the
 * engine matches it). A spend ceiling is the operator's to raise, so the hub never lifts it.
 */
export const budgetDecisionText = (hold: RunLoop["hold"]): string => {
  if (hold?.kind !== "budget") return "";
  return isDollarCapReason(hold.reason ?? "")
    ? ". Your decision: this run's dollar cap cannot be raised on the run itself; end the run, or start the ticket again with a higher cap"
    : ". Your decision: Resume raises the token ceiling by one more budget and the run carries on; leave it parked to stop the spend";
};

type DesiredNote = { noteKind: LoopNoteKind; text: string };

/** The note keys the loop wants open, with their kind and text. */
function desiredNotes(s: LoopSnapshot, loop: RunLoop): Map<string, DesiredNote> {
  const notes = new Map<string, DesiredNote>();
  const { ticket, runId, pushed, seat, evidence } = s;
  if (loop.rerun?.flaked === true) {
    notes.set(flakeNoteKey(runId, loop.rerun.sha), {
      noteKind: "flag",
      text: flakeText(ticket.ref, loop.rerun.sha, loop.rerun.runs),
    });
  }
  if (loop.phase === "parked") {
    notes.set(blockedNoteKey(runId, loop.epoch), {
      noteKind: "blocked",
      text:
        loop.hold?.kind === "close-out"
          ? `${ticket.ref}: ${seat.call} reported a close-out with no commit. Close or reopen the ticket.\n\n${evidence?.note ?? "No report was stored."}`
          : `${ticket.ref} parked: ${loop.hold?.reason ?? "parked"}${budgetDecisionText(loop.hold)}`,
    });
  }
  // an ended run keeps only its blocked note: the seat's rate limit belongs to its next run
  if (loop.hold?.ended) return notes;
  const stuck = ciStuck(s, loop);
  if (stuck !== null) {
    notes.set(ciStuckNoteKey(runId, stuck.sha), {
      noteKind: "flag",
      text: ciStuckNoteText(ticket.ref, seat.call, stuck.sha, minutes(stuck.limitMs), stuck.checks),
    });
  }
  const rv = reviewView(s, loop);
  if (rv.R !== null) {
    if (loop.phase === "review" && s.ended === null && rv.P !== null) {
      const n = s.pr?.number ?? loop.prNumber;
      const head = s.pr?.headSha ?? null;
      if (n !== null) {
        if (head !== null && head !== rv.P) {
          notes.set(headMovedNoteKey(runId, head), {
            noteKind: "flag",
            text: headMovedText(ticket.ref, n, head, rv.P),
          });
        } else if (rv.waived) {
          notes.set(readyNoteKey(runId, rv.P), {
            noteKind: "ready",
            text: readyWaivedText(ticket.ref, n, rv.P),
          });
        } else if (rv.cur !== null && rv.cur.state === "reported" && rv.cur.blocking === 0) {
          const gv = gateView(s, loop);
          if (!gv.on) {
            // a merge workspace's pending, failing or unreported CI is not ready; only a ruling is
            if (loop.ciFailedSha === rv.P) {
              notes.set(readyNoteKey(runId, rv.P), {
                noteKind: "ready",
                text: readyRuledText(ticket.ref, n, rv.R.retro, rv.P),
              });
            } else if (s.autoMerge !== true && s.pr?.mergeable !== "CONFLICTING") {
              notes.set(readyNoteKey(runId, rv.P), {
                noteKind: "ready",
                text: readyText(ticket.ref, n, rv.R.retro, rv.P, rv.cur.minor),
              });
            }
          } else {
            // Hard-rule files and Mission Control block changes hold it for the operator.
            const hardPaths = [
              ...new Set([
                ...(gv.touches?.paths ?? []),
                ...(gv.gate?.missionControlChanged === true ? ["CLAUDE.md"] : []),
              ]),
            ];
            const hardOnly =
              s.pr?.mergeable !== "CONFLICTING" &&
              gv.touches !== null &&
              hardPaths.length > 0 &&
              gv.gate?.hubOnly === true &&
              gv.gate.strays.every((p) => hardPaths.includes(p));
            if ((gv.awaiting || hardOnly) && gv.touches !== null) {
              notes.set(
                gv.awaiting ? readyNoteKey(runId, rv.P) : readyHardRuleNoteKey(runId, rv.P),
                {
                  noteKind: "ready",
                  text: gv.awaiting
                    ? `${ticket.ref}: PR #${n} awaiting-flight on ${rv.P}`
                    : readyHardRuleText(ticket.ref, n, hardPaths),
                },
              );
            } else if (s.hardRulesSet !== true && s.pr?.mergeable !== "CONFLICTING") {
              notes.set(readyNoteKey(runId, rv.P), {
                noteKind: "ready",
                text: readyText(ticket.ref, n, rv.R.retro, rv.P, rv.cur.minor),
              });
            }
          }
          // Other gate failures or pending reads do not produce a ready note.
        }
      }
    }
  } else if (loop.phase === "review" && pushed !== null) {
    const n = s.pr?.number ?? loop.prNumber;
    const what = n === null ? "the PR" : `PR #${n}`;
    // reached from a ruling on the sha CI failed on: CI did not pass on it
    const ruled = loop.ciFailedSha === pushed.sha;
    notes.set(`review:${runId}:${pushed.sha}`, {
      noteKind: "review",
      text: ruled
        ? `${ticket.ref}: ${what} needs your review (${seat.call} ruled on the CI failure on ${sha7(pushed.sha)} instead of fixing it)`
        : `${ticket.ref}: ${what} is ready for review (CI passed on ${sha7(pushed.sha)})`,
    });
  }
  if (loop.touches !== null && loop.touches.paths.length > 0) {
    notes.set(hardRulesFlagKey(runId, loop.touches.paths), {
      noteKind: "flag",
      text: `${ticket.ref} touches hard-rule files: ${loop.touches.paths.join(", ")}`,
    });
  }
  if (seat.state === "parked") {
    notes.set(`ratelimit:${runId}`, {
      noteKind: "ratelimit",
      text: `${seat.call} is rate-limited${untilText(seat.rateLimitedUntil, s.tz)}`,
    });
  }
  return notes;
}

/** Whether a review's blocking findings are due to the author as a fix line under `loop`. */
export function fixDue(s: LoopSnapshot, loop: RunLoop): boolean {
  const rv = reviewView(s, loop);
  return (
    rv.on &&
    rv.R !== null &&
    rv.P !== null &&
    rv.cur !== null &&
    rv.blocked &&
    // a blocking count with no stored text is never sent: the author would have nothing to fix
    rv.R.findings.length > 0 &&
    !(fixKey(s.runId, loop.epoch, rv.cur.id) in s.claimed) &&
    fixesSent(s.claimed, s.runId, loop.epoch) + 1 < reviewRoundLimit(s, loop, rv.P)
  );
}

/**
 * A FLIGHT rework grant permits exactly one more blocking RETRO outcome: on the head it was granted
 * for (`flightReworks`), or in the epoch FLIGHT's rework of a review park started
 * (`flightReworkGrantEpoch`) and after it, until a review park is lifted again, since the seat's fix
 * is a new head and a sync or CI ruling may start another epoch before it is reviewed.
 */
function reviewRoundLimit(s: LoopSnapshot, loop: RunLoop, sha: string): number {
  // FLIGHT's second review of this head always gets a fix round, whatever rework was granted before
  if (loop.flightSecondReview?.[sha]?.epoch === loop.epoch)
    return Math.max(2, s.limits?.rounds ?? REVIEW_ROUNDS);
  const granted =
    (loop.flightReworks?.[sha] ?? 0) > 0 ||
    (loop.flightReworkGrantEpoch !== undefined && loop.epoch >= loop.flightReworkGrantEpoch);
  if (granted) return 1;
  const rounds = s.limits?.rounds ?? REVIEW_ROUNDS;
  return s.repoBotReview ? Math.min(3, rounds) : rounds;
}

/** Whether the run in CI (its PR open on the pushed sha) or in review may leave its seat now. */
function asideDue(s: LoopSnapshot, loop: RunLoop): boolean {
  const { seat, pushed, pr } = s;
  return (
    s.asideOk &&
    !loop.hold?.worktree &&
    s.ended === null &&
    (loop.phase === "review" ||
      loop.phase === "ci" ||
      // the seat is free while the operator decides
      (loop.phase === "parked" && isDecisionPark(loop.hold?.kind))) &&
    seat.holdsRun &&
    seat.state === "idle" &&
    !seat.inTurn &&
    !seat.openQuestion &&
    pushed !== null &&
    s.headCommit === pushed.sha &&
    // a ruling on the failure waits on FLIGHT or the operator, not on a fix
    (loop.ciFailedSha !== pushed.sha || loop.hold?.kind === RULING_PARK) &&
    pr?.state === "open" &&
    pr.headSha === pushed.sha &&
    !fixDue(s, loop) &&
    !ciStuckDue(s, loop) &&
    !messageDue(s, loop) &&
    !owesReport({ ...s, loop })
  );
}

/** A line the engine owes the run (the answer to its parked question) goes before it leaves its seat again. */
function pendingLineDue(s: LoopSnapshot, loop: RunLoop): boolean {
  return !loop.hold?.worktree && !!loop.pendingLine && !(loop.pendingLine.key in s.claimed);
}

/** Whether the run being built leaves its seat to wait for the operator's answer, not hold the seat idle. */
function parkOnPersonDue(s: LoopSnapshot, loop: RunLoop): boolean {
  const { seat } = s;
  return (
    s.operatorAsk === true &&
    seat.openQuestion &&
    (loop.phase === "working" || loop.phase === "ci" || loop.phase === "review") &&
    !loop.hold?.worktree &&
    s.ended === null &&
    seat.holdsRun &&
    seat.state === "idle" &&
    !seat.inTurn
  );
}

/**
 * The main sha to merge into the run's branch now, or null. In a merge workspace, a run waiting at
 * its pushed sha is updated when its PR conflicts with main; its seat is between turns, or the
 * run is aside.
 */
function branchUpdateDue(s: LoopSnapshot, loop: RunLoop): string | null {
  const { seat, pr } = s;
  const P = s.pushed?.sha ?? null;
  const gate = P !== null && loop.gate?.sha === P ? loop.gate : null;
  if (
    s.autoMerge !== true ||
    s.ended !== null ||
    (loop.phase !== "review" && loop.phase !== "ci") ||
    loop.mainMerge ||
    P === null ||
    gate === null ||
    gate.containsMain ||
    s.headCommit !== P ||
    pr?.state !== "open" ||
    pr.headSha !== P ||
    fixDue(s, loop) ||
    owesReport({ ...s, loop })
  ) {
    return null;
  }
  if (!loop.hold?.worktree && !(seat.holdsRun && !seat.inTurn && seat.state === "idle"))
    return null;
  return pr.mergeable === "CONFLICTING" ? gate.mainSha : null;
}

/** The one line due this pass, if any; the first due one wins. */
function dueLine(s: LoopSnapshot, loop: RunLoop): LoopAction | null {
  const { seat, claimed, runId, ticket } = s;
  if (seat.inTurn) return null;
  const free = (key: string): boolean => !(key in claimed);
  const working = loop.phase === "working";
  const reporting = working || loop.phase === "review";

  // (in ci or review only the line that carries an answer to a parked question is ever pending)
  if (
    (working || loop.phase === "ci" || loop.phase === "review") &&
    !loop.hold?.worktree &&
    loop.pendingLine &&
    free(loop.pendingLine.key)
  ) {
    return { kind: "send", key: loop.pendingLine.key, text: loop.pendingLine.text };
  }

  if (messageDue(s, loop) && s.waitingMessage != null) {
    return {
      kind: "send",
      key: messageLineKey(runId, s.waitingMessage),
      text: MESSAGE_WAITING_TEXT,
    };
  }

  const stuck = ciStuck(s, loop);
  if (stuck !== null && free(stuck.key)) {
    return {
      kind: "ci-stuck",
      key: stuck.key,
      sha: stuck.sha,
      checks: stuck.checks,
      waitedMin: minutes(stuck.waitedMs),
      limitMin: minutes(stuck.limitMs),
    };
  }

  const rv = reviewView(s, loop);
  if (fixDue(s, loop) && rv.R !== null && rv.P !== null && rv.cur !== null) {
    return {
      kind: "send",
      key: fixKey(runId, loop.epoch, rv.cur.id),
      text: fixText({
        retro: rv.R.retro,
        sha: rv.P,
        findings: rv.R.findings,
        reportPermalink: rv.cur.reportPermalink,
        ...(s.repoBotReview ? { repoBot: true } : {}),
      }),
    };
  }

  if (working && loop.mainMerge) {
    const key = conflictKey(runId, loop.mainMerge.mainSha);
    if (free(key)) return { kind: "send", key, text: conflictText(loop.mainMerge.files) };
  }

  // FLIGHT re-ran the failed jobs on the ruled sha and they failed again: the author gets that failure
  if (
    working &&
    loop.ciFailedSha !== null &&
    loop.rulingRerun?.sha === loop.ciFailedSha &&
    loop.rulingRerun.outcome === "failed"
  ) {
    const key = rerunFailedKey(runId, loop.ciFailedSha);
    if (free(key)) return { kind: "ci-excerpt", key, sha: loop.ciFailedSha, again: true };
  }

  if (working && loop.ciFailedSha !== null && loop.relayedSha !== loop.ciFailedSha) {
    const key = `ci:${runId}:${loop.ciFailedSha}`;
    if (free(key)) return { kind: "ci-excerpt", key, sha: loop.ciFailedSha };
  }

  // A report on the failed sha, made after its excerpt reached the seat, with no commit behind it.
  if (
    working &&
    loop.ciFailedSha !== null &&
    s.headCommit === loop.ciFailedSha &&
    s.evidence !== null &&
    !s.evidence.ruling &&
    s.evidence.id === loop.reportedEvidenceId
  ) {
    const relayedAt = claimed[`ci:${runId}:${loop.ciFailedSha}`];
    const key = `nonew:${runId}:${s.evidence.id}`;
    if (relayedAt !== undefined && s.evidence.at > relayedAt && free(key)) {
      return {
        kind: "send",
        key,
        text: fillLoopText(NO_NEW_COMMIT_TEXT, { sha7: sha7(loop.ciFailedSha) }),
      };
    }
  }

  // A seat waits on its own hub tool call: no "carry on" until it ends.
  if (seat.toolBusy === true) return null;

  if (
    reporting &&
    seat.resumedAt !== null &&
    seat.resumedAt >= s.hubStartedAt &&
    (seat.lastTurnEndedAt ?? 0) < seat.resumedAt &&
    !seat.openQuestion
  ) {
    const key = `resume:${runId}:${s.hubStartedAt}`;
    // one "Carry on" is enough: a rate-limit line sent since the resume says the same
    const told = Object.entries(claimed).some(
      ([k, at]) => k.startsWith(`ratelimit:${runId}:`) && at >= (seat.resumedAt ?? 0),
    );
    if (free(key) && !told) {
      return { kind: "send", key, text: resumeText(seat, ticket.ref) };
    }
  }

  // Not while the loop is parked: the seat is waiting on the operator, not on a "carry on".
  if (
    seat.state === "parked" &&
    loop.phase !== "parked" &&
    (seat.rateLimitedUntil === null || s.now > seat.rateLimitedUntil)
  ) {
    // With no reset time the try is due one RATE_LIMIT_RETRY_MS after the last "carry on" of
    // any kind (this hub start's resume, or an earlier rate-limit line), never sooner; its key
    // names that time, so each try has its own.
    const prefix = `ratelimit:${runId}:`;
    const tries = [
      claimed[`resume:${runId}:${s.hubStartedAt}`],
      ...Object.entries(claimed).flatMap(([k, at]) => (k.startsWith(prefix) ? [at] : [])),
    ].filter((at): at is number => at !== undefined);
    const lastTry = tries.length === 0 ? null : Math.max(...tries);
    const key =
      seat.rateLimitedUntil === null
        ? `${prefix}after:${lastTry ?? 0}`
        : `${prefix}${seat.rateLimitedUntil}`;
    const waiting =
      seat.rateLimitedUntil === null && lastTry !== null && s.now - lastTry < RATE_LIMIT_RETRY_MS;
    if (free(key) && !waiting) {
      return { kind: "send", key, text: resumeText(seat, ticket.ref) };
    }
  }

  const looped = { ...s, loop };
  const tool = seat.lastTool ?? null;
  if (
    owesReport(looped) &&
    tool !== null &&
    seat.state === "idle" &&
    !seat.inTurn &&
    !seat.openQuestion &&
    seat.lastTurnEndedAt !== null &&
    // the turn ended while the call ran (Claude Code moves a long call to the background)
    seat.lastTurnEndedAt >= tool.startedAt &&
    seat.lastTurnEndedAt < tool.endedAt
  ) {
    const key = toolReadyKey(runId, tool.endedAt);
    if (free(key)) {
      return { kind: "send", key, text: fillLoopText(TOOL_READY_TEXT, { ref: ticket.ref }) };
    }
  }
  if (
    owesReport(looped) &&
    seat.state === "idle" &&
    !seat.openQuestion &&
    seat.lastTurnEndedAt !== null &&
    // a turn that ended before the report or an engine line (a resume too) is not a stop
    seat.lastTurnEndedAt > Math.max(s.runStartedAt, s.evidence?.at ?? 0, s.lastEngineLineAt ?? 0)
  ) {
    const key = nudgeKey(looped);
    if (free(key)) {
      return { kind: "send", key, text: fillLoopText(NUDGE_TEXT, { ref: ticket.ref }) };
    }
  }
  return null;
}

/** The desired-state step: the actions that make the world match the (new) loop. */
function desiredStep(s: LoopSnapshot, loop: RunLoop): LoopAction[] {
  const actions: LoopAction[] = [];
  const rv = reviewView(s, loop);
  if (rv.R !== null) {
    for (const row of rv.R.rows) {
      if (row.state !== "queued" && row.state !== "starting" && row.state !== "running") continue;
      const wanted =
        s.ended === null &&
        (loop.phase === "review" || loop.phase === "ci") &&
        row.epoch === loop.epoch &&
        (row.sha === rv.P || (rv.from !== null && row.sha === rv.from)) &&
        s.pr?.state === "open" &&
        (s.pr.headSha === null || s.pr.headSha === row.sha || s.pr.headSha === rv.P) &&
        (loop.reviewWaivedSha ?? null) !== row.sha;
      if (!wanted) actions.push({ kind: "supersede-review", reviewId: row.id });
    }
  }
  const notes = loop.phase === "done" ? new Map<string, DesiredNote>() : desiredNotes(s, loop);

  // A PR closed by someone else is no signal to write: the card stays where it is, and the agent
  // or FLIGHT decides what the closed PR means.
  const closedPark = loop.phase === "parked" && loop.hold?.kind === "pr-closed";
  if (loop.phase !== "done" && !closedPark) {
    // A review with blocking findings is rework: the card goes back In progress with its seat (In
    // review means a review is queued or running). An ended run's reviewed card goes to Ready.
    const reviewed = rv.blocked && !rv.waived;
    const rework = loop.phase === "review" && s.ended === null && reviewed;
    const column =
      loop.phase === "review"
        ? rework
          ? IN_PROGRESS
          : IN_REVIEW
        : loop.phase === "parked"
          ? loop.hold?.ended && loop.hold.kind === "ended" && s.pr?.state === "open" && reviewed
            ? READY
            : BLOCKED
          : IN_PROGRESS;
    const mark = rework ? cardMark(REWORK_PHASE, loop.epoch) : cardMark(loop.phase, loop.epoch);
    if (loop.cardFor !== mark)
      actions.push(rework ? { kind: "move-card", column, mark } : { kind: "move-card", column });
  }
  for (const [key, { noteKind, text }] of notes) {
    if (!s.openNotes.includes(key)) actions.push({ kind: "note", key, noteKind, text });
  }
  for (const key of s.openNotes) {
    // the flag for a merged PR's undeletable branch outlives the run's steps
    if (
      loop.phase === "done" &&
      (key === noShaDeleteNoteKey(s.runId) || key === cleanupBranchNoteKey(s.runId))
    ) {
      continue;
    }
    // a flake record stays for the controller to dismiss
    if (isFlakeNoteKey(key)) continue;
    // the engine raises and clears the missing-evidence flag itself
    if (isEvidenceNoteKey(key)) continue;
    if (!notes.has(key)) actions.push({ kind: "clear-note", key });
  }
  if (loop.phase === "ci") {
    if (s.headCommit !== null && s.pushed?.sha !== s.headCommit) actions.push({ kind: "push" });
    else if (s.pushed !== null && s.pr === null) actions.push({ kind: "open-pr" });
  }
  const repoBotReady = repoBotReadySha(s, loop);
  const readyDone =
    repoBotReady !== null &&
    loop.merging?.sha === repoBotReady &&
    (loop.merging.done ?? []).includes("ready");
  if (repoBotReady !== null && s.pr?.isDraft !== false && !readyDone)
    actions.push({ kind: "mark-ready" });
  if (rv.on && rv.R !== null && rv.P !== null) {
    const { R, P, cur } = rv;
    if (
      cur === null ||
      (cur.state === "failed" && failedAttempts(R.rows, loop.epoch, P) < REVIEW_ATTEMPTS) ||
      (cur.state === "reported" && cur.blocking > 0 && loop.reviewReplyTo === cur.id)
    ) {
      actions.push({ kind: "request-review", sha: P, attempt: nextAttempt(R.rows, loop.epoch, P) });
    } else if (cur.state === "reported" && cur.blocking === 0) {
      const listed = loop.prBody?.minor ?? 0;
      if (
        loop.prBody?.reviewId !== cur.id &&
        (cur.minor > 0 || listed > 0 || cur.reportPermalink)
      ) {
        actions.push({ kind: "pr-body", reviewId: cur.id });
      }
    }
  }
  const gv = gateView(s, loop);
  loop.awaitingFlight = gv.awaiting ? gv.P : null;
  if (gv.passes && gv.P !== null) {
    const done = loop.merging?.done ?? [];
    const readyDone = loop.merging?.sha === gv.P && done.includes("ready");
    if (
      s.pr?.isDraft !== false &&
      !readyDone &&
      !actions.some((action) => action.kind === "mark-ready")
    )
      actions.push({ kind: "mark-ready" });
    actions.push({ kind: "merge", sha: gv.P });
  }
  if (loop.phase !== "done") {
    // an aside run is off its seat: it comes back, or leaves it, instead of any line
    const updateSha = branchUpdateDue(s, loop);
    const line: LoopAction | null =
      loop.hold?.wake && s.ended === null
        ? { kind: "wake" }
        : updateSha !== null
          ? { kind: "update-branch", mainSha: updateSha }
          : !pendingLineDue(s, loop) && (asideDue(s, loop) || parkOnPersonDue(s, loop))
            ? { kind: "set-aside" }
            : dueLine(s, loop);
    if (line !== null) actions.push(line);
  }
  return actions;
}

/**
 * One pass of the first loop: the run's next loop state and the actions that make the world
 * match it. Anything a crashed or dropped pass left undone comes out again on the next pass.
 */
/** In ci, notes the PR head the loop sees and when it first saw it; a changed head restarts that. */
function watchHead(s: LoopSnapshot): LoopSnapshot {
  const sha = s.pr?.headSha ?? null;
  if (s.loop.phase !== "ci" || sha === null || s.loop.headSeenSha === sha) return s;
  const at = s.loop.headSeenSha === undefined ? (s.loop.pushStartedAt ?? s.now) : s.now;
  return { ...s, loop: { ...s.loop, headSeenSha: sha, headSeenAt: at } };
}

/**
 * Notes when CI on the pushed head was first seen pending, the stuck-CI clock's start. A finished
 * CI or a moved push drops it; a poll that sees no PR or no CI keeps it.
 */
function watchPending(s: LoopSnapshot): LoopSnapshot {
  const sha = s.pushed?.sha ?? null;
  const prev = s.loop.ciPending ?? null;
  const onHead = sha !== null && s.pr !== null && s.pr.headSha === sha;
  let next = prev !== null && prev.sha === sha ? prev : null;
  if (onHead && s.pr?.ci === "pending") next ??= { sha, at: s.now };
  else if (onHead && (s.pr?.ci === "passing" || s.pr?.ci === "failing")) next = null;
  if (next === prev) return s;
  return { ...s, loop: { ...s.loop, ciPending: next } };
}

export function reconcile(input: LoopSnapshot): { loop: RunLoop; actions: LoopAction[] } {
  const s = watchPending(watchHead(input));
  const step = stateStep(s);
  // a fresh loop sharing nothing with the input: the engine changes it after running the actions
  const { hold, touches, gate, merging, mainMerge, carry, rerun, rulingRerun, ciPending } =
    step.loop;
  const loop: RunLoop = {
    ...step.loop,
    hold: hold ? { ...hold } : null,
    touches: touches === null ? null : { ...touches, paths: [...touches.paths] },
    ...(gate ? { gate: { ...gate, strays: [...gate.strays] } } : {}),
    ...(merging ? { merging: { ...merging, done: [...merging.done] } } : {}),
    ...(mainMerge ? { mainMerge: { ...mainMerge, files: [...mainMerge.files] } } : {}),
    ...(carry ? { carry: { ...carry } } : {}),
    ...(ciPending ? { ciPending: { ...ciPending } } : {}),
    ...(rerun ? { rerun: { ...rerun, runs: rerun.runs.map((r) => ({ ...r })) } } : {}),
    ...(rulingRerun
      ? { rulingRerun: { ...rulingRerun, runs: rulingRerun.runs.map((r) => ({ ...r })) } }
      : {}),
  };
  // the line went (its key is claimed): it is no longer pending
  if (loop.pendingLine && loop.pendingLine.key in s.claimed) loop.pendingLine = null;
  // a merge-main line still unsent is moot once a newer push replaced the sha it was for
  if (
    loop.pendingLine?.key.startsWith(mergeMainKey(s.runId, "")) &&
    loop.pendingLine.key !== mergeMainKey(s.runId, s.pushed?.sha ?? "")
  )
    loop.pendingLine = null;
  if (loop.hold?.worktree) {
    if (s.seat.holdsRun) {
      // a restart mid set-aside or mid wake left the run on its seat
      loop.hold = rejoinSeat(loop.hold);
    } else if (s.ended === null) {
      // (a session with no review seat has no review to wait for: the run comes back)
      // (working: a conflicted merge of main, or CI failed after one, waits on the seat)
      // (a run parked on the operator's question waits for the answer, whatever else holds; once
      // it is answered the run comes back in any phase)
      const asked = loop.hold.ask !== undefined;
      const held = s.operatorAsk === true && (asked || loop.phase === "working");
      if (!held) {
        loop.hold.wake ||=
          asked ||
          (loop.phase === "parked" && !isDecisionPark(loop.hold?.kind)) ||
          loop.phase === "working" ||
          !s.asideOk ||
          fixDue(s, loop) ||
          // CI that hangs, or a message waiting, needs the seat: no CI result may ever come
          ciStuckDue(s, loop) ||
          messageDue(s, loop);
      }
    }
  }
  return { loop, actions: [...step.actions, ...desiredStep(s, loop)] };
}

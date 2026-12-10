import type { ReviewCheckState, ReviewStatus, ReviewStatusState } from "./review-model.ts";

export type { ReviewCheckState, ReviewStatus, ReviewStatusState } from "./review-model.ts";

import type { PillSpec } from "./hud-model.ts";
import { fillLoopText, RATE_LIMIT_RETRY_MS } from "./loop-shared.ts";
import type { ReviewDepth } from "./profiles-model.ts";
import type { SeatState } from "./runtime-model.ts";
import type { RunLoop } from "./types.ts";

export const REVIEW_STATES = [
  "queued",
  "starting",
  "running",
  "reported",
  "failed",
  "superseded",
] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export const FINDING_SEVERITIES = ["Critical", "Important", "Minor"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const FINDING_CATEGORIES = [
  "correctness",
  "security",
  "spec",
  "test-missing",
  "test-wrong",
  "test-stale",
  "scope",
  "style",
  "docs",
  "evidence",
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

/** RETRO's standing standards and the review step's profile checklist. */
export const REVIEW_CHECK_IDS = [
  "new-behaviour-tests",
  "typed-identifiers",
  "parameterized-sql",
  "boundary-validation",
  "authorization",
  "scope",
  "spec",
  "quality",
  "blast-radius",
  "browser",
  "design",
] as const;
export type ReviewCheckId = (typeof REVIEW_CHECK_IDS)[number];
export const REVIEW_CHECK_RESULTS = ["pass", "fail", "n-a"] as const;
export type ReviewCheckResult = (typeof REVIEW_CHECK_RESULTS)[number];

export interface ReviewCheck {
  check: ReviewCheckId;
  result: ReviewCheckResult;
  note?: string;
}

export interface ReportedTest {
  command: string;
  file?: string;
  passed: number;
  failed: number;
  skipped: number;
  duration: number;
  at?: number;
  exitCode?: number | null;
  /** Reviewer-supplied receipt, kept separate from hub-observed command completion. */
  evidence?: string;
}

export const FINDING_RESOLUTION_OUTCOMES = ["fixed", "reply-accepted", "held", "waived"] as const;
export type FindingResolutionOutcome = (typeof FINDING_RESOLUTION_OUTCOMES)[number];
export interface FindingResolution {
  findingRef: { reviewId: number; pos: number };
  outcome: FindingResolutionOutcome;
}

/** The severities the author must fix before merge. */
export const BLOCKING_SEVERITIES: readonly FindingSeverity[] = ["Critical", "Important"];

export const VERDICTS = ["pass", "fail"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** A change is small with one of these labels or sizes (CLAUDE.md, Review). */
export const LIGHT_REVIEW_LABELS: readonly string[] = ["chore", "test", "docs"];
export const LIGHT_REVIEW_SIZES: readonly string[] = ["XS", "S"];
/** These labels keep the full review whatever the size. */
export const FULL_REVIEW_LABELS: readonly string[] = ["type:feature", "bug"];

/** How closely a change is reviewed; where the rules overlap, full wins. */
export function reviewDepth(t: { labels: readonly string[]; size: string | null }): ReviewDepth {
  if (t.labels.some((l) => FULL_REVIEW_LABELS.includes(l))) return "full";
  if (t.size !== null && !LIGHT_REVIEW_SIZES.includes(t.size)) return "full";
  const small =
    t.labels.some((l) => LIGHT_REVIEW_LABELS.includes(l)) ||
    (t.size !== null && LIGHT_REVIEW_SIZES.includes(t.size));
  return small ? "light" : "full";
}

export interface ReviewVerdict {
  spec: Verdict;
  quality: Verdict;
}

export interface ReviewFinding {
  severity: FindingSeverity;
  file: string;
  /** 1-based; 0: the whole file. */
  line: number;
  summary: string;
  scenario: string;
  /** A concrete suggested change for the author. */
  fix: string;
  category?: FindingCategory;
}

export interface StoredFinding extends ReviewFinding {
  pos: number;
  state: "open" | "logged";
  /**
   * Set by the hub: a finding in round 2 or later on a file unchanged since the previous review,
   * one an earlier round could have raised.
   */
  late?: boolean;
  /** How it ended: set when a later round reports, by RETRO's resolutions or by the engine. */
  resolution?: FindingResolutionOutcome;
  /** The later review that resolved it. */
  resolvedReviewId?: number;
}

export interface ReviewRow {
  id: number;
  authorRunId: string;
  repoId: string;
  seatId: string;
  prNumber: number;
  sha: string;
  epoch: number;
  attempt: number;
  round: number;
  state: ReviewState;
  runId: string | null;
  verdict: ReviewVerdict | null;
  summary: string | null;
  blocking: number;
  minor: number;
  failure: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  /** Set when the review read the PR without installing its packages, and why. */
  installNote?: string;
  /** Why the external GitHub comment was withheld, never its matched text. */
  commentProblem?: "secret" | "named" | "notify" | "unclosed" | "length" | "unknown";
  /** Hash of the withheld rendered comment; a changed body may be checked again. */
  commentBodyHash?: string;
  /** When FLIGHT received the withheld-comment notification. */
  commentNotifiedAt?: number;
}

export type ReviewRequest = Pick<
  ReviewRow,
  "authorRunId" | "repoId" | "seatId" | "prNumber" | "sha" | "epoch" | "attempt" | "round"
> & { at: number };

export const REVIEW_FINDINGS_MAX = 50;
export const FINDING_FILE_MAX = 300;
export const FINDING_SUMMARY_MAX = 500;
export const FINDING_SCENARIO_MAX = 1000;
export const FINDING_FIX_MAX = 2000;
export const REVIEW_SUMMARY_MAX = 2000;

/** A finding's file: repo-relative, plain characters only (part of it may be posted to GitHub). */
export const FINDING_FILE = /^[A-Za-z0-9._/-]+$/;

export function findingFileOk(f: string): boolean {
  const parts = f.split("/");
  return FINDING_FILE.test(f) && !parts.includes("..") && !parts.includes("");
}

export const FINDINGS_RECORDED =
  "Recorded. Mission Control takes it from here and ends this review; stop now.";
export const FINDINGS_NOT_A_REVIEW = "Not recorded: this run is not a review.";
export const FINDINGS_ALREADY =
  "Already recorded for this review; Mission Control ends it shortly.";
export const FINDINGS_DROPPED =
  "Not recorded: this review was dropped (the PR moved on, or the author's run stopped). Stop now.";
export const FINDINGS_FAIL_NEEDS_BLOCKING =
  "Not recorded: a fail verdict needs at least one Critical or Important finding. Add the finding, or pass the verdict.";
export const FINDINGS_BLOCKING_NEEDS_FAIL =
  "Not recorded: a Critical or Important finding needs a fail verdict (spec or quality).";
export const findingFileText = (n: number): string =>
  `Not recorded: finding ${n}'s file must be a repo-relative path of letters, digits, dot, underscore, hyphen and slash, with no .. part.`;

/** The author run's Activity row once a review is recorded. */
export const reviewedEventText = (
  retro: string,
  sha: string,
  blocking: number,
  minor: number,
): string => `${retro} reviewed ${sha.slice(0, 7)}: ${blocking} blocking, ${minor} minor`;

export const FIX_TEXT_MAX = 16_000;
/** The author's notes in RETRO's brief are cut to this many characters, newest kept. */
export const REVIEW_NOTES_MAX = 12_000;
/** The most open findings from earlier heads an external review's brief lists. */
export const OLDER_FINDINGS_MAX = 20;
export const REVIEW_INPUT_DIR = ".mc-review";
export const REVIEW_DIFF_FILE = ".mc-review/pr.diff";
export const REVIEW_SINCE_FILE = ".mc-review/since-last-review.diff";
/** The diff file is cut at this many bytes. */
export const REVIEW_DIFF_MAX = 1024 * 1024;
/** git's own output cap while reading a diff. */
export const REVIEW_DIFF_MAX_BUFFER = 64 * 1024 * 1024;
export const scratchName = (seatId: string, reviewId: number): string =>
  `${seatId}-review-${reviewId}`;
/** A `scratchName` folder: its trailing number is a review id, never a ticket number. */
export const isScratchName = (name: string): boolean => /-review-\d+$/.test(name);
export const REVIEW_NOT_WANTED = "the review is no longer wanted";
export const notReviewSeatText = (call: string): string => `${call} is not a review seat`;
export const DIFF_CUT_LINE = "\n[cut at 1 MiB: read the changed files for the rest]\n";

/** Rework: a finding names one line; its class (every case of the same problem in the diff) is the fix. */
export const FIX_CLASS_TEXT =
  "Fix the whole class of each finding across the full diff, not only the cited line: for a nullable column, check every nullable column; for an aggregate, every aggregate.";
/** Where RETRO reviews, most failed rounds are a done-when line or a test the push left out. */
export const SELF_REVIEW_TEXT =
  "Before every call to mc report_evidence, which makes Mission Control push, review your full diff: each line of the ticket's ## Done when is delivered, each changed behaviour has a test, and each review finding's class is fixed across the whole diff.";
/** A repo-bot repo's bot blocks again on the next case of the same problem; push only after a self-review. */
export const REPO_BOT_SELF_REVIEW_TEXT =
  "Review the full diff against the repo review bot's own review prompt (the workflow file behind its check, under .github/workflows). Fix anything it would mark BLOCKING or WARNING. Finish this before you call mc report_evidence, because that call makes Mission Control push.";

/** RETRO's blocking findings as a numbered, implementable list for the author seat. */
export function fixText(i: {
  retro: string;
  sha: string;
  findings: readonly ReviewFinding[];
  reportPermalink?: string;
  /** The repo's own review bot gates its PRs: the self-review is against its prompt. */
  repoBot?: boolean;
}): string {
  const ordered = BLOCKING_SEVERITIES.flatMap((s) => i.findings.filter((f) => f.severity === s));
  const n = ordered.length;
  const head = `${i.retro} reviewed ${i.sha.slice(0, 7)} and found ${n} ${n === 1 ? "issue" : "issues"} to resolve before this PR can merge. Please address each finding below, or explain in your evidence note why you think it should not change. ${FIX_CLASS_TEXT} ${i.repoBot ? REPO_BOT_SELF_REVIEW_TEXT : SELF_REVIEW_TEXT} Commit any fix with mc commit, then call mc report_evidence and say what changed or which finding you are responding to and why. ${i.retro} will review the response.`;
  const entries = ordered.map(
    (f, k) =>
      `${k + 1}. [${f.severity}] ${f.line === 0 ? f.file : `${f.file}:${f.line}`} — ${f.summary}\n   Why: ${f.scenario}\n   Suggested fix: ${f.fix}`,
  );
  const more = (k: number): string => `…and ${k} more; the next review lists them again.`;
  const build = (kept: number): string => {
    const parts = [...(i.reportPermalink ? [`QA report: ${i.reportPermalink}`] : []), head, ""];
    if (kept > 0) parts.push(entries.slice(0, kept).join("\n\n"));
    if (kept < entries.length) {
      if (kept > 0) parts.push("");
      parts.push(more(entries.length - kept));
    }
    return parts.join("\n");
  };
  let kept = 0;
  while (kept < entries.length && build(kept + 1).length <= FIX_TEXT_MAX) kept++;
  return build(kept);
}

/** RETRO's Comms mirror of findings; the full fix list is delivered to the author seat. */
export function fixCommsText(i: {
  retro: string;
  sha: string;
  findings: readonly ReviewFinding[];
  reportPermalink?: string;
}): string {
  const counts = FINDING_SEVERITIES.flatMap((severity) => {
    const n = i.findings.filter((f) => f.severity === severity).length;
    return n === 0 ? [] : [`${n} ${severity}`];
  });
  return `${i.retro} reviewed ${i.sha.slice(0, 7)}: ${counts.join(", ")}.\n${i.reportPermalink ? `QA report: ${i.reportPermalink}. ` : ""}Findings are in ${i.retro}'s report_findings record; address Critical and Important findings, then report_evidence.`;
}

export const MINOR_HEADING = "## Minor findings (logged, not looped)";
export const MINOR_LISTED_MAX = 20;
export const MINOR_SUMMARY_SHOWN = 300;
export const minorIntro = (retro: string, sha: string): string =>
  `${retro} reviewed ${sha.slice(0, 7)}. These were logged, not sent back for fixing.`;
/** Whitespace runs become one space; a summary longer than MINOR_SUMMARY_SHOWN is cut to it, ending "…". */
export function minorLine(f: Pick<ReviewFinding, "file" | "line" | "summary">): string {
  const flat = f.summary.replace(/\s+/g, " ").trim();
  const shown =
    flat.length > MINOR_SUMMARY_SHOWN ? `${flat.slice(0, MINOR_SUMMARY_SHOWN - 1)}…` : flat;
  return `- \`${f.line === 0 ? f.file : `${f.file}:${f.line}`}\` — ${shown}`;
}
export const MINOR_WITHHELD =
  "- (one finding withheld: its text cannot be posted to GitHub; see Mission Control)";
export const minorMoreLine = (k: number): string => `- …and ${k} more in Mission Control`;
export const minorFallback = (retro: string, m: number): string =>
  `${retro} logged ${m} minor ${m === 1 ? "finding" : "findings"}; they are listed in Mission Control.`;

export const REVIEW_ROUNDS = 3;
export const REVIEW_ATTEMPTS = 2;

export const reviewQueuedText = (sha: string, retro: string): string =>
  `review of ${sha.slice(0, 7)} queued for ${retro}`;
export const reviewStartedText = (retro: string, sha: string): string =>
  `${retro} reviewing ${sha.slice(0, 7)}`;
export const reviewFailedText = (retro: string, sha: string, reason: string): string =>
  `${retro}'s review of ${sha.slice(0, 7)} failed: ${reason}`;
export const reviewDroppedText = (sha: string): string => `review of ${sha.slice(0, 7)} dropped`;
export const fixSentText = (n: number, call: string): string =>
  `sent ${n} ${n === 1 ? "finding" : "findings"} to ${call}`;
export const MINOR_POSTED = "minor findings listed in the PR body";
export const MINOR_CLEARED = "minor findings list removed from the PR body";
export const minorNotPostedText = (why: string): string =>
  `minor findings not listed in the PR body: ${why}`;
/** Activity keys: one per review and step. */
export const reviewEventKey = (authorRunId: string, reviewId: number, step: string): string =>
  `${authorRunId}:review:${reviewId}:${step}`;
/** The input + output tokens a review run may use: the default for a Claude account. */
export const REVIEW_TOKEN_BUDGET = 120_000;
/** The default for a Codex account: its runs count more tokens for the same PR (7 of 142 went over 120000). */
export const CODEX_REVIEW_TOKEN_BUDGET = 300_000;
/** The review budget of an account: its own `review_token_budget`, else its vendor's default. */
export const reviewTokenBudgetOf = (vendor: "claude" | "codex", configured?: number): number =>
  configured ?? (vendor === "codex" ? CODEX_REVIEW_TOKEN_BUDGET : REVIEW_TOKEN_BUDGET);
export const reviewBudgetFailure = (budget: number): string => `over its ${budget}-token budget`;
/** Whether a review's failure text is the budget failure: its retry goes to another reviewer. */
export const isReviewBudgetFailure = (failure: string | null): boolean =>
  failure !== null && /^over its \d+-token budget$/.test(failure);
export const REVIEW_RUN_MAX_MS = 60 * 60_000;

export interface ReviewFact {
  reportPermalink?: string;
  id: number;
  sha: string;
  epoch: number;
  attempt: number;
  state: ReviewState;
  blocking: number;
  minor: number;
  failure: string | null;
  /** Set when the review ran without an install: the status says so. */
  installNote?: string;
}

export interface LoopReviewFacts {
  /** The reviewer's call sign (RETRO-1). */
  retro: string;
  /** Every review row of this run, oldest first. */
  rows: ReviewFact[];
  /** The blocking findings of `currentReview` when it is reported with blocking > 0, in report order; else []. */
  findings: ReviewFinding[];
}

export const fixKey = (runId: string, epoch: number, reviewId: number): string =>
  `fix:${runId}:${epoch}:${reviewId}`;
export const readyNoteKey = (runId: string, sha: string): string => `ready:${runId}:${sha}`;
/** The ready note of a PR held only by its hard-rule files: a person merges it (#2433). */
export const READY_HARD_RULE_SUFFIX = ":hard-rules";
export const readyHardRuleNoteKey = (runId: string, sha: string): string =>
  `${readyNoteKey(runId, sha)}${READY_HARD_RULE_SUFFIX}`;
export const isReadyHardRuleNoteKey = (key: string): boolean =>
  key.startsWith("ready:") && key.endsWith(READY_HARD_RULE_SUFFIX);
export const headMovedNoteKey = (runId: string, head: string): string =>
  `headmoved:${runId}:${head}`;

/** The newest row of this epoch for `sha` that is not superseded, else null. */
export function currentReview(
  rows: readonly ReviewFact[],
  epoch: number,
  sha: string,
): ReviewFact | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r !== undefined && r.epoch === epoch && r.sha === sha && r.state !== "superseded") return r;
  }
  return null;
}

/** The sha whose review `sha` carries, else null; a waived `from` is not carried. */
export function carriedFrom(
  carry: { from: string; to: string } | null | undefined,
  waivedSha: string | null | undefined,
  sha: string,
): string | null {
  if (!carry || carry.to !== sha || carry.from === sha) return null;
  return (waivedSha ?? null) === carry.from ? null : carry.from;
}

/** `sha`'s own current review, else `from`'s current review unless it failed; else null. */
export function reviewFor(
  rows: readonly ReviewFact[],
  epoch: number,
  sha: string,
  from: string | null,
): ReviewFact | null {
  const own = currentReview(rows, epoch, sha);
  if (own !== null || from === null) return own;
  const c = currentReview(rows, epoch, from);
  return c === null || c.state === "failed" ? null : c;
}

/** The commit status context the QA review sets (branch protection requires it). */
export const REVIEW_STATUS_CONTEXT = "mc/review";
export const REVIEW_STATUS_QUEUED = "QA review queued";
export const REVIEW_STATUS_RUNNING = "QA review running";
export const REVIEW_STATUS_PASSED = "QA review passed";
export const REVIEW_STATUS_PASSED_NOT_INSTALLED = "QA review passed (reviewed, not installed)";
export const REVIEW_STATUS_BLOCKED = "QA review found blocking issues";
export const REVIEW_STATUS_INCOMPLETE = "QA review did not complete";
export const REVIEW_STATUS_WAIVED = "QA review waived by the operator";

export const carriedStatusText = (description: string, from: string): string =>
  `${description} (carried from ${from.slice(0, 7)}, main merged)`;

/** The mc/review status `sha` should carry, or null when there is none to set. */
export function reviewStatusOf(
  rows: readonly ReviewFact[],
  epoch: number,
  sha: string,
  waivedSha: string | null,
  from: string | null = null,
): ReviewStatus | null {
  if (waivedSha !== null && waivedSha === sha) {
    return { state: "success", description: REVIEW_STATUS_WAIVED };
  }
  const cur = reviewFor(rows, epoch, sha, from);
  if (cur === null) return null;
  const say = (state: ReviewStatusState, description: string): ReviewStatus => ({
    state,
    description: cur.sha !== sha ? carriedStatusText(description, cur.sha) : description,
  });
  switch (cur.state) {
    case "queued":
    case "starting":
      return say("pending", REVIEW_STATUS_QUEUED);
    case "running":
      return say("pending", REVIEW_STATUS_RUNNING);
    case "reported":
      return cur.blocking > 0
        ? say("failure", REVIEW_STATUS_BLOCKED)
        : say(
            "success",
            cur.installNote === undefined
              ? REVIEW_STATUS_PASSED
              : REVIEW_STATUS_PASSED_NOT_INSTALLED,
          );
    default:
      return null;
  }
}

/** Rows of this epoch for `sha` in state failed. */
export function failedAttempts(rows: readonly ReviewFact[], epoch: number, sha: string): number {
  return rows.filter((r) => r.epoch === epoch && r.sha === sha && r.state === "failed").length;
}

/** 1 + the highest attempt of this epoch for `sha` (any state), or 1 when there is none. */
export function nextAttempt(rows: readonly ReviewFact[], epoch: number, sha: string): number {
  const attempts = rows.filter((r) => r.epoch === epoch && r.sha === sha).map((r) => r.attempt);
  return attempts.length === 0 ? 1 : Math.max(...attempts) + 1;
}

/** The claimed keys that start `fix:<runId>:<epoch>:`. */
export function fixesSent(
  claimed: Readonly<Record<string, number>>,
  runId: string,
  epoch: number,
): number {
  const prefix = `fix:${runId}:${epoch}:`;
  return Object.keys(claimed).filter((k) => k.startsWith(prefix)).length;
}

export const readyText = (
  ref: string,
  pr: number,
  retro: string,
  sha: string,
  minor: number,
): string =>
  `${ref}: PR #${pr} is ready to merge (CI passed and ${retro} found no blocking issues on ${sha.slice(0, 7)}${minor > 0 ? `; ${minor} minor ${minor === 1 ? "finding is" : "findings are"} listed in the PR body` : ""})`;
/** The ready note when the operator ruled on the CI failure on this sha: CI did not pass on it. */
export const readyRuledText = (ref: string, pr: number, retro: string, sha: string): string =>
  `${ref}: PR #${pr} is ready to merge: ruled on the CI failure on ${sha.slice(0, 7)}, and ${retro} found no blocking issues`;
export const readyWaivedText = (ref: string, pr: number, sha: string): string =>
  `${ref}: PR #${pr} is ready to merge (you waived the review findings on ${sha.slice(0, 7)})`;
/** The ready note in a merge workspace when the PR touches hard-rule files: the operator merges it. */
export const readyHardRuleText = (ref: string, pr: number, paths: readonly string[]): string =>
  `${ref}: PR #${pr} passed every check but touches hard-rule files (${paths.join(", ")}); merge it yourself`;
export const headMovedText = (ref: string, pr: number, head: string, pushed: string): string =>
  `${ref}: PR #${pr}'s head ${head.slice(0, 7)} is not the commit Mission Control pushed (${pushed.slice(0, 7)}); it is not reviewed, so check it before merging`;
export const reviewParkText = (
  retro: string,
  sha: string,
  rounds = REVIEW_ROUNDS,
  lastWords?: { developer: string; findings: readonly ReviewFinding[] },
): string => {
  const base = `${retro} found blocking issues in ${rounds} reviews; the last on ${sha.slice(0, 7)}`;
  if (lastWords === undefined) return base;
  const developer = lastWords.developer.slice(0, 1000);
  const heading = `${retro}'s last findings: `;
  const room = Math.max(0, 1000 - heading.length);
  const required = lastWords.findings.map(
    (f) =>
      `${f.summary.replace(/\s+/g, " ").trim()}\nWhy: ${f.scenario.replace(/\s+/g, " ").trim()}`,
  );
  const requiredText = required.join("\n\n");
  let findings = requiredText.slice(0, room);
  if (requiredText.length <= room) {
    findings = "";
    for (const [i, f] of lastWords.findings.entries()) {
      const separator = i === 0 ? "" : "\n\n";
      findings += `${separator}${required[i]}`;
      const fix = `\nSuggested fix: ${f.fix.replace(/\s+/g, " ").trim()}`;
      if (findings.length + fix.length <= room) findings += fix;
    }
  }
  return `${base}. Developer's last reply: ${developer}. ${heading}${findings}`;
};
export const reviewFailedParkText = (
  retro: string,
  sha: string,
  n: number,
  failure: string,
): string => `${retro}'s review of ${sha.slice(0, 7)} failed ${n} times; last: ${failure}`;
export const REVIEW_RESUME_TEXT =
  "Carry on with your review of PR #{pr}: Mission Control restarted, or your rate limit has reset. When you are done, call mc report_findings.";
export const REVIEW_NUDGE_TEXT =
  "No findings reported yet for PR #{pr}. Finish the review and call mc report_findings with every finding and your verdict; with nothing to report, call it with an empty list and pass verdicts.";
/** The line sent once a hub call outlived the reviewer's turn. */
export const REVIEW_TOOL_READY_TEXT =
  "Your Mission Control tool call has finished. If it was moved to the background, read its result there, then finish your review of PR #{pr}.";

export interface ReviewRunSnapshot {
  reviewRunId: string;
  prNumber: number;
  now: number;
  hubStartedAt: number;
  /** The review row's started_at. */
  startedAt: number;
  run: { startedAt: number; ended: { reason: string } | null; tokens: number };
  seat: {
    holdsRun: boolean;
    starting: boolean;
    state: SeatState;
    inTurn: boolean;
    lastTurnEndedAt: number | null;
    resumedAt: number | null;
    rateLimitedUntil: number | null;
    /** A hub call the review run is waiting for, if any. */
    toolBusy: boolean;
    /** The last hub call to finish for this review run. */
    lastTool: { startedAt: number; endedAt: number } | null;
  };
  claimed: Record<string, number>;
  lastEngineLineAt: number | null;
  /** The input + output tokens the run may use (see reviewTokenBudgetOf). */
  tokenBudget: number;
}

export type ReviewRunAction =
  | { kind: "send"; key: string; text: string }
  | { kind: "fail"; reason: string };

/** A running review run's next step: a line to its seat, or its failure. The first rule wins. */
export function reviewRunStep(s: ReviewRunSnapshot): ReviewRunAction | null {
  const { seat, run, claimed } = s;
  const id = s.reviewRunId;
  const free = (key: string): boolean => !(key in claimed);
  const text = (t: string): string => fillLoopText(t, { pr: String(s.prNumber) });

  if (run.ended !== null) {
    return { kind: "fail", reason: `the review run ended (${run.ended.reason})` };
  }
  if (!seat.holdsRun && !seat.starting) {
    return { kind: "fail", reason: "the review run lost its seat" };
  }
  if (run.tokens > s.tokenBudget) {
    return { kind: "fail", reason: reviewBudgetFailure(s.tokenBudget) };
  }
  if (s.now - s.startedAt > REVIEW_RUN_MAX_MS && seat.state !== "parked") {
    return { kind: "fail", reason: `no findings after ${REVIEW_RUN_MAX_MS / 60_000} minutes` };
  }
  // A long hub call can move to the background and end the reviewer's turn. That is not silence.
  if (seat.toolBusy) return null;
  const tool = seat.lastTool;
  if (
    tool !== null &&
    seat.state === "idle" &&
    !seat.inTurn &&
    seat.lastTurnEndedAt !== null &&
    seat.lastTurnEndedAt >= tool.startedAt &&
    seat.lastTurnEndedAt < tool.endedAt
  ) {
    const key = `rv-toolready:${id}:${tool.endedAt}`;
    if (free(key)) return { kind: "send", key, text: text(REVIEW_TOOL_READY_TEXT) };
  }
  // A nudge sent before the reviewer's last tool call is spent: the call ended its turn's story, so
  // a quiet turn after it earns a replacement nudge, claimed under the call's end time.
  const replacementKey = tool === null ? null : `rv-nudge:${id}:${tool.endedAt}`;
  const nudgedAt =
    (replacementKey === null ? undefined : claimed[replacementKey]) ?? claimed[`rv-nudge:${id}`];
  if (
    nudgedAt !== undefined &&
    (tool === null || nudgedAt > tool.endedAt) &&
    seat.state === "idle" &&
    !seat.inTurn &&
    seat.lastTurnEndedAt !== null &&
    seat.lastTurnEndedAt > nudgedAt
  ) {
    return { kind: "fail", reason: "stopped twice without reporting findings" };
  }
  if (seat.inTurn) return null;

  if (
    seat.resumedAt !== null &&
    seat.resumedAt >= s.hubStartedAt &&
    (seat.lastTurnEndedAt ?? 0) < seat.resumedAt
  ) {
    const key = `rv-resume:${id}:${s.hubStartedAt}`;
    if (free(key)) return { kind: "send", key, text: text(REVIEW_RESUME_TEXT) };
  }
  if (
    seat.state === "parked" &&
    (seat.rateLimitedUntil === null || s.now > seat.rateLimitedUntil)
  ) {
    const key = `rv-limit:${id}:${seat.rateLimitedUntil ?? Math.floor(s.now / RATE_LIMIT_RETRY_MS)}`;
    if (free(key)) return { kind: "send", key, text: text(REVIEW_RESUME_TEXT) };
  }
  if (
    seat.state === "idle" &&
    seat.lastTurnEndedAt !== null &&
    seat.lastTurnEndedAt > Math.max(run.startedAt, s.lastEngineLineAt ?? 0, tool?.endedAt ?? 0)
  ) {
    const first = `rv-nudge:${id}`;
    const key = !free(first) && replacementKey !== null ? replacementKey : first;
    if (free(key)) return { kind: "send", key, text: text(REVIEW_NUDGE_TEXT) };
  }
  return null;
}

/** The list lines RETRO put in the PR body, kept as posted. */
export function parseMinorFindings(body: string): string[] {
  const findings: string[] = [];
  let inside = false;
  for (const line of body.split(/\r?\n/)) {
    if (line === MINOR_HEADING) {
      inside = true;
      continue;
    }
    if (inside && /^#{1,2}\s/.test(line)) inside = false;
    if (inside && line.startsWith("- ")) findings.push(line);
  }
  return findings;
}

export const minorIssueTitle = (pr: number): string => `Tech debt: minor findings from #${pr}`;
export const minorIssueBody = (pr: number, findings: readonly string[]): string =>
  `Minor findings from #${pr}.\n\n${findings.join("\n")}\n`;
export const minorIssueFailedText = (pr: number, why: string): string =>
  `PR #${pr}: minor findings could not be filed in Backlog (${why}); collect them from the PR body.`;

/** What of the author run's loop decides whether a reviewed PR can merge. */
export type ReviewCheckLoop = Pick<
  RunLoop,
  "mergeHold" | "uat" | "awaitingFlight" | "controllerCheck" | "phase" | "hold"
>;

/** Who holds a reviewed PR back from merging, or null when nothing does. */
function holdOf(loop: ReviewCheckLoop | null): ReviewCheckState | null {
  if (loop === null) return null;
  const held = (by: "FLIGHT" | "CAPCOM" | "operator" | "hub"): ReviewCheckState => ({
    kind: "held",
    by,
    ...(loop.hold?.reason ? { reason: loop.hold.reason } : {}),
  });
  if (loop.controllerCheck && !loop.controllerCheck.pass) return held("FLIGHT");
  if (loop.uat && !loop.uat.accepted) return held("operator");
  if (loop.mergeHold) return held(loop.mergeHold.by);
  if (loop.awaitingFlight) return held("FLIGHT");
  if (loop.phase === "parked") return held("hub");
  return null;
}

/** The review row fields the state reads. */
export type ReviewCheckRow = Pick<
  ReviewRow,
  "state" | "blocking" | "seatId" | "createdAt" | "startedAt"
>;

/**
 * The PR's review state from its review rows (ordered by id; the newest that is not superseded
 * counts), the reviews queued ahead of it and the author run's loop; null without a live review.
 */
export function reviewCheckOf(
  rows: readonly ReviewCheckRow[],
  queueAhead: number,
  loop: ReviewCheckLoop | null,
): ReviewCheckState | null {
  const row = rows.findLast((r) => r.state !== "superseded");
  if (row === undefined) return null;
  switch (row.state) {
    case "queued":
      return { kind: "queued", position: queueAhead + 1 };
    // a starting review has its seat and a start time: it is being checked, not waiting
    case "starting":
    case "running":
      return { kind: "checking", seat: row.seatId, since: row.startedAt ?? row.createdAt };
    case "reported": {
      // a park after findings is the hub's hold, not the developer fixing
      if (row.blocking > 0)
        return (loop?.phase === "parked" ? holdOf(loop) : null) ?? { kind: "sent" };
      return holdOf(loop) ?? { kind: "ready" };
    }
    case "failed":
      // the engine re-requests a failed attempt at once; past the cap the run parks review-failed
      return loop?.phase === "parked"
        ? {
            kind: "held",
            by: "hub",
            ...(loop.hold?.reason ? { reason: loop.hold.reason } : {}),
          }
        : { kind: "queued", position: queueAhead + 1 };
    default:
      return null;
  }
}

/** 1st, 2nd, 3rd, 4th, 11th, 22nd. */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  const suffix = { 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th";
  return `${n}${suffix}`;
}

/** The one pill for a review state; the words are the same on every surface. */
export function reviewCheckPill(check: ReviewCheckState, now: number): PillSpec {
  switch (check.kind) {
    case "queued":
      return { label: `Waiting for review · ${ordinal(check.position)} in queue`, tone: "plain" };
    case "checking":
      return {
        label: `${check.seat.toUpperCase()} checking · ${Math.max(0, Math.floor((now - check.since) / 60_000))} min`,
        tone: "warn",
      };
    case "sent":
      return { label: "Findings sent · developer fixing", tone: "crit" };
    case "ready":
      return { label: "Ready to merge", tone: "ok" };
    case "held":
      return { label: `Held · ${check.by}`, tone: "warn" };
  }
}

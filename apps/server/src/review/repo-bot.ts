import {
  checkState,
  type FindingCategory,
  type PrCheck,
  type PullRequestView,
  REVIEW_STATUS_CONTEXT,
  type ReviewVerdict,
} from "@mc/core";
import { blockingAsks } from "../collectors/github.ts";
import type { CcConfig } from "../config.ts";

export const REPO_BOT_SEAT = "repo-bot";

/** How long a PR's CI may report without the configured bot check before the run parks. */
export const REPO_BOT_CHECK_MISSING_MS = 30 * 60_000;

export type RepoBotVerdict = "approved" | "changes" | "pending";

type RepoBotPolicy = NonNullable<CcConfig["repos"][number]["review"]>;

/** Conclusions an output-verdict check reaches without a verdict: it did not run to the end. */
const NO_VERDICT_CONCLUSIONS = new Set([
  "CANCELLED",
  "SKIPPED",
  "STALE",
  "TIMED_OUT",
  "STARTUP_FAILURE",
]);
/** A title that asks for changes anywhere in it: reading too much here only blocks a merge. */
const CHANGES_TITLE = /\bchanges requested\b/i;
/** The one approving title: exactly "Approved", in any case. Anything added to it gives no verdict. */
const APPROVED_TITLE = "approved";
/** A title that speaks of a verdict without saying one plainly ("Review not approved"). */
const VERDICT_WORDS = /approv|change|reject|block/i;

/**
 * An output-verdict check's result, failing closed. Its title can ask for changes
 * ("Changes requested") so the bot can conclude neutral rather than show a failed run. A failure
 * or action_required conclusion also asks for changes. Only the title "Approved", exactly,
 * approves; any other title that speaks of a verdict gives none. A run with no such title falls
 * back to its conclusion: success approves.
 */
function outputVerdict(checks: readonly PrCheck[], name: string): RepoBotVerdict {
  const named = checks.filter((c) => c.name === name);
  if (named.length === 0 || named.some((c) => c.state === "pending")) return "pending";
  const verdicts = named.map((c): RepoBotVerdict => {
    const conclusion = c.conclusion.toUpperCase();
    const title = (c.title ?? "").trim();
    if (NO_VERDICT_CONCLUSIONS.has(conclusion)) return "pending";
    if (CHANGES_TITLE.test(title)) return "changes";
    if (conclusion === "FAILURE" || conclusion === "ACTION_REQUIRED") return "changes";
    if (title.toLowerCase() === APPROVED_TITLE) return "approved";
    if (VERDICT_WORDS.test(title)) return "pending";
    return conclusion === "SUCCESS" ? "approved" : "pending";
  });
  if (verdicts.includes("changes")) return "changes";
  return verdicts.includes("pending") ? "pending" : "approved";
}

/**
 * The configured bot's result on the PR's current head. Once a check-verdict or output-verdict
 * bot's check has finished, its own comment on this head that asks for changes (a NEEDS
 * DISCUSSION verdict, a [BLOCKING] item) wins over the check: a check that passed anyway, or the
 * job's own run reported over the verdict run of the same name, must not approve.
 */
export function repoBotVerdict(
  review: RepoBotPolicy,
  pr: Pick<PullRequestView, "checks" | "headSha" | "repoBotReview">,
): RepoBotVerdict {
  if (review.verdict !== "comment") {
    const named = (pr.checks ?? []).filter((c) => c.name === review.check);
    const bot = pr.repoBotReview;
    if (
      named.length > 0 &&
      named.every((c) => c.state !== "pending") &&
      bot?.blocks === true &&
      bot.sha === pr.headSha
    )
      return "changes";
  }
  if (review.verdict === "output") return outputVerdict(pr.checks ?? [], review.check);
  const check = checkState(pr.checks ?? [], review.check);
  if (check === "failing") return "changes";
  if (check !== "passing") return "pending";
  const completed = (pr.checks ?? []).some(
    (candidate) =>
      candidate.name === review.check &&
      candidate.state === "passing" &&
      candidate.conclusion.toLowerCase() !== "skipped" &&
      candidate.conclusion.toLowerCase() !== "neutral",
  );
  if (!completed) return "pending";
  if (review.verdict !== "comment") return "approved";
  const bot = pr.repoBotReview;
  if (bot?.actor !== review.actor || bot.sha !== pr.headSha) return "pending";
  return bot.verdict;
}

/**
 * Why the configured bot check will never report on this PR: it has had CI results for
 * `REPO_BOT_CHECK_MISSING_MS` and none of them has the configured name (a misnamed `review.check`).
 * CI's age runs from its earliest check run; commit statuses carry no times, so CI of statuses
 * alone runs from `seenAt`, when the hub first saw CI on this head. Null while the check is there
 * or CI is younger than that.
 */
export function repoBotCheckMissing(
  review: RepoBotPolicy,
  pr: Pick<PullRequestView, "checks">,
  now: number,
  seenAt: number | null,
): string | null {
  const checks = (pr.checks ?? []).filter((c) => c.name !== REVIEW_STATUS_CONTEXT);
  if (checks.length === 0 || checks.some((c) => c.name === review.check)) return null;
  const times = checks.flatMap((c) => c.startedAt ?? c.completedAt ?? []);
  const since = times.length > 0 ? Math.min(...times) : seenAt;
  if (since === null || now - since < REPO_BOT_CHECK_MISSING_MS) return null;
  const names = [...new Set(checks.map((c) => c.name))].join(", ");
  return `The review check '${review.check}' is not on this PR. Its checks are: ${names}.`;
}

/** The file a whole-comment bot finding carries (set in collectors/github.ts). */
const BOT_COMMENT_FILE = ".github/pull-request";

/** Bot text about the ticket's own ask. Scope is tried first: "out of scope" is the sharper claim. */
const BOT_SCOPE =
  /out(?:side)? (?:of )?(?:the )?(?:ticket|scope)|beyond (?:the )?(?:ticket|scope)|scope creep|unrequested|not asked for/i;
const BOT_SPEC =
  /done[- ]when|acceptance criteri|ticket(?:'s)? (?:asks|requires|says)|not in the ticket|requirement (?:is |was )?(?:not|missing)/i;
const BOT_TEST =
  /\b(?:no|missing|lacks?|without|untested|not covered by) (?:\w+ )?tests?\b|\btest coverage\b|\buntested\b/i;
const BOT_SECURITY =
  /\b(?:injection|xss|csrf|vulnerab|secret|credential|auth(?:entication|orization)?\b|sanitis|sanitiz)/i;

/**
 * The category of one repo-bot finding, from the bot's own words. The bot reviews the code, so
 * what it says is a bug unless it names the ticket's ask, a missing test or a security hole.
 */
export function classifyBotFinding(finding: {
  file?: string;
  summary: string;
  scenario: string;
  fix: string;
}): FindingCategory {
  // A whole-comment finding holds the bot's prose too; only its blocking asks count.
  const text =
    finding.file === BOT_COMMENT_FILE
      ? blockingAsks(finding.fix)
      : `${finding.summary}\n${finding.scenario}\n${finding.fix}`;
  if (BOT_SCOPE.test(text)) return "scope";
  if (BOT_SPEC.test(text)) return "spec";
  if (BOT_SECURITY.test(text)) return "security";
  if (BOT_TEST.test(text)) return "test-missing";
  return "correctness";
}

/**
 * The verdict of a bot round that asked for changes: a failed spec only when a finding is about
 * the ticket's ask, else a failed quality. Audit counts failed specs as ticket failures, so a bug
 * the bot found in the code must not read as one. No findings is the bot gate itself: spec.
 */
export function repoBotReviewVerdict(categories: readonly FindingCategory[]): ReviewVerdict {
  const aboutTicket =
    categories.length === 0 || categories.some((c) => c === "spec" || c === "scope");
  return aboutTicket ? { spec: "fail", quality: "pass" } : { spec: "pass", quality: "fail" };
}

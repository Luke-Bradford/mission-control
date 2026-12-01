import { checkState, type PrCheck, type PullRequestView, REVIEW_STATUS_CONTEXT } from "@mc/core";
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
const CHANGES_TITLE = /\bchanges requested\b/i;
const APPROVED_TITLE = /\bapproved\b/i;

/**
 * An output-verdict check's result: its title says it ("Changes requested", "Approved"), so the bot
 * can conclude neutral rather than show a failed run; a title that says neither falls back to the
 * conclusion (failure and action_required ask for changes, success approves).
 */
function outputVerdict(checks: readonly PrCheck[], name: string): RepoBotVerdict {
  const named = checks.filter((c) => c.name === name);
  if (named.length === 0 || named.some((c) => c.state === "pending")) return "pending";
  const verdicts = named.map((c): RepoBotVerdict => {
    const conclusion = c.conclusion.toUpperCase();
    if (NO_VERDICT_CONCLUSIONS.has(conclusion)) return "pending";
    if (CHANGES_TITLE.test(c.title ?? "")) return "changes";
    if (APPROVED_TITLE.test(c.title ?? "")) return "approved";
    if (conclusion === "FAILURE" || conclusion === "ACTION_REQUIRED") return "changes";
    return conclusion === "SUCCESS" ? "approved" : "pending";
  });
  if (verdicts.includes("changes")) return "changes";
  return verdicts.includes("pending") ? "pending" : "approved";
}

/** The configured bot's result on the PR's current head. */
export function repoBotVerdict(
  review: RepoBotPolicy,
  pr: Pick<PullRequestView, "checks" | "headSha" | "repoBotReview">,
): RepoBotVerdict {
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

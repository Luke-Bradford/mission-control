import { type PullRequestView, REVIEW_STATUS_CONTEXT } from "@mc/core";
import { describe, expect, it } from "vitest";
import {
  REPO_BOT_CHECK_MISSING_MS,
  repoBotCheckMissing,
  repoBotVerdict,
} from "../src/review/repo-bot.ts";

const policy = {
  kind: "repo-bot" as const,
  check: "Claude Code Review",
  verdict: "comment" as const,
  actor: "claude[bot]",
};
const pr = (patch: Partial<Pick<PullRequestView, "checks" | "review" | "repoBotReview">> = {}) => ({
  review: null,
  headSha: "a".repeat(40),
  checks: [
    {
      name: "Claude Code Review",
      state: "passing" as const,
      kind: "check" as const,
      conclusion: "success",
      attempt: 1,
      url: null,
    },
  ],
  repoBotReview: null,
  ...patch,
});

describe("repoBotVerdict", () => {
  it("accepts only the configured bot's current-head approval after its workflow passed", () => {
    expect(
      repoBotVerdict(
        policy,
        pr({
          repoBotReview: {
            actor: "claude[bot]",
            sha: "a".repeat(40),
            verdict: "approved",
            findings: [],
          },
        }),
      ),
    ).toBe("approved");
    expect(repoBotVerdict(policy, pr({ review: "approved" }))).toBe("pending");
    expect(
      repoBotVerdict(
        policy,
        pr({
          repoBotReview: {
            actor: "claude[bot]",
            sha: "b".repeat(40),
            verdict: "approved",
            findings: [],
          },
        }),
      ),
    ).toBe("pending");
  });

  it("names the checks that are there once CI has run 30 minutes without the configured one", () => {
    const at = 1_000_000;
    const checks = ["review", "lint", REVIEW_STATUS_CONTEXT].map((name) => ({
      name,
      state: "passing" as const,
      kind: "check" as const,
      conclusion: "success",
      attempt: 1,
      url: null,
      startedAt: at,
    }));
    expect(repoBotCheckMissing(policy, { checks }, at + REPO_BOT_CHECK_MISSING_MS - 1)).toBeNull();
    expect(repoBotCheckMissing(policy, { checks }, at + REPO_BOT_CHECK_MISSING_MS)).toBe(
      "The review check 'Claude Code Review' is not on this PR. Its checks are: review, lint.",
    );
    expect(repoBotCheckMissing(policy, pr(), at + REPO_BOT_CHECK_MISSING_MS)).toBeNull();
    expect(repoBotCheckMissing(policy, { checks: [] }, at + REPO_BOT_CHECK_MISSING_MS)).toBeNull();
  });

  it("turns a bot change request or failed bot check into changes", () => {
    expect(
      repoBotVerdict(
        policy,
        pr({
          repoBotReview: {
            actor: "claude[bot]",
            sha: "a".repeat(40),
            verdict: "changes",
            findings: [
              {
                file: "apps/server/src/example.ts",
                line: 4,
                summary: "Handle the empty value.",
                scenario: "The bot found an empty request value.",
                fix: "Reject it at the boundary.",
              },
            ],
          },
        }),
      ),
    ).toBe("changes");
    expect(
      repoBotVerdict(
        { ...policy, verdict: "check", check: "review" },
        pr({
          checks: [
            {
              name: "review",
              state: "failing",
              kind: "check",
              conclusion: "failure",
              attempt: 1,
              url: null,
            },
          ],
        }),
      ),
    ).toBe("changes");
  });
});

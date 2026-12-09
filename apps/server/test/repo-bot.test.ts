import { type PullRequestView, REVIEW_STATUS_CONTEXT } from "@mc/core";
import { describe, expect, it } from "vitest";
import {
  classifyBotFinding,
  REPO_BOT_CHECK_MISSING_MS,
  repoBotCheckMissing,
  repoBotReviewVerdict,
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
    const late = at + REPO_BOT_CHECK_MISSING_MS;
    expect(repoBotCheckMissing(policy, { checks }, late - 1, null)).toBeNull();
    expect(repoBotCheckMissing(policy, { checks }, late, null)).toBe(
      "The review check 'Claude Code Review' is not on this PR. Its checks are: review, lint.",
    );
    expect(repoBotCheckMissing(policy, pr(), late, null)).toBeNull();
    expect(repoBotCheckMissing(policy, { checks: [] }, late, at)).toBeNull();
  });

  it("ages CI of commit statuses alone from when the hub first saw it", () => {
    const seenAt = 1_000_000;
    const checks = [
      {
        name: "lint",
        state: "passing" as const,
        kind: "status" as const,
        conclusion: "success",
        attempt: null,
        url: null,
      },
    ];
    const late = seenAt + REPO_BOT_CHECK_MISSING_MS;
    expect(repoBotCheckMissing(policy, { checks }, late - 1, seenAt)).toBeNull();
    expect(repoBotCheckMissing(policy, { checks }, late, seenAt)).toBe(
      "The review check 'Claude Code Review' is not on this PR. Its checks are: lint.",
    );
    expect(repoBotCheckMissing(policy, { checks }, late, null)).toBeNull();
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

  it("keeps a skipped or neutral configured check pending", () => {
    for (const conclusion of ["SKIPPED", "NEUTRAL"]) {
      expect(
        repoBotVerdict(
          { ...policy, verdict: "check", check: "review" },
          pr({
            checks: [
              {
                name: "review",
                state: "passing",
                kind: "check",
                conclusion,
                attempt: 1,
                url: null,
              },
            ],
          }),
        ),
      ).toBe("pending");
    }
  });

  it("reads an output-verdict check's title, so a neutral run can ask for changes", () => {
    const output = { ...policy, verdict: "output" as const, check: "review" };
    const run = (conclusion: string, title?: string) =>
      pr({
        checks: [
          {
            name: "review",
            state: conclusion === "NEUTRAL" || conclusion === "SUCCESS" ? "passing" : "failing",
            kind: "check",
            conclusion,
            attempt: 1,
            url: null,
            ...(title === undefined ? {} : { title }),
          },
        ],
      });
    expect(repoBotVerdict(output, run("NEUTRAL", "Changes requested"))).toBe("changes");
    expect(repoBotVerdict(output, run("NEUTRAL", "Review: changes requested (3)"))).toBe("changes");
    expect(repoBotVerdict(output, run("NEUTRAL", "Approved"))).toBe("approved");
    expect(repoBotVerdict(output, run("SUCCESS", "Approved"))).toBe("approved");
    expect(repoBotVerdict(output, run("ACTION_REQUIRED"))).toBe("changes");
    expect(repoBotVerdict(output, run("FAILURE"))).toBe("changes");
    expect(repoBotVerdict(output, run("SUCCESS"))).toBe("approved");
    expect(repoBotVerdict(output, run("NEUTRAL"))).toBe("pending");
    expect(repoBotVerdict(output, run("NEUTRAL", "Reviewing"))).toBe("pending");
    expect(repoBotVerdict(output, run("CANCELLED", "Changes requested"))).toBe("pending");
    expect(repoBotVerdict(output, run("SKIPPED"))).toBe("pending");
  });

  it("approves only on a title that is exactly Approved, never a negated, suffixed or vague one", () => {
    const output = { ...policy, verdict: "output" as const, check: "review" };
    const run = (conclusion: string, title: string) =>
      pr({
        checks: [
          {
            name: "review",
            state: conclusion === "FAILURE" ? "failing" : "passing",
            kind: "check",
            conclusion,
            attempt: 1,
            url: null,
            title,
          },
        ],
      });
    for (const title of ["Approved", "approved", " APPROVED "]) {
      expect(repoBotVerdict(output, run("NEUTRAL", title))).toBe("approved");
    }
    for (const title of [
      "Review not approved",
      "Approved: rejected",
      "Approved: not approved",
      "Approved: no findings",
      "Approved (2 nits)",
      "Approved.",
      "Not approved",
      "Approved? No",
      "Unapproved",
      "Approval pending",
      "Changes: none yet",
    ]) {
      expect(repoBotVerdict(output, run("NEUTRAL", title))).toBe("pending");
      expect(repoBotVerdict(output, run("SUCCESS", title))).toBe("pending");
    }
    expect(repoBotVerdict(output, run("FAILURE", "Approved"))).toBe("changes");
    expect(repoBotVerdict(output, run("SUCCESS", "Approved: changes requested"))).toBe("changes");
  });

  it("waits on an output-verdict check that has not finished", () => {
    expect(
      repoBotVerdict(
        { ...policy, verdict: "output", check: "review" },
        pr({
          checks: [
            {
              name: "review",
              state: "pending",
              kind: "check",
              conclusion: "IN_PROGRESS",
              attempt: 1,
              url: null,
              title: "Changes requested",
            },
          ],
        }),
      ),
    ).toBe("pending");
  });

  it("takes the bot's own blocking text on this head as changes, whatever its check concluded", () => {
    const check = (conclusion: string, state: "passing" | "pending", title?: string) => ({
      name: "review",
      state,
      kind: "check" as const,
      conclusion,
      attempt: 1,
      url: null,
      ...(title === undefined ? {} : { title }),
    });
    const bot = (sha: string, blocks: boolean) => ({
      actor: "github-actions",
      sha,
      verdict: "changes" as const,
      ...(blocks ? { blocks: true as const } : {}),
      findings: [],
    });
    const viaCheck = { ...policy, verdict: "check" as const, check: "review" };
    const viaOutput = { ...policy, verdict: "output" as const, check: "review" };
    const head = "a".repeat(40);
    const passed = [check("SUCCESS", "passing")];
    expect(repoBotVerdict(viaCheck, pr({ checks: passed, repoBotReview: bot(head, true) }))).toBe(
      "changes",
    );
    expect(repoBotVerdict(viaOutput, pr({ checks: passed, repoBotReview: bot(head, true) }))).toBe(
      "changes",
    );
    expect(
      repoBotVerdict(
        viaOutput,
        pr({
          checks: [check("NEUTRAL", "passing", "Verdict: NEEDS DISCUSSION")],
          repoBotReview: bot(head, true),
        }),
      ),
    ).toBe("changes");
    // a comment that does not block, or one on another head, leaves the check's verdict
    expect(repoBotVerdict(viaCheck, pr({ checks: passed, repoBotReview: bot(head, false) }))).toBe(
      "approved",
    );
    expect(
      repoBotVerdict(viaCheck, pr({ checks: passed, repoBotReview: bot("b".repeat(40), true) })),
    ).toBe("approved");
    // a run still going may be a rerun: wait for it
    expect(
      repoBotVerdict(
        viaCheck,
        pr({ checks: [check("IN_PROGRESS", "pending")], repoBotReview: bot(head, true) }),
      ),
    ).toBe("pending");
  });

  it("takes an action_required check-verdict run as changes", () => {
    expect(
      repoBotVerdict(
        { ...policy, verdict: "check", check: "review" },
        pr({
          checks: [
            {
              name: "review",
              state: "failing",
              kind: "check",
              conclusion: "ACTION_REQUIRED",
              attempt: 1,
              url: null,
            },
          ],
        }),
      ),
    ).toBe("changes");
  });
});

describe("classifyBotFinding", () => {
  const f = (summary: string, scenario = "") => ({ summary, scenario, fix: "" });

  it("calls a bug in the code correctness", () => {
    expect(classifyBotFinding(f("[BLOCKING] The retry loop never ends."))).toBe("correctness");
  });

  it("does not read a bare 'issue' or 'ticket' as a spec failure", () => {
    expect(classifyBotFinding(f("The issue is that the loop never exits."))).toBe("correctness");
    expect(classifyBotFinding(f("This ticket's helper throws on empty input."))).toBe(
      "correctness",
    );
  });

  it("reads only the blocking asks of a whole-comment finding", () => {
    const body =
      "This PR implements the ticket.\n- [BLOCKING] The retry loop never ends.\n- Nit (out of scope): rename x.\n### Verdict\n**REQUEST CHANGES**";
    expect(
      classifyBotFinding({
        file: ".github/pull-request",
        summary: "The repository bot requested changes.",
        scenario: body,
        fix: body,
      }),
    ).toBe("correctness");
  });

  it("calls a missing test test-missing", () => {
    expect(classifyBotFinding(f("No test covers the new branch."))).toBe("test-missing");
  });

  it("calls a security hole security", () => {
    expect(classifyBotFinding(f("SQL injection through the name filter."))).toBe("security");
  });

  it("calls a ticket requirement not met spec", () => {
    expect(classifyBotFinding(f("The ticket's done-when is not delivered."))).toBe("spec");
    expect(classifyBotFinding(f("Acceptance criteria 2 is not met."))).toBe("spec");
  });

  it("calls work beyond the ask scope", () => {
    expect(classifyBotFinding(f("This is out of scope for the ticket."))).toBe("scope");
  });
});

describe("repoBotReviewVerdict", () => {
  it("fails quality only when no finding is about the ticket", () => {
    expect(repoBotReviewVerdict(["correctness", "test-missing"])).toEqual({
      spec: "pass",
      quality: "fail",
    });
  });

  it("fails spec when any finding is about the ticket", () => {
    expect(repoBotReviewVerdict(["correctness", "spec"])).toEqual({
      spec: "fail",
      quality: "pass",
    });
    expect(repoBotReviewVerdict(["scope"])).toEqual({ spec: "fail", quality: "pass" });
  });
});

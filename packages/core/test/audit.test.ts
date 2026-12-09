import { describe, expect, it } from "vitest";
import {
  AUDIT_EXPECTED_TOKENS_DEFAULT,
  AUDIT_KIND_TIERS,
  AUDIT_TIERS,
  auditHrefOk,
  auditRepeatUpdate,
  auditTier,
  classifyOveruse,
  groupOveruse,
  isAuditRepeatComment,
  overusePrevention,
  tokenBaselines,
} from "../src/audit.ts";

describe("auditHrefOk", () => {
  it("refuses a backslash path that URL parsing would send to another origin", () => {
    expect(auditHrefOk("/\\evil.com")).toBe(false);
  });
});

const facts = (over: Partial<Parameters<typeof classifyOveruse>[0]> = {}) => ({
  size: "M" as string | null,
  reviewRounds: 1,
  blocking: 0,
  blockingByCategory: {} as Record<string, number>,
  turns: 40 as number | null,
  ...over,
});

describe("tokenBaselines", () => {
  const sample = (size: string | null, tokens: number) => ({ size, tokens });

  it("uses the default for a size with fewer than five runs", () => {
    const b = tokenBaselines([sample("M", 10), sample("M", 20), sample("M", 30), sample("M", 40)]);
    expect(b.bySize.get("M")).toBeUndefined();
    expect(b.expected("M")).toBe(AUDIT_EXPECTED_TOKENS_DEFAULT);
    expect(b.expected(null)).toBe(AUDIT_EXPECTED_TOKENS_DEFAULT);
  });

  it("takes 1.5 times the median of each size's runs, sizes apart", () => {
    const m = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000].map((t) => sample("M", t));
    const s = [10, 20, 30, 40, 50].map((t) => sample("S", t));
    const b = tokenBaselines([...m, ...s]);
    expect(b.expected("M")).toBe(825);
    expect(b.expected("S")).toBe(45);
    expect(b.expected("L")).toBe(AUDIT_EXPECTED_TOKENS_DEFAULT);
  });

  it("groups runs with no size together", () => {
    const b = tokenBaselines([1, 2, 3, 4, 5].map((t) => sample(null, t * 1000)));
    expect(b.expected(null)).toBe(4500);
    expect(b.expected("M")).toBe(AUDIT_EXPECTED_TOKENS_DEFAULT);
  });
});

describe("classifyOveruse", () => {
  it("calls many rounds or many blocking findings rework churn", () => {
    expect(classifyOveruse(facts({ reviewRounds: 14, blocking: 68 }))).toBe("rework-churn");
    expect(classifyOveruse(facts({ reviewRounds: 2, blocking: 12 }))).toBe("rework-churn");
  });

  it("calls findings about scope or spec a plan that missed files", () => {
    expect(
      classifyOveruse(
        facts({
          reviewRounds: 5,
          blocking: 8,
          blockingByCategory: { scope: 3, spec: 2, style: 3 },
        }),
      ),
    ).toBe("plan-gap");
  });

  it("calls stale or wrong test findings a flaky test loop", () => {
    expect(
      classifyOveruse(
        facts({
          reviewRounds: 5,
          blocking: 6,
          blockingByCategory: { "test-wrong": 2, "test-stale": 2, correctness: 2 },
        }),
      ),
    ).toBe("flaky-test-loop");
  });

  it("calls a large ticket with little rework too wide", () => {
    expect(classifyOveruse(facts({ size: "XL" }))).toBe("wide-ticket");
    expect(classifyOveruse(facts({ size: "L", reviewRounds: 2, blocking: 2 }))).toBe("wide-ticket");
  });

  it("says unexplained when nothing points anywhere", () => {
    expect(classifyOveruse(facts())).toBe("unexplained");
    expect(classifyOveruse(facts({ size: null, turns: null }))).toBe("unexplained");
  });
});

describe("overusePrevention and groupOveruse", () => {
  it("proposes a lesson, a plan rule or a split rule per cause", () => {
    expect(overusePrevention("rework-churn").kind).toBe("lesson");
    expect(overusePrevention("flaky-test-loop").kind).toBe("lesson");
    expect(overusePrevention("plan-gap").kind).toBe("plan-rule");
    expect(overusePrevention("wide-ticket").kind).toBe("split-rule");
    expect(overusePrevention("unexplained").text).not.toBe("");
  });

  it("groups causes that repeat, most runs first, with the prevention", () => {
    const g = groupOveruse([
      { runId: "a", cause: "plan-gap" },
      { runId: "b", cause: "rework-churn" },
      { runId: "c", cause: "rework-churn" },
      { runId: "d", cause: "plan-gap" },
      { runId: "e", cause: "plan-gap" },
    ]);
    expect(g.map((x) => [x.cause, x.runIds, x.prevention.kind])).toEqual([
      ["plan-gap", ["a", "d", "e"], "plan-rule"],
      ["rework-churn", ["b", "c"], "lesson"],
    ]);
  });

  it("proposes nothing for causes that did not repeat", () => {
    expect(
      groupOveruse([
        { runId: "a", cause: "plan-gap" },
        { runId: "b", cause: "wide-ticket" },
      ]),
    ).toEqual([]);
  });
});

describe("audit risk tiers", () => {
  it("gives each item kind its fixed tier", () => {
    expect(AUDIT_KIND_TIERS).toEqual({
      "cli-update": "auto",
      "cli-update-failed": "flight",
      "cli-update-major": "go-ahead",
      "code-health-proposal": "acknowledge",
      "audit-finding": "acknowledge",
      flake: "flight",
      "pr-size-outlier": "flight",
    });
    for (const [kind, tier] of Object.entries(AUDIT_KIND_TIERS)) {
      expect(auditTier(kind)).toBe(tier);
      expect(AUDIT_TIERS).toContain(tier);
    }
  });

  it("makes a kind it does not know Go-ahead, never Auto", () => {
    expect(auditTier("something-new")).toBe("go-ahead");
    expect(auditTier("")).toBe("go-ahead");
    expect(auditTier("constructor")).toBe("go-ahead");
    expect(auditTier("__proto__")).toBe("go-ahead");
  });

  it("keeps cli-update the only Auto kind", () => {
    const auto = Object.entries(AUDIT_KIND_TIERS).filter(([, t]) => t === "auto");
    expect(auto.map(([k]) => k)).toEqual(["cli-update"]);
  });
});

describe("isAuditRepeatComment", () => {
  const report = { id: 99, repoId: "mc", runId: "r", at: 0, verdict: "v", findings: [] };
  const finding = {
    rank: 1,
    area: "crew",
    key: "idle-seats",
    problem: "p",
    evidence: "seats idle",
    cause: "c",
    links: [],
    owner: "flight",
  } as unknown as Parameters<typeof auditRepeatUpdate>[1];

  it("recognises the comment auditRepeatUpdate writes", () => {
    expect(isAuditRepeatComment(auditRepeatUpdate(report, finding))).toBe(true);
  });

  it("refuses other comments, even one that quotes the opening", () => {
    expect(isAuditRepeatComment("Blocked: waits on the key")).toBe(false);
    expect(isAuditRepeatComment("See: Audit report 99 names `idle-seats` again.")).toBe(false);
    expect(isAuditRepeatComment("Audit report 99 names `idle-seats` again, so I stopped.")).toBe(
      false,
    );
    // the opening alone, or with text that is not the evidence line, is not the hub's comment
    expect(isAuditRepeatComment("Audit report 99 names `idle-seats` again.")).toBe(false);
    expect(isAuditRepeatComment("Audit report 99 names `idle-seats` again.\n\nI agree.")).toBe(
      false,
    );
  });
});

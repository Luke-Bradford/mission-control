import { MC_TOOL_NAMES } from "./mcp.ts";
import type { FindingCategory } from "./review.ts";
import type { LoopKind } from "./runtime-model.ts";
import type { AuditSpecBounce, AuditSpecBounceCount } from "./spec-bounce.ts";

/** A merged PR at or above this many changed lines (additions plus deletions) is a size outlier. */
export const AUDIT_PR_OUTLIER_LINES = 800;

/** Files the findings-by-file list keeps, most findings first. */
export const AUDIT_FINDING_FILES = 50;

/** Generated files (lockfiles, build output, snapshots) are left out of findings by file. */
export const isGeneratedFile = (path: string): boolean =>
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|[^/]+\.lock|dist|build|coverage|node_modules)(\/|$)|\.(snap|min\.js|min\.css|map)$/.test(
    path,
  );
/** A seat with this many guard refusals in one UTC day is a refusal spike. */
export const AUDIT_REFUSAL_SPIKE = 10;
/** A run costing at least this many times the range's median run cost is a spend outlier. */
export const AUDIT_SPEND_OUTLIER_FACTOR = 2;
/** The longest window either side of a prompt or model change that the before/after metrics span. */
export const AUDIT_CHANGE_WINDOW_MS = 7 * 86_400_000;

/** Expected input + output tokens of a run whose size has too few recent runs to measure. */
export const AUDIT_EXPECTED_TOKENS_DEFAULT = 400_000;
/** How far back the per-size expected token use looks. */
export const AUDIT_BASELINE_DAYS = 14;
/** Fewest recent runs of a size before its own expected use replaces the default. */
export const AUDIT_BASELINE_MIN_RUNS = 5;
/** A size's expected token use is this many times the median of its recent runs. */
export const AUDIT_BASELINE_FACTOR = 1.5;
/** Review rounds, or blocking findings, from which a run's overuse is put down to rework. */
export const AUDIT_REWORK_ROUNDS = 4;
export const AUDIT_REWORK_BLOCKING = 10;
/** A cause needs at least this many blocking findings of its categories, and this share of all. */
export const AUDIT_CAUSE_MIN_FINDINGS = 3;
export const AUDIT_CAUSE_MIN_SHARE = 0.4;
/** Ticket sizes that are too wide on their own when they overrun with little rework. */
export const AUDIT_WIDE_SIZES: readonly string[] = ["L", "XL"];

/** What ran a long runner: a crew seat's loop kind, or "observed" for an adopted loop's run. */
export type AuditRunKind = LoopKind | "observed";

export interface AuditPrSize {
  repoId: string;
  number: number;
  ticket: string | null;
  mergedAt: number;
  additions: number;
  deletions: number;
  changedFiles: number;
}

/** One window's metrics around a prompt or model change; a null is a metric with nothing to measure. */
export interface AuditMetrics {
  merged: number;
  reviewFailRate: number | null;
  medianCostPerMergedTicket: number | null;
  reworkRounds: number;
}

export interface AuditChange {
  kind: "prompt" | "model";
  agentId: string;
  /** When the first run with the new value started. */
  at: number;
  /** The previous value, null when the agent's previous run recorded none. */
  from: string | null;
  to: string;
  /** The length of each of the two equal windows. */
  windowMs: number;
  before: AuditMetrics;
  after: AuditMetrics;
}

/** Thresholds for the message-problem rows; `config.yaml` `audit:` can change each one. */
export interface AuditThresholds {
  /** A question that waited longer than this before it was answered or closed. */
  questionWaitMs: number;
  /** A request for the controller that waited longer than this. */
  controllerWaitMs: number;
  /** A ticket whose message text is at least this many times the median ticket's. */
  ticketTextFactor: number;
  /** The same hub notice on one PR this many times. */
  noticeRepeats: number;
}
export const AUDIT_THRESHOLD_DEFAULTS: Readonly<AuditThresholds> = Object.freeze({
  questionWaitMs: 120 * 60_000,
  controllerWaitMs: 240 * 60_000,
  ticketTextFactor: 3,
  noticeRepeats: 3,
});
/** A ticket with less message text than this is never "far more than usual". */
export const AUDIT_TICKET_TEXT_FLOOR = 5_000;
/** The tool rows cover this long before the end of the range. */
export const AUDIT_TOOL_WINDOW_MS = 86_400_000;
/** The tools the design measured, by the name the hub's `/mcp` endpoint serves. */
export const AUDIT_MEASURED_TOOLS = [
  MC_TOOL_NAMES.reportFindings,
  MC_TOOL_NAMES.reportEvidence,
  MC_TOOL_NAMES.readTicket,
  MC_TOOL_NAMES.previewBrowser,
] as const;

/** Routine hub events Audit watches for an unexpected silence. */
export const SILENCE_WATCHED_EVENTS = [
  {
    kind: "merged-pr-review-recorded",
    label: "Merged PR review recording",
    gapMs: 24 * 60 * 60_000,
  },
  { kind: "screenshot-captured", label: "Screenshot capture", gapMs: 24 * 60 * 60_000 },
  { kind: "flight-tool-succeeded", label: "FLIGHT tool success", gapMs: 6 * 60 * 60_000 },
  { kind: "ci-result-observed", label: "CI result observation", gapMs: 6 * 60 * 60_000 },
  { kind: "seat-run-started", label: "Seat run start", gapMs: 6 * 60 * 60_000 },
] as const;
export type SilenceWatchedEventKind = (typeof SILENCE_WATCHED_EVENTS)[number]["kind"];

/** What a row in Audit's list of things to improve is about. */
export const AUDIT_IMPROVEMENT_KINDS = [
  "question-asked-back",
  "question-waited",
  "delivered-after-run-ended",
  "chatter",
  "repeat-notice",
  "controller-request-waited",
  "ticket-message-volume",
  "tool-usage",
] as const;
export type AuditImprovementKind = (typeof AUDIT_IMPROVEMENT_KINDS)[number];

/** One row in Audit's list of things to improve, worked out by hub code from its own records. */
export interface AuditImprovement {
  kind: AuditImprovementKind;
  /** What the row is about; one row per kind and subject. */
  subject: string;
  /** The ticket it links to (`repo#n`, or `#n` as stored), null for a tool row. */
  ticket: string | null;
  /** The PR it links to, when it is about one. */
  pr: number | null;
  /** One plain line. */
  detail: string;
  at: number;
  /** A tool row's figures for the 24 hours up to the range end. */
  calls?: number;
  chars?: number;
}

/** Why a bug got past the PR that introduced it, worked out from the hub's own records. */
export const BUG_MISSED_REASONS = ["requirement", "test", "review", "none"] as const;
export type BugMissedReason = (typeof BUG_MISSED_REASONS)[number];

/** A closed bug traced to the commit and PR that introduced it. */
export interface AuditBugEscape {
  repoId: string;
  /** The bug ticket's number. */
  issue: number;
  /** When the bug was filed. */
  filedAt: number;
  /** The merged PR that fixed it. */
  fixPr: number;
  /** The commit that introduced the bug. */
  commit: string;
  /** The PR that commit came in on; null when git names none. */
  introducedPr: number | null;
  /** When that PR was merged. */
  mergedAt: number;
  missed: BugMissedReason;
  /** Time from that merge to the bug being filed, in ms. */
  discoveryMs: number;
}

/** The `/api/audit` response for one range. */
export interface AuditView {
  range: { since: number; until: number };
  longRunners: {
    runId: string;
    agentId: string;
    ticket: string | null;
    startedAt: number;
    /** The three fields below are always set by the server; optional so web fixtures built before them type-check. */
    /** Null while the run is open. */
    endedAt?: number | null;
    /** Null when the run's agent is no longer configured. */
    kind?: AuditRunKind | null;
    /** False for observed-loop runs, watch runs, and open runs no seat holds (stale records). */
    actionable?: boolean;
    durationMs: number;
  }[];
  deathLoops: { runId: string; agentId: string | null; parks: number }[];
  reworkRounds: { runId: string; agentId: string | null; rounds: number; maxRound: number }[];
  refusalsByRule: { rule: string; count: number }[];
  /** Refusals per seat, run and rule, so the page can link to the Agent page and the run trace. */
  refusals: { agentId: string; runId: string | null; rule: string; count: number }[];
  refusalSpikes: { agentId: string; day: number; count: number }[];
  spendOutliers: { runId: string; agentId: string; ticket: string | null; costUsd: number }[];
  questions: { asked: number; answered: number; answerMs: number | null };
  costPerMergedTicket: { ticket: string; costUsd: number | null }[];
  modelPromptTimeline: {
    at: number;
    model: string | null;
    accountId: string | null;
    effort: string | null;
    promptHash: string | null;
  }[];
  prSizes: { prs: AuditPrSize[]; outliers: AuditPrSize[] };
  /**
   * Every PR merged in range, counted per UTC day (`day` is the day's start), oldest first. Unlike
   * `prSizes` it is never cut, so its total is the range's merge count. The server always sets it;
   * optional so web fixtures built before it type-check.
   */
  mergedPerDay?: {
    day: number;
    merged: number;
    /** Of `merged`: no hub review on record, then by the highest reported round (3 is round 3 or later). */
    noReview: number;
    round1: number;
    round2: number;
    round3: number;
  }[];
  /** Files with blocking findings in range; `touches` is merged PRs in range whose stored diff names the file (0: unknown). */
  findingFiles?: { file: string; findings: number; touches: number }[];
  /** Long back-and-forth between two seats on one ticket. */
  chatter: { from: string; to: string; ticket: string; rounds: number }[];
  /** Checks that failed, then passed on the same head; kept for FLIGHT_SIGNAL_KEEP_MS only. */
  flakes: { key: string; count: number; lastAt: number }[];
  changes: AuditChange[];
  /**
   * Runs in range that passed their expected token use, each with why, and the causes repeated
   * across them (two or more runs with the same cause) with a prevention to propose. They are findings: no run is stopped for this.
   * The server always sets it; optional so web fixtures built before it type-check.
   */
  tokenOveruse?: {
    runs: AuditTokenOveruse[];
    groups: AuditOveruseGroup[];
    /** Expected input + output tokens per size, from the last `AUDIT_BASELINE_DAYS` days; `""` is no size. */
    expected: { size: string | null; tokens: number; measured: boolean }[];
  };
  /**
   * Reviewed PRs in range by how many review rounds they took, and the late findings (round 2 or
   * later, on a file unchanged since the previous review) per reviewer seat and model. Only blocking
   * findings (Critical, Important) count, and a finding the reviewer held from the last round is not late.
   * The server always sets it; optional so web fixtures built before it type-check.
   */
  reviewRounds?: {
    prs: { rounds: number; count: number }[];
    late: { seatId: string; model: string | null; findings: number; late: number }[];
  };
  /** Items recorded in range, each with its risk tier. The server always sets it; optional so web fixtures built before it type-check. */
  items?: AuditItem[];
  /**
   * Message problems and the four measured report tools, each linked to its ticket or PR. The
   * server always sets it; optional so web fixtures built before it type-check.
   */
  improvements?: AuditImprovement[];
  /**
   * Bugs filed in range that are closed with a merged fix, each traced to the commit and PR that
   * introduced it, newest first. The server always sets it; optional so web fixtures built before it type-check.
   */
  bugEscapes?: AuditBugEscape[];
  /**
   * PRs whose review failed on spec (not only quality), by cause, and the rounds per cause over
   * 7 and 30 days up to the range end. The server always sets it; optional so web fixtures built before it type-check.
   */
  specBounces?: { rows: AuditSpecBounce[]; counts: AuditSpecBounceCount[] };
  /** Empty, in its final shape, until SURGEON proposals are stored. */
  surgeonProposals: { id: string; at: number; summary: string }[];
  /** Lists the server cut to AUDIT_LIST_CAP, by name, with how many each held; absent when none was cut. */
  capped?: Record<string, number>;
}

/** Who may act on an Audit item: nobody (the hub does), FLIGHT, an operator acknowledgement, or an operator go-ahead. */
export const AUDIT_TIERS = ["auto", "flight", "acknowledge", "go-ahead"] as const;
export type AuditTier = (typeof AUDIT_TIERS)[number];

/** The fixed tier of each item kind. Only a patch or minor CLI update is Auto. */
export const AUDIT_KIND_TIERS: Readonly<Record<string, AuditTier>> = Object.freeze({
  "cli-update": "auto",
  "cli-update-failed": "flight",
  "cli-update-major": "go-ahead",
  "code-health-proposal": "acknowledge",
  "audit-finding": "acknowledge",
  flake: "flight",
  "pr-size-outlier": "flight",
});

/** The tier of an item kind; a kind not listed is Go-ahead, never Auto. */
export function auditTier(kind: string): AuditTier {
  return Object.hasOwn(AUDIT_KIND_TIERS, kind) ? AUDIT_KIND_TIERS[kind] : "go-ahead";
}

/** A stored Audit item: something the hub did or needs decided, with the tier that says who acts on it. */
export interface AuditItem {
  id: number;
  kind: string;
  /** What the item is about, e.g. `claude@2.1.5`; one item per kind and subject. */
  subject: string;
  tier: AuditTier;
  /** `done` when the hub finished it (an applied update), `open` while someone must act. */
  state: "done" | "open";
  detail: string;
  at: number;
}

/** A list in the audit response holds at most this many rows (until the Audit page is redesigned). */
export const AUDIT_LIST_CAP = 50;

/** The audit with each list cut to AUDIT_LIST_CAP, and `capped` naming the lists it cut. */
export function capAudit(audit: AuditView): AuditView {
  const capped: Record<string, number> = {};
  const cut = <T>(name: string, list: T[]): T[] => {
    if (list.length <= AUDIT_LIST_CAP) return list;
    capped[name] = list.length;
    return list.slice(0, AUDIT_LIST_CAP);
  };
  const out: AuditView = {
    ...audit,
    longRunners: cut("longRunners", audit.longRunners),
    deathLoops: cut("deathLoops", audit.deathLoops),
    reworkRounds: cut("reworkRounds", audit.reworkRounds),
    refusalsByRule: cut("refusalsByRule", audit.refusalsByRule),
    refusals: cut("refusals", audit.refusals),
    refusalSpikes: cut("refusalSpikes", audit.refusalSpikes),
    spendOutliers: cut("spendOutliers", audit.spendOutliers),
    costPerMergedTicket: cut("costPerMergedTicket", audit.costPerMergedTicket),
    modelPromptTimeline: cut("modelPromptTimeline", audit.modelPromptTimeline),
    prSizes: {
      prs: cut("prSizes.prs", audit.prSizes.prs),
      outliers: cut("prSizes.outliers", audit.prSizes.outliers),
    },
    chatter: cut("chatter", audit.chatter),
    flakes: cut("flakes", audit.flakes),
    changes: cut("changes", audit.changes),
    surgeonProposals: cut("surgeonProposals", audit.surgeonProposals),
    ...(audit.specBounces === undefined
      ? {}
      : {
          specBounces: {
            ...audit.specBounces,
            rows: cut("specBounces.rows", audit.specBounces.rows),
          },
        }),
    ...(audit.items === undefined ? {} : { items: cut("items", audit.items) }),
    ...(audit.bugEscapes === undefined ? {} : { bugEscapes: cut("bugEscapes", audit.bugEscapes) }),
    ...(audit.improvements === undefined
      ? {}
      : { improvements: cut("improvements", audit.improvements) }),
  };
  return Object.keys(capped).length === 0 ? audit : { ...out, capped };
}

export const AUDIT_OVERUSE_CAUSES = [
  "plan-gap",
  "flaky-test-loop",
  "rework-churn",
  "wide-ticket",
  "unexplained",
] as const;
export type AuditOveruseCause = (typeof AUDIT_OVERUSE_CAUSES)[number];

/** What would prevent a repeat: a lesson for the seats, a rule for plans, or a rule for splitting tickets. */
export interface AuditPrevention {
  kind: "lesson" | "plan-rule" | "split-rule";
  text: string;
}

/** What the run's reviews and transcript say about it, the input to `classifyOveruse`. */
export interface AuditOveruseFacts {
  size: string | null;
  reviewRounds: number;
  blocking: number;
  /** Blocking findings per category; `uncategorised` for those with none. */
  blockingByCategory: Partial<Record<FindingCategory | "uncategorised", number>>;
  turns: number | null;
}

/** One run that passed its expected token use. Raised by Audit; nothing stops the run. */
export interface AuditTokenOveruse extends AuditOveruseFacts {
  runId: string;
  agentId: string;
  ticket: string | null;
  startedAt: number;
  /** False while the run is open. */
  ended: boolean;
  /** Input + output tokens, the figure the budget counts. */
  tokens: number;
  /** Input tokens not served from cache. */
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  /** The size's expected input + output tokens. */
  expected: number;
  cause: AuditOveruseCause;
  prevention: AuditPrevention;
}

/** Runs that share a cause, with the prevention to propose for all of them. */
export interface AuditOveruseGroup {
  cause: AuditOveruseCause;
  runIds: string[];
  prevention: AuditPrevention;
}

/** Expected input + output tokens per ticket size. */
export interface TokenBaselines {
  /** Sizes with enough recent runs to measure; the key `""` is runs with no size. */
  bySize: ReadonlyMap<string, number>;
  expected(size: string | null): number;
}

/** The median of `sorted` (ascending, not empty). */
function medianOf(sorted: number[]): number {
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Expected token use per size: `AUDIT_BASELINE_FACTOR` times the median of the given recent runs of that size, or
 * `AUDIT_EXPECTED_TOKENS_DEFAULT` for a size with fewer than `AUDIT_BASELINE_MIN_RUNS` of them.
 */
export function tokenBaselines(samples: { size: string | null; tokens: number }[]): TokenBaselines {
  const bySize = new Map<string, number[]>();
  for (const s of samples)
    bySize.set(s.size ?? "", [...(bySize.get(s.size ?? "") ?? []), s.tokens]);
  const measured = new Map<string, number>();
  for (const [size, tokens] of bySize) {
    if (tokens.length >= AUDIT_BASELINE_MIN_RUNS) {
      measured.set(
        size,
        Math.round(AUDIT_BASELINE_FACTOR * medianOf(tokens.sort((a, b) => a - b))),
      );
    }
  }
  return {
    bySize: measured,
    expected: (size) => measured.get(size ?? "") ?? AUDIT_EXPECTED_TOKENS_DEFAULT,
  };
}

/** The likeliest reason a run passed its expected token use, from what its reviews found. */
export function classifyOveruse(f: AuditOveruseFacts): AuditOveruseCause {
  const inCategories = (...categories: FindingCategory[]): boolean => {
    const n = categories.reduce((sum, c) => sum + (f.blockingByCategory[c] ?? 0), 0);
    return n >= AUDIT_CAUSE_MIN_FINDINGS && n >= f.blocking * AUDIT_CAUSE_MIN_SHARE;
  };
  if (inCategories("scope", "spec")) return "plan-gap";
  if (inCategories("test-wrong", "test-stale")) return "flaky-test-loop";
  if (f.reviewRounds >= AUDIT_REWORK_ROUNDS || f.blocking >= AUDIT_REWORK_BLOCKING) {
    return "rework-churn";
  }
  if (f.size !== null && AUDIT_WIDE_SIZES.includes(f.size)) return "wide-ticket";
  return "unexplained";
}

const PREVENTIONS: Record<AuditOveruseCause, AuditPrevention> = {
  "rework-churn": {
    kind: "lesson",
    text: "Run the repo's lint, typecheck and the tests the change touches before reporting, and fix every category of finding a review names across the whole change, not only the line it points at.",
  },
  "flaky-test-loop": {
    kind: "lesson",
    text: "When a test is wrong, stale or flaky, fix or quarantine it once with a note on the ticket rather than re-running it across review rounds.",
  },
  "plan-gap": {
    kind: "plan-rule",
    text: "A plan lists every file the change touches, including docs and callers, and the acceptance checks each one needs, before code starts.",
  },
  "wide-ticket": {
    kind: "split-rule",
    text: "Split a Size L or XL ticket into tickets of Size M or smaller before it is picked up.",
  },
  unexplained: {
    kind: "lesson",
    text: "Read the run's trace for what used the turns; there is not enough review data to name a cause.",
  },
};

/** The prevention to propose for a cause. */
export function overusePrevention(cause: AuditOveruseCause): AuditPrevention {
  return PREVENTIONS[cause];
}

/** Causes that repeat across at least two runs, the most runs first. */
export function groupOveruse(
  runs: { runId: string; cause: AuditOveruseCause }[],
): AuditOveruseGroup[] {
  const byCause = new Map<AuditOveruseCause, string[]>();
  for (const r of runs) byCause.set(r.cause, [...(byCause.get(r.cause) ?? []), r.runId]);
  return [...byCause]
    .filter(([, runIds]) => runIds.length >= 2)
    .map(([cause, runIds]) => ({ cause, runIds, prevention: overusePrevention(cause) }))
    .sort((a, b) => b.runIds.length - a.runIds.length);
}

// ---------- the AUDIT seat's report ----------

/** What the auditor looks at; each finding names one. */
export const AUDIT_REPORT_AREAS = ["flow", "flight", "qa", "prompts", "spend"] as const;
export type AuditReportArea = (typeof AUDIT_REPORT_AREAS)[number];
/** Who acts on a finding. */
export const AUDIT_REPORT_OWNERS = ["flight", "operator"] as const;
export type AuditReportOwner = (typeof AUDIT_REPORT_OWNERS)[number];

/** The most findings one report holds, and links one finding holds. */
export const AUDIT_REPORT_FINDINGS_MAX = 10;
export const AUDIT_REPORT_LINKS_MAX = 5;
/** The most rows any list in the auditor's pack holds. */
export const AUDIT_PACK_ROWS_MAX = 20;
/** The findings FLIGHT's wake carries. */
export const AUDIT_FLIGHT_TOP = 3;
/** The auditor's default interval, and the range the setting may take. */
export const AUDIT_EVERY_HOURS_DEFAULT = 4;
export const AUDIT_EVERY_HOURS_MIN = 1;
export const AUDIT_EVERY_HOURS_MAX = 48;
/** The setting that holds when the AUDIT seat last started (the timer's due check), by seat. */
export const auditStartedKey = (seatId: string): string => `audit-seat-started:${seatId}`;
/** The setting that holds the newest report FLIGHT was told about, by repo. */
export const auditToldKey = (repoId: string): string => `audit-told:${repoId}`;

/** An href a finding may link to: a page of the app or of GitHub. */
export const auditHrefOk = (href: string): boolean => {
  if (href.includes("\\")) return false;
  try {
    const origin = "https://mission-control.invalid";
    const url = new URL(href, origin);
    return (href.startsWith("/") && url.origin === origin) || url.origin === "https://github.com";
  } catch {
    return false;
  }
};

/** A finding key: the measure and what it is about, such as `ci-first-pass:autonomy-engine`. */
export const AUDIT_FINDING_KEY = /^[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)*$/;
export const AUDIT_FINDING_KEY_MAX = 80;
/** The Priority and board column a ticket for a repeated finding is filed with: Backlog, as the ticket is FLIGHT's to settle and no developer can take it from Ready. */
export const AUDIT_REPEAT_PRIORITY = "P1";
export const AUDIT_REPEAT_COLUMN = "Backlog" as const;

export interface AuditReportFinding {
  rank: number;
  area: AuditReportArea;
  /** Names the measure; the same key in two consecutive reports of one area is a repeat. Absent on reports saved before keys. */
  key?: string;
  problem: string;
  evidence: string;
  cause: string;
  links: { label: string; href: string }[];
  owner: AuditReportOwner;
}

export interface AuditReport {
  id: number;
  repoId: string;
  runId: string;
  at: number;
  verdict: string;
  findings: AuditReportFinding[];
}

/** `GET /api/audit/report`: the newest report, and when the next one is due (null: no timer). */
export interface AuditReportView {
  report: AuditReport | null;
  nextDueAt: number | null;
}

export const MC_AUDIT_NOT_AUDIT = "Not saved: report_audit is for the AUDIT seat's run.";
export const MC_AUDIT_ALREADY = "Not saved: this run has already saved its report.";
export const MC_AUDIT_SAVED = "Report saved. Mission Control ends this run now; stop.";
export const auditTooManyText = (n: number): string =>
  `Not saved: ${n} findings is over the limit of ${AUDIT_REPORT_FINDINGS_MAX}. Keep the ones that matter most, then call report_audit again.`;
export const auditBadLinkText = (href: string): string =>
  `Not saved: the link ${href.slice(0, 80)} must start with / (a page of the app) or https://github.com/. Fix it, then call report_audit again.`;
export const auditSecretText = (what: string): string =>
  `Not saved: the report holds a secret (${what}); take it out, then call report_audit again.`;
export const auditNoteText = (written: string, next: string): string =>
  `AUDIT's report, written ${written}. Next by ${next}.`;
export const MC_AUDIT_NO_REPORT =
  "No AUDIT report yet. Until the first one, these are the hub's own checks.";

/** A finding in the report before this one, matched by area and key. */
export const auditRepeatOf = (
  previous: AuditReport | null,
  f: AuditReportFinding,
): AuditReportFinding | null =>
  f.key === undefined
    ? null
    : (previous?.findings.find((p) => p.key === f.key && p.area === f.area) ?? null);

const URL_KIND: Record<string, string> = { issues: "issue", pull: "PR", discussions: "discussion" };

/**
 * Audit's own words as plain text GitHub links to nothing: `#12` reads `issue 12`, `o/r#12`
 * `o/r issue 12`, `GH-12` `issue 12`, an issue or PR link `o/r PR 12`, and `@name` `name`. The
 * GitHub text check refuses a reference to any other item, and a repeat must still be filed.
 */
export const auditPlainText = (text: string): string =>
  text
    .replace(
      /(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(issues|pull|discussions)\/(\d+)\S*/gi,
      (_m, o: string, r: string, kind: string, n: string) =>
        `${o}/${r} ${URL_KIND[kind.toLowerCase()] ?? "issue"} ${n}`,
    )
    .replace(/(?<![A-Za-z0-9-])([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)#(\d+)/g, "$1 issue $2")
    .replace(/(?<!\w)(?:#|GH-)(\d+)(?!\w)/gi, "issue $1")
    .replace(/(?<!\w)@(?=[A-Za-z0-9])/g, "");

/** The title of the ticket a repeated finding becomes; `repoId` names the repo it is about. */
export const auditRepeatTitle = (f: AuditReportFinding, repoId: string): string =>
  `Audit finding repeats on ${repoId}: ${auditPlainText(f.problem)}`.slice(0, 120);

const AUDIT_REPEAT_TITLE_PREFIX = "Audit finding repeats on ";
/** A card the hub filed for a repeated Audit finding. */
export const isAuditRepeatTitle = (title: string): boolean =>
  title.startsWith(AUDIT_REPEAT_TITLE_PREFIX);

const AUDIT_REPEAT_NOTE_PREFIX = "audit-repeat:";
/** The note that puts an unlabelled Audit repeat card in FLIGHT's triage (#2578). */
export const auditRepeatNoteKey = (ref: string): string => `${AUDIT_REPEAT_NOTE_PREFIX}${ref}`;
export const isAuditRepeatNoteKey = (key: string): boolean =>
  key.startsWith(AUDIT_REPEAT_NOTE_PREFIX);

/** What the triage item says: the three ways FLIGHT settles the card. */
export const auditRepeatTriageText = (ref: string, title: string, missing: string): string =>
  `${ref} (${title}) is an Audit repeat ticket still in the backlog with ${missing}, so no developer can take it. Settle it now: fold it into an open ticket and close it, label it with one area label${missing.includes("Size") ? " and a Size" : ""} and promote it, or close it with evidence.`;

const evidenceLine = (label: string, report: AuditReport, f: AuditReportFinding): string =>
  `- ${label} (report ${report.id}, ${new Date(report.at).toISOString()}): ${auditPlainText(f.evidence)}`;

/** The body of a new ticket: outcome, evidence from both reports, and when it is done. */
export function auditRepeatBody(
  f: AuditReportFinding,
  repoId: string,
  now: { report: AuditReport; finding: AuditReportFinding },
  before: { report: AuditReport; finding: AuditReportFinding },
): string {
  return [
    "## Outcome",
    `On ${repoId}, the measure \`${f.key}\` (${f.area}) is fixed: ${auditPlainText(f.problem)} Audit's next report no longer names it.`,
    "",
    "## Why",
    `Audit named this finding in two reports in a row. Likely cause, as Audit saw it: ${auditPlainText(f.cause)}`,
    "",
    "## Evidence",
    evidenceLine("Earlier", before.report, before.finding),
    evidenceLine("Latest", now.report, now.finding),
    "",
    "## Done when",
    `- [ ] The measure \`${f.key}\` has moved toward its target, shown by the figures in Audit's next report.`,
    "- [ ] Close this ticket only with a merged change, or a written reason the next Audit report checks.",
    "",
    `Filed by Mission Control from the Audit key \`${f.key}\`.`,
  ].join("\n");
}

/** The comment a later report adds to the ticket that is still open. */
export const auditRepeatUpdate = (report: AuditReport, f: AuditReportFinding): string =>
  `Audit report ${report.id} names \`${f.key}\` again.\n\n${evidenceLine("Latest", report, f)}`;

/** Whether a comment is the one `auditRepeatUpdate` writes. */
export const isAuditRepeatComment = (body: string): boolean =>
  /^Audit report (\d+) names `[^`\n]+` again\.\n\n- Latest \(report \1, \d{4}-\d\d-\d\dT[\d:.]+Z\): /.test(
    body,
  );

/** FLIGHT's message when the GitHub text check holds back a repeat's ticket or comment. */
export const auditRepeatHeldText = (
  repoId: string,
  key: string,
  issue: number | null,
  reportId: number,
  problem: string,
): string =>
  `Audit report ${reportId} on ${repoId}: the ${issue === null ? "ticket" : `comment on issue ${issue}`} for the repeated finding \`${key}\` was not written to GitHub, because the text check found: ${problem}. Write it by hand from the report; the hub tries again at the next report.`;

/** The comment when a report no longer names the finding. */
export const auditRepeatResolved = (report: AuditReport, key: string): string =>
  `Resolved: Audit report ${report.id} (${new Date(report.at).toISOString()}) no longer names \`${key}\`.`;

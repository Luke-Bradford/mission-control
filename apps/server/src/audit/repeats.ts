import {
  AUDIT_REPEAT_COLUMN,
  AUDIT_REPEAT_PRIORITY,
  type AuditReport,
  auditRepeatBody,
  auditRepeatOf,
  auditRepeatResolved,
  auditRepeatTitle,
  auditRepeatUpdate,
} from "@mc/core";
import type { CcConfig } from "../config.ts";
import type { Move, MoveResult } from "../github/board.ts";
import type { GhRunner } from "../mcp/gh.ts";
import type { Store } from "../store.ts";

export interface AuditRepeatDeps {
  config: CcConfig;
  store: Store;
  gh: GhRunner;
  /** The folder gh runs in. */
  cwd: string;
  board: {
    move: (m: Move) => Promise<MoveResult>;
    edit?: (repoId: string, issue: number, fields: { priority?: string }) => Promise<MoveResult>;
  };
  /** False while GitHub writes are off or the operator is away: nothing is filed this pass. */
  canWrite: () => boolean;
  now: () => number;
  log?: (line: string) => void;
}

/** The run id the board records for a card the hub moves on Audit's behalf. */
const moveRunId = (reportId: number): string => `audit:${reportId}`;

/**
 * Files the tickets a saved Audit report calls for. A finding with a key that the previous report
 * also named (same area and key) becomes a ticket on the repo's board, P1 in Ready, with both
 * reports' evidence. While that ticket is open each later report that names the key comments on
 * it instead of opening another, and a report that stops naming it comments "resolved". A
 * failure is logged and leaves the report as saved; the next report tries again.
 */
export async function fileAuditRepeats(i: AuditRepeatDeps, report: AuditReport): Promise<void> {
  const { store, gh, cwd } = i;
  const repo = i.config.repos.find((r) => r.id === report.repoId);
  if (repo === undefined || !i.canWrite()) return;
  const previous = store.auditReportBefore(report.repoId, report.id);
  const open = new Map(
    store
      .auditTickets(report.repoId)
      .filter((t) => t.state === "open")
      .map((t) => [t.key, t]),
  );
  const comment = async (issue: number, body: string): Promise<boolean> => {
    const r = await gh(
      ["issue", "comment", String(issue), `--repo=${repo.github}`, `--body=${body}`],
      {
        cwd,
      },
    );
    if (r.code !== 0)
      i.log?.(`audit: gh issue comment ${issue} failed (${String(r.code)}): ${r.stderr}`);
    return r.code === 0;
  };
  const named = new Set<string>();
  for (const f of report.findings) {
    if (f.key === undefined || named.has(f.key)) continue;
    named.add(f.key);
    const ticket = open.get(f.key);
    try {
      if (ticket !== undefined) {
        if (await comment(ticket.issue, auditRepeatUpdate(report, f)))
          store.updateAuditTicket(report.repoId, f.key, { reportId: report.id, at: i.now() });
        continue;
      }
      const before = auditRepeatOf(previous, f);
      if (previous === null || before === null) continue;
      const created = await gh(
        [
          "issue",
          "create",
          `--repo=${repo.github}`,
          `--title=${auditRepeatTitle(f)}`,
          `--body=${auditRepeatBody(f, { report, finding: f }, { report: previous, finding: before })}`,
        ],
        { cwd },
      );
      if (created.code !== 0) {
        i.log?.(`audit: gh issue create failed (${String(created.code)}): ${created.stderr}`);
        continue;
      }
      const url = created.stdout.trim().split("\n").pop() ?? "";
      const number = new RegExp(`^https://github\\.com/${repo.github}/issues/(\\d+)$`, "i").exec(
        url,
      )?.[1];
      if (number === undefined) {
        i.log?.(`audit: gh issue create gave no issue URL: ${url}`);
        continue;
      }
      const issue = Number(number);
      // recorded at once: whatever fails below, the next report updates this ticket, never opens a second
      store.openAuditTicket({
        repoId: report.repoId,
        key: f.key,
        issue,
        reportId: report.id,
        at: i.now(),
      });
      const [owner = ""] = repo.github.split("/");
      const added = await gh(
        ["project", "item-add", String(repo.project), `--owner=${owner}`, `--url=${url}`],
        { cwd },
      );
      if (added.code !== 0) {
        i.log?.(`audit: gh project item-add failed for #${issue}: ${added.stderr}`);
        continue;
      }
      // a draft repo's board is never written
      if (repo.autonomy !== "merge") continue;
      const edited = await i.board.edit?.(repo.id, issue, { priority: AUDIT_REPEAT_PRIORITY });
      if (!edited?.ok)
        i.log?.(
          `audit: setting Priority on #${issue} failed: ${edited?.reason ?? "no board edit"}`,
        );
      const moved = await i.board.move({
        runId: moveRunId(report.id),
        repoId: repo.id,
        issue,
        column: AUDIT_REPEAT_COLUMN,
      });
      if (!moved.ok)
        i.log?.(`audit: moving #${issue} to ${AUDIT_REPEAT_COLUMN} failed: ${moved.reason}`);
    } catch (e) {
      i.log?.(`audit: filing ${f.key} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  for (const [key, ticket] of open) {
    if (named.has(key)) continue;
    try {
      if (await comment(ticket.issue, auditRepeatResolved(report, key)))
        store.updateAuditTicket(report.repoId, key, {
          reportId: report.id,
          at: i.now(),
          state: "resolved",
        });
    } catch (e) {
      i.log?.(`audit: resolving ${key} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

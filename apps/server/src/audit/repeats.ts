import {
  AUDIT_REPEAT_COLUMN,
  AUDIT_REPEAT_PRIORITY,
  type AuditReport,
  auditRepeatBody,
  auditRepeatHeldText,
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
  /** The problem with `text` as GitHub text (secret, mention, cross-repo reference), else null. */
  textAllowed: (text: string, repo: string, issue: number | null) => Promise<string | null>;
  /** Tells FLIGHT what the text check held back, so a skipped repeat is seen, not only logged. */
  tellFlight?: (text: string) => Promise<void>;
  now: () => number;
  log?: (line: string) => void;
}

type Repo = CcConfig["repos"][number];

/**
 * The repo a key's ticket belongs to: the first configured repo the key names after its measure
 * (`ci-first-pass:autonomy-engine` in any repo's report is autonomy-engine's), else the reporting
 * repo. Its tickets are held under that repo, so a key has one ticket whichever repo reports it.
 * Keys are lowercase, so the repo id is matched whatever its case (`ebull` names eBull).
 */
const auditKeyRepo = (config: CcConfig, key: string, reporting: Repo): Repo => {
  const [, ...named] = key.split(":");
  for (const id of named) {
    const r = config.repos.find((x) => x.id.toLowerCase() === id.toLowerCase());
    if (r !== undefined) return r;
  }
  return reporting;
};

/** The run id the board records for a card the hub moves on Audit's behalf. */
const moveRunId = (reportId: number): string => `audit:${reportId}`;

/**
 * Files the tickets a saved Audit report calls for. A finding with a key that the previous report
 * also named (same area and key) becomes a ticket on the repo's board, P1 in Ready, with both
 * reports' evidence; a key that names another configured repo goes to that repo's board. While
 * that ticket is open each later report that names the key comments on it instead of opening
 * another, and a report that stops naming it comments "resolved". A failure is logged and leaves
 * the report as saved; the next report tries again.
 */
export async function fileAuditRepeats(i: AuditRepeatDeps, report: AuditReport): Promise<void> {
  const { store, gh, cwd } = i;
  const reporting = i.config.repos.find((r) => r.id === report.repoId);
  if (reporting === undefined || !i.canWrite()) return;
  const previous = store.auditReportBefore(report.repoId, report.id);
  /** The open ticket for a key, held under the repo the key belongs to. */
  const openTicket = (repo: Repo, key: string) =>
    store.auditTickets(repo.id).find((t) => t.state === "open" && t.key === key);
  /** True when `text` may go to GitHub; otherwise logs why, tells FLIGHT, and the write is skipped. */
  const allowed = async (
    repo: Repo,
    text: string,
    issue: number | null,
    key: string,
  ): Promise<boolean> => {
    const problem = await i.textAllowed(text, repo.github, issue);
    if (problem === null) return true;
    i.log?.(`audit: not written to GitHub, ${problem}`);
    await i
      .tellFlight?.(auditRepeatHeldText(repo.id, key, issue, report.id, problem))
      .catch((e: unknown) => {
        i.log?.(`audit: telling FLIGHT failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    return false;
  };
  const comment = async (
    repo: Repo,
    issue: number,
    body: string,
    key: string,
  ): Promise<boolean> => {
    if (!(await allowed(repo, body, issue, key))) return false;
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
  /** Priority P1 and the Ready column, on a repo whose board the hub writes. */
  const toReady = async (repo: Repo, issue: number, reportId: number): Promise<void> => {
    // a draft repo's board is never written
    if (repo.autonomy !== "merge") return;
    const edited = await i.board.edit?.(repo.id, issue, { priority: AUDIT_REPEAT_PRIORITY });
    if (!edited?.ok)
      i.log?.(`audit: setting Priority on #${issue} failed: ${edited?.reason ?? "no board edit"}`);
    const moved = await i.board.move({
      runId: moveRunId(reportId),
      repoId: repo.id,
      issue,
      column: AUDIT_REPEAT_COLUMN,
    });
    if (!moved.ok)
      i.log?.(`audit: moving #${issue} to ${AUDIT_REPEAT_COLUMN} failed: ${moved.reason}`);
  };
  /** Whether GitHub says the issue is closed; an unreadable answer counts as open. */
  const isClosed = async (repo: Repo, issue: number): Promise<boolean> => {
    const r = await gh(
      ["issue", "view", String(issue), `--repo=${repo.github}`, "--json", "state"],
      {
        cwd,
      },
    );
    if (r.code !== 0) return false;
    try {
      return (JSON.parse(r.stdout) as { state?: string }).state === "CLOSED";
    } catch {
      return false;
    }
  };
  const named = new Set<string>();
  for (const f of report.findings) {
    if (f.key === undefined || named.has(f.key)) continue;
    named.add(f.key);
    const repo = auditKeyRepo(i.config, f.key, reporting);
    const ticket = openTicket(repo, f.key);
    try {
      if (ticket !== undefined) {
        const text = auditRepeatUpdate(report, f);
        // a ticket closed without the measure moving has no owner: it goes back to Ready
        if (await isClosed(repo, ticket.issue)) {
          if (!(await allowed(repo, text, ticket.issue, f.key))) continue;
          const r = await gh(
            ["issue", "reopen", String(ticket.issue), `--repo=${repo.github}`, `--comment=${text}`],
            { cwd },
          );
          if (r.code !== 0) {
            i.log?.(
              `audit: gh issue reopen ${ticket.issue} failed (${String(r.code)}): ${r.stderr}`,
            );
            continue;
          }
          store.updateAuditTicket(repo.id, f.key, { reportId: report.id, at: i.now() });
          await toReady(repo, ticket.issue, report.id);
          continue;
        }
        if (await comment(repo, ticket.issue, text, f.key))
          store.updateAuditTicket(repo.id, f.key, { reportId: report.id, at: i.now() });
        continue;
      }
      const before = auditRepeatOf(previous, f);
      if (previous === null || before === null) continue;
      const title = auditRepeatTitle(f);
      const body = auditRepeatBody(
        f,
        { report, finding: f },
        { report: previous, finding: before },
      );
      if (!(await allowed(repo, `${title}\n\n${body}`, null, f.key))) continue;
      const created = await gh(
        ["issue", "create", `--repo=${repo.github}`, `--title=${title}`, `--body=${body}`],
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
        repoId: repo.id,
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
      await toReady(repo, issue, report.id);
    } catch (e) {
      i.log?.(`audit: filing ${f.key} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // a ticket is resolved only by the repo whose report last named its key, so a repo that never
  // named it (a ticket filed on its board from another repo's reports) cannot close it falsely
  for (const repo of i.config.repos) {
    for (const ticket of store.auditTickets(repo.id)) {
      if (ticket.state !== "open" || named.has(ticket.key)) continue;
      if (store.auditReportById(ticket.lastReportId)?.repoId !== reporting.id) continue;
      const key = ticket.key;
      try {
        if (await comment(repo, ticket.issue, auditRepeatResolved(report, key), key))
          store.updateAuditTicket(repo.id, key, {
            reportId: report.id,
            at: i.now(),
            state: "resolved",
          });
      } catch (e) {
        i.log?.(`audit: resolving ${key} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}

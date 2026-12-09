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
import type { AuditTicket } from "../store/audit.ts";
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

/** The issue number in a gh URL for an issue on `repo`, or null. */
const issueOf = (repo: Repo, url: string): number | null => {
  const n = new RegExp(`^https://github\\.com/${repo.github}/issues/(\\d+)$`, "i").exec(url)?.[1];
  return n === undefined ? null : Number(n);
};

/**
 * Files the tickets a saved Audit report calls for. A finding with a key that the previous report
 * also named (same area and key) becomes a ticket on the hub repo's board, P1 in Backlog, with both
 * reports' evidence and the repo the key names: Audit's findings are FLIGHT's and the operator's,
 * so they never sit on a product repo's board, where only developer seats take work. (With no hub
 * repo known, the ticket goes on the board of the repo the key names.) While that ticket is open
 * each later report that names the key comments on it instead of opening another, and a report that
 * stops naming it comments "resolved". An open ticket filed on a product repo before this is
 * transferred to the hub repo first. A failure is logged and leaves the report as saved; the next
 * report tries again.
 */
export async function fileAuditRepeats(i: AuditRepeatDeps, report: AuditReport): Promise<void> {
  const { store, gh, cwd } = i;
  const reporting = i.config.repos.find((r) => r.id === report.repoId);
  if (reporting === undefined || !i.canWrite()) return;
  const previous = store.auditReportBefore(report.repoId, report.id);
  const hub = i.config.repos.find((r) => r.id === i.config.hubRepo);
  const repoById = (id: string) => i.config.repos.find((r) => r.id === id);
  /** The open ticket for a key, held under the repo the key belongs to. */
  const openTicket = (repo: Repo, key: string) =>
    store.auditTickets(repo.id).find((t) => t.state === "open" && t.key === key);
  /**
   * True when `text` may go on `filed`'s GitHub; otherwise logs why, tells FLIGHT, and the write is
   * skipped. `repo` is the repo the key names.
   */
  const allowed = async (
    repo: Repo,
    filed: Repo,
    text: string,
    issue: number | null,
    key: string,
  ): Promise<boolean> => {
    const problem = await i.textAllowed(text, filed.github, issue);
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
    filed: Repo,
    issue: number,
    body: string,
    key: string,
  ): Promise<boolean> => {
    if (!(await allowed(repo, filed, body, issue, key))) return false;
    const r = await gh(
      ["issue", "comment", String(issue), `--repo=${filed.github}`, `--body=${body}`],
      {
        cwd,
      },
    );
    if (r.code !== 0)
      i.log?.(`audit: gh issue comment ${issue} failed (${String(r.code)}): ${r.stderr}`);
    return r.code === 0;
  };
  /** Puts the issue on the repo's project board. */
  const addCard = async (repo: Repo, issue: number): Promise<boolean> => {
    const [owner = ""] = repo.github.split("/");
    const url = `https://github.com/${repo.github}/issues/${issue}`;
    const added = await gh(
      ["project", "item-add", String(repo.project), `--owner=${owner}`, `--url=${url}`],
      { cwd },
    );
    if (added.code !== 0)
      i.log?.(`audit: gh project item-add failed for #${issue}: ${added.stderr}`);
    return added.code === 0;
  };
  /** Priority P1 and the Backlog column, on a repo whose board the hub writes; false when a write failed. */
  const toBacklog = async (repo: Repo, issue: number, reportId: number): Promise<boolean> => {
    // a draft repo's board is never written
    if (repo.autonomy !== "merge") return true;
    // a board with no edit sets no Priority, and that is not retried
    const edited = (await i.board.edit?.(repo.id, issue, { priority: AUDIT_REPEAT_PRIORITY })) ?? {
      ok: true as const,
      changed: false,
    };
    if (!edited.ok) i.log?.(`audit: setting Priority on #${issue} failed: ${edited.reason}`);
    const moved = await i.board.move({
      runId: moveRunId(reportId),
      repoId: repo.id,
      issue,
      column: AUDIT_REPEAT_COLUMN,
    });
    if (!moved.ok)
      i.log?.(`audit: moving #${issue} to ${AUDIT_REPEAT_COLUMN} failed: ${moved.reason}`);
    return edited.ok && moved.ok;
  };
  /**
   * Puts a ticket's issue on `filed`'s board, P1 in Backlog (`add`: the card may not be there yet).
   * Its row stays pending until every write succeeds, so the next report tries again.
   */
  const place = async (
    repo: Repo,
    filed: Repo,
    key: string,
    issue: number,
    add: boolean,
  ): Promise<void> => {
    store.placedAuditTicket(repo.id, key, false);
    if (add && !(await addCard(filed, issue))) return;
    if (await toBacklog(filed, issue, report.id)) store.placedAuditTicket(repo.id, key, true);
  };
  /** The issue as GitHub reads it: its state, its close reason, and its comments' text. Null when unreadable. */
  const readIssue = async (
    repo: Repo,
    issue: number,
  ): Promise<{ state?: string; stateReason?: string; comments?: { body?: string }[] } | null> => {
    const r = await gh(
      [
        "issue",
        "view",
        String(issue),
        `--repo=${repo.github}`,
        "--json",
        "state,stateReason,comments",
      ],
      { cwd },
    );
    if (r.code !== 0) return null;
    try {
      return JSON.parse(r.stdout) as {
        state?: string;
        stateReason?: string;
        comments?: { body?: string }[];
      };
    } catch {
      return null;
    }
  };
  /**
   * The open ticket a duplicate-closed issue points to (the issue number in the "Superseded by #n"
   * comment FLIGHT's close posts), or null when the issue is not closed as a duplicate or that
   * ticket is not open.
   */
  const openReplacement = async (
    repo: Repo,
    view: { stateReason?: string; comments?: { body?: string }[] },
  ): Promise<number | null> => {
    if (view.stateReason !== "DUPLICATE") return null;
    const link = [...(view.comments ?? [])]
      .reverse()
      .map((c) => /\bSuperseded by #(\d+)/.exec(c.body ?? "")?.[1])
      .find((n) => n !== undefined);
    if (link === undefined) return null;
    const replacement = Number(link);
    const next = await readIssue(repo, replacement);
    return next?.state === "OPEN" ? replacement : null;
  };
  /**
   * The open issue on `repo` that already owns the key (its title or body names the key), else
   * null. Tickets FLIGHT wrote have no audit row, so GitHub is asked. A failed read counts as none.
   */
  const ownerOf = async (repo: Repo, key: string): Promise<number | null> => {
    const r = await gh(
      [
        "issue",
        "list",
        `--repo=${repo.github}`,
        "--state=open",
        `--search=${JSON.stringify(key)} in:title,body`,
        "--json",
        "number,title,body",
        "--limit=30",
      ],
      { cwd },
    );
    if (r.code !== 0) return null;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const named = new RegExp(`(^|[^\\w:-])${escaped}($|[^\\w:-])`);
    try {
      const rows = JSON.parse(r.stdout) as { number?: number; title?: string; body?: string }[];
      const hit = rows.find(
        (x) => typeof x.number === "number" && named.test(`${x.title ?? ""}\n${x.body ?? ""}`),
      );
      return hit?.number ?? null;
    } catch {
      return null;
    }
  };
  /**
   * Moves a ticket filed on a product repo to the hub repo: its card comes off that repo's board
   * first, so no developer is left a card it may not take, then the issue is transferred and its
   * row follows. A step that fails leaves the ticket where it is, for the next report.
   */
  /**
   * The issue number on `hub` that `from`'s issue now is, read through the REST API, which follows
   * a transferred issue to its new repo. Null when it is not on the hub or the read fails.
   */
  const onHub = async (hub: Repo, from: Repo, issue: number): Promise<number | null | "unread"> => {
    const r = await gh(["api", `repos/${from.github}/issues/${String(issue)}`], { cwd });
    if (r.code !== 0) return "unread";
    try {
      const url = (JSON.parse(r.stdout) as { html_url?: unknown }).html_url;
      return typeof url === "string" ? issueOf(hub, url) : "unread";
    } catch {
      return "unread";
    }
  };
  /** Records a ticket's issue as hub #`issue` and puts it on the hub's board. */
  const movedToHub = async (
    hub: Repo,
    repo: Repo,
    from: Repo,
    ticket: AuditTicket,
    issue: number,
  ): Promise<void> => {
    store.moveAuditTicket(repo.id, ticket.key, { filedRepo: hub.id, issue, at: i.now() });
    i.log?.(`audit: moved ${from.id} #${ticket.issue} to ${hub.id} #${issue}`);
    await place(repo, hub, ticket.key, issue, true);
  };
  const toHub = async (hub: Repo, repo: Repo, ticket: AuditTicket): Promise<void> => {
    const from = repoById(ticket.filedRepo);
    if (from === undefined) return;
    // a transfer that went through at an earlier report without its number being recorded is
    // recorded now; the old number's card is not touched and the issue is not transferred again
    const already = await onHub(hub, from, ticket.issue);
    if (already === "unread") {
      i.log?.(`audit: reading where ${from.id} #${ticket.issue} lives failed`);
      return;
    }
    if (already !== null) {
      await movedToHub(hub, repo, from, ticket, already);
      return;
    }
    const [owner = ""] = from.github.split("/");
    const url = `https://github.com/${from.github}/issues/${ticket.issue}`;
    // item-add answers with the card's id, whether or not the issue was already on the board
    const card = await gh(
      [
        "project",
        "item-add",
        String(from.project),
        `--owner=${owner}`,
        `--url=${url}`,
        "--format=json",
      ],
      { cwd },
    );
    let id: string | undefined;
    try {
      id = (JSON.parse(card.stdout) as { id?: string }).id;
    } catch {
      id = undefined;
    }
    if (card.code !== 0 || id === undefined) {
      i.log?.(`audit: reading the card of ${from.id} #${ticket.issue} failed: ${card.stderr}`);
      return;
    }
    const deleted = await gh(
      ["project", "item-delete", String(from.project), `--owner=${owner}`, `--id=${id}`],
      { cwd },
    );
    if (deleted.code !== 0) {
      i.log?.(`audit: taking ${from.id} #${ticket.issue} off its board failed: ${deleted.stderr}`);
      return;
    }
    // on success gh prints the new issue's bare URL (cli/cli pkg/cmd/issue/transfer/transfer.go,
    // `fmt.Fprintln(opts.IO.Out, url)`)
    const moved = await gh(
      ["issue", "transfer", String(ticket.issue), hub.github, `--repo=${from.github}`],
      { cwd },
    );
    if (moved.code !== 0) {
      i.log?.(`audit: gh issue transfer ${from.id} #${ticket.issue} failed: ${moved.stderr}`);
      return;
    }
    // with no URL in its output, the new number is read back from GitHub
    const parsed = issueOf(hub, moved.stdout.trim().split("\n").pop() ?? "");
    const issue = parsed ?? (await onHub(hub, from, ticket.issue));
    if (issue === null || issue === "unread") {
      i.log?.(
        `audit: gh issue transfer ${from.id} #${ticket.issue} gave no ${hub.id} issue URL (${moved.stdout.trim()}) and its new number was unread; the next report records it`,
      );
      return;
    }
    await movedToHub(hub, repo, from, ticket, issue);
  };
  // a card that did not reach its board in Backlog at an earlier report: placed now
  for (const repo of i.config.repos)
    for (const ticket of store.auditTickets(repo.id)) {
      if (ticket.state !== "open" || !ticket.boardPending) continue;
      const filed = repoById(ticket.filedRepo);
      if (filed === undefined || (hub !== undefined && filed.id !== hub.id)) continue;
      try {
        await place(repo, filed, ticket.key, ticket.issue, true);
      } catch (e) {
        i.log?.(
          `audit: placing ${ticket.key} failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  if (hub !== undefined)
    for (const repo of i.config.repos)
      for (const ticket of store.auditTickets(repo.id)) {
        if (ticket.state !== "open" || ticket.filedRepo === hub.id) continue;
        try {
          await toHub(hub, repo, ticket);
        } catch (e) {
          i.log?.(
            `audit: moving ${ticket.key} to ${hub.id} failed: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
  const named = new Set<string>();
  for (const f of report.findings) {
    if (f.key === undefined || named.has(f.key)) continue;
    named.add(f.key);
    const repo = auditKeyRepo(i.config, f.key, reporting);
    const ticket = openTicket(repo, f.key);
    try {
      if (ticket !== undefined) {
        const filed = repoById(ticket.filedRepo);
        if (filed === undefined) continue;
        const text = auditRepeatUpdate(report, f);
        // a ticket closed without the measure moving has no owner: it goes back to Backlog
        const view = await readIssue(filed, ticket.issue);
        if (view?.state === "CLOSED") {
          // closed as a duplicate of an open ticket: that ticket owns the fix, so it gets the evidence
          const owner = await openReplacement(filed, view);
          if (owner !== null) {
            if (await comment(repo, filed, owner, text, f.key))
              store.updateAuditTicket(repo.id, f.key, { reportId: report.id, at: i.now() });
            continue;
          }
          if (!(await allowed(repo, filed, text, ticket.issue, f.key))) continue;
          const r = await gh(
            [
              "issue",
              "reopen",
              String(ticket.issue),
              `--repo=${filed.github}`,
              `--comment=${text}`,
            ],
            { cwd },
          );
          if (r.code !== 0) {
            i.log?.(
              `audit: gh issue reopen ${ticket.issue} failed (${String(r.code)}): ${r.stderr}`,
            );
            continue;
          }
          store.updateAuditTicket(repo.id, f.key, { reportId: report.id, at: i.now() });
          await place(repo, filed, f.key, ticket.issue, false);
          continue;
        }
        if (await comment(repo, filed, ticket.issue, text, f.key))
          store.updateAuditTicket(repo.id, f.key, { reportId: report.id, at: i.now() });
        continue;
      }
      const before = auditRepeatOf(previous, f);
      if (previous === null || before === null) continue;
      const filed = hub ?? repo;
      const title = auditRepeatTitle(f, repo.id);
      const body = auditRepeatBody(
        f,
        repo.id,
        { report, finding: f },
        { report: previous, finding: before },
      );
      // a ticket FLIGHT wrote may already own the key: it gets the evidence, and Audit keeps it
      const owner = await ownerOf(filed, f.key);
      if (owner !== null) {
        if (!(await comment(repo, filed, owner, auditRepeatUpdate(report, f), f.key))) continue;
        store.openAuditTicket({
          repoId: repo.id,
          key: f.key,
          issue: owner,
          filedRepo: filed.id,
          reportId: report.id,
          at: i.now(),
        });
        // the owner's card is its own: Audit does not move it to Backlog
        store.placedAuditTicket(repo.id, f.key, true);
        continue;
      }
      if (!(await allowed(repo, filed, `${title}\n\n${body}`, null, f.key))) continue;
      const created = await gh(
        ["issue", "create", `--repo=${filed.github}`, `--title=${title}`, `--body=${body}`],
        { cwd },
      );
      if (created.code !== 0) {
        i.log?.(`audit: gh issue create failed (${String(created.code)}): ${created.stderr}`);
        continue;
      }
      const url = created.stdout.trim().split("\n").pop() ?? "";
      const issue = issueOf(filed, url);
      if (issue === null) {
        i.log?.(`audit: gh issue create gave no issue URL: ${url}`);
        continue;
      }
      // recorded at once: whatever fails below, the next report updates this ticket, never opens a second
      store.openAuditTicket({
        repoId: repo.id,
        key: f.key,
        issue,
        filedRepo: filed.id,
        reportId: report.id,
        at: i.now(),
      });
      await place(repo, filed, f.key, issue, true);
    } catch (e) {
      i.log?.(`audit: filing ${f.key} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // a ticket is resolved only by the repo whose report last named its key, so a repo that never
  // named it (a ticket held under it from another repo's reports) cannot close it falsely
  for (const repo of i.config.repos) {
    for (const ticket of store.auditTickets(repo.id)) {
      if (ticket.state !== "open" || named.has(ticket.key)) continue;
      if (store.auditReportById(ticket.lastReportId)?.repoId !== reporting.id) continue;
      const filed = repoById(ticket.filedRepo);
      if (filed === undefined) continue;
      const key = ticket.key;
      try {
        if (await comment(repo, filed, ticket.issue, auditRepeatResolved(report, key), key))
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

import type { DatabaseSync } from "node:sqlite";
import { type AuditItem, auditTier } from "@mc/core";

/**
 * Records an Audit item once per kind and subject; its tier comes from the kind (unknown kinds
 * are Go-ahead). A repeat leaves the item as it was, except that an open item may become done.
 */
export function recordAuditItem(
  db: DatabaseSync,
  i: {
    kind: string;
    subject: string;
    state: AuditItem["state"];
    detail: string;
    at: number;
  },
): void {
  db.prepare(
    `INSERT INTO audit_items (kind, subject, tier, state, detail, at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(kind, subject) DO UPDATE SET state = excluded.state, detail = excluded.detail
         WHERE audit_items.state = 'open' AND excluded.state = 'done'`,
  ).run(i.kind, i.subject, auditTier(i.kind), i.state, i.detail, i.at);
}

/** Items recorded in range, newest first. */
export function auditItems(db: DatabaseSync, since: number, until: number): AuditItem[] {
  return db
    .prepare(
      `SELECT id, kind, subject, tier, state, detail, at FROM audit_items
         WHERE at >= ? AND at <= ? ORDER BY at DESC, id DESC`,
    )
    .all(since, until) as unknown as AuditItem[];
}
/** Keeps an Audit event's most recent successful occurrence. */
export function recordAuditEvent(db: DatabaseSync, kind: string, at: number): void {
  db.prepare(
    `INSERT INTO audit_events (kind, last_seen_at) VALUES (?, ?)
     ON CONFLICT(kind) DO UPDATE SET last_seen_at = MAX(last_seen_at, excluded.last_seen_at)`,
  ).run(kind, at);
}

/** The observed time of a watched event, or null when the hub has never seen it. */
export function auditEventLastSeen(db: DatabaseSync, kind: string): number | null {
  const row = db.prepare("SELECT last_seen_at FROM audit_events WHERE kind = ?").get(kind) as
    | { last_seen_at: number }
    | undefined;
  return row?.last_seen_at ?? null;
}

/** Opens or clears the one Audit item representing a watched event's current silence. */
export function recordSilenceAlarm(
  db: DatabaseSync,
  subject: string,
  state: AuditItem["state"],
  detail: string,
  at: number,
): void {
  if (state === "done") {
    db.prepare(
      `UPDATE audit_items SET state = 'done', detail = ?, at = ?
       WHERE kind = 'silence-alarm' AND subject = ? AND state = 'open'`,
    ).run(detail, at, subject);
    return;
  }
  db.prepare(
    `INSERT INTO audit_items (kind, subject, tier, state, detail, at) VALUES ('silence-alarm', ?, 'flight', 'open', ?, ?)
     ON CONFLICT(kind, subject) DO UPDATE SET state = 'open', detail = excluded.detail, at = excluded.at`,
  ).run(subject, detail, at);
}

export interface AuditTicket {
  repoId: string;
  key: string;
  issue: number;
  /** The repo whose GitHub holds the issue: the hub repo, or `repoId` for a ticket filed before that. */
  filedRepo: string;
  /** True until the issue is on `filedRepo`'s board in Ready: each report tries again. */
  boardPending: boolean;
  state: "open" | "resolved";
  openedAt: number;
  lastReportId: number;
}

/**
 * Records the ticket filed for a repeated finding; a resolved row for the key is replaced. Its card
 * is pending until `placedAuditTicket` says it is on the board.
 */
export function openAuditTicket(
  db: DatabaseSync,
  t: {
    repoId: string;
    key: string;
    issue: number;
    filedRepo?: string;
    reportId: number;
    at: number;
  },
): void {
  db.prepare(
    `INSERT INTO audit_tickets (repo_id, key, issue, state, opened_at, last_report_id, updated_at, filed_repo, board_pending)
     VALUES (?, ?, ?, 'open', ?, ?, ?, ?, 1)
     ON CONFLICT(repo_id, key) DO UPDATE SET issue = excluded.issue, state = 'open',
       opened_at = excluded.opened_at, last_report_id = excluded.last_report_id,
       updated_at = excluded.updated_at, filed_repo = excluded.filed_repo, board_pending = 1`,
  ).run(t.repoId, t.key, t.issue, t.at, t.reportId, t.at, t.filedRepo ?? null);
}

/** Notes the report that last named an open ticket's finding, or marks the ticket resolved. */
export function updateAuditTicket(
  db: DatabaseSync,
  repoId: string,
  key: string,
  change: { reportId: number; at: number; state?: "resolved" },
): void {
  db.prepare(
    `UPDATE audit_tickets SET last_report_id = ?, updated_at = ?, state = COALESCE(?, state)
     WHERE repo_id = ? AND key = ?`,
  ).run(change.reportId, change.at, change.state ?? null, repoId, key);
}

/**
 * Notes that a ticket's issue was transferred: it is now `issue` on `filedRepo`'s GitHub, and its
 * card there is pending.
 */
export function moveAuditTicket(
  db: DatabaseSync,
  repoId: string,
  key: string,
  to: { filedRepo: string; issue: number; at: number },
): void {
  db.prepare(
    "UPDATE audit_tickets SET filed_repo = ?, issue = ?, updated_at = ?, board_pending = 1 WHERE repo_id = ? AND key = ?",
  ).run(to.filedRepo, to.issue, to.at, repoId, key);
}

/** Marks a ticket's card pending (it must go back to Ready) or placed. */
export function placedAuditTicket(
  db: DatabaseSync,
  repoId: string,
  key: string,
  placed: boolean,
): void {
  db.prepare("UPDATE audit_tickets SET board_pending = ? WHERE repo_id = ? AND key = ?").run(
    placed ? 0 : 1,
    repoId,
    key,
  );
}

/** A repo's tickets for repeated findings, open ones first. */
export function auditTickets(db: DatabaseSync, repoId: string): AuditTicket[] {
  return db
    .prepare(
      `SELECT repo_id AS repoId, key, issue, COALESCE(filed_repo, repo_id) AS filedRepo,
              board_pending AS boardPending, state, opened_at AS openedAt, last_report_id AS lastReportId
         FROM audit_tickets WHERE repo_id = ? ORDER BY state = 'open' DESC, opened_at DESC`,
    )
    .all(repoId)
    .map((r) => ({ ...r, boardPending: r.boardPending === 1 })) as unknown as AuditTicket[];
}

import {
  ciVerdict,
  FLOW_BATCH,
  FLOW_DAYS,
  FLOW_TIMELINE_MAX_PAGES,
  FLOW_TIMELINE_PAGE_SIZE,
  type FlowColumnMove,
  type FlowIssue,
  type FlowPr,
  flowCollector,
  hudColumnOf,
  RATE_LIMIT_SELECTION,
} from "@mc/core";
import type { CcConfig } from "../config.ts";
import type { Store } from "../store.ts";
import {
  CHECK_CONTEXTS,
  call,
  errMsg,
  type Gql,
  GqlError,
  GqlTransportError,
  isObj,
  isTransient,
  ms,
  parseChecks,
  path,
} from "./github.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Four displayed weeks plus up to six days before their Thursday boundary need Ready evidence. */
const REPOSITORY_TELEMETRY_DAYS = (4 + 1) * 7;
/** A flow run may retry this many split batch queries before keeping its cached figures for the hour. */
export const FLOW_SPLIT_RETRY_CAP = 10;
/** Do not start the optional hourly flow read unless this much shared GitHub budget remains. */
export const FLOW_MIN_REMAINING_POINTS = 250;

/** The timeline field; a later page continues from the query's `$after` variable. */
const timelineFields = (paged: boolean) => `timelineItems(first: ${FLOW_TIMELINE_PAGE_SIZE}${
  paged ? ", after: $after" : ""
}, itemTypes: [PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]) {
  nodes { ... on ProjectV2ItemStatusChangedEvent { createdAt status project { number } } }
  pageInfo { hasNextPage endCursor }
}`;
const ISSUE_FIELDS = `title ${timelineFields(false)}`;
const PR_FIELDS = `commits(first: 20) { nodes { commit { ${CHECK_CONTEXTS} } } }`;

type Repo = CcConfig["repos"][number];

/**
 * The aliases a failed query's errors name, when every error is a `NOT_FOUND` whose path is
 * exactly one alias of this batch (`["repository", "aN"]`: GitHub's answer for an issue or PR
 * deleted or transferred since it was listed); null when any error is something else (another
 * type such as FORBIDDEN or INTERNAL, another path, no path), which then fails the batch.
 */
function aliasErrors(e: GqlError, aliases: Set<string>): Set<string> | null {
  if (e.errors.length === 0 || !isObj(e.data)) return null;
  const named = new Set<string>();
  for (const err of e.errors) {
    if (!isObj(err) || err.type !== "NOT_FOUND") return null;
    const p = err.path;
    const alias = Array.isArray(p) && p.length === 2 && p[0] === "repository" ? p[1] : undefined;
    if (typeof alias !== "string" || !aliases.has(alias)) return null;
    named.add(alias);
  }
  return named;
}

/**
 * One query of up to FLOW_BATCH aliased lookups; returns number -> node (null when GitHub has
 * none). An item GitHub reports missing is skipped (null); any other error throws.
 */
async function batch(
  gql: Gql,
  repo: Repo,
  field: "issue" | "pullRequest",
  fields: string,
  numbers: number[],
): Promise<Map<number, unknown>> {
  const [owner = "", name = ""] = repo.github.split("/");
  const aliasOf = (i: number) => `a${i}`;
  const lookups = numbers.map((n, i) => `${aliasOf(i)}: ${field}(number: ${n}) { ${fields} }`);
  let data: unknown;
  let missing = new Set<string>();
  try {
    data = await call(
      gql,
      `query FlowBatch($owner: String!, $name: String!) { ${RATE_LIMIT_SELECTION} repository(owner: $owner, name: $name) { ${lookups.join(" ")} } }`,
      { owner, name },
    );
  } catch (e) {
    if (!(e instanceof GqlError)) throw e;
    const named = aliasErrors(e, new Set(numbers.map((_, i) => aliasOf(i))));
    if (!named) throw e;
    data = e.data;
    missing = named;
  }
  const out = new Map<number, unknown>();
  for (const [i, n] of numbers.entries()) {
    out.set(n, missing.has(aliasOf(i)) ? null : path(data, "repository", aliasOf(i)));
  }
  return out;
}

/**
 * A batch GitHub answers with a 5xx (a query too heavy to finish in time, as with a long issue
 * history) is read again as two halves, down to one lookup. A single lookup that still fails
 * throws, so an outage stops after a few calls rather than trying every item alone.
 */
async function splitBatch(
  gql: Gql,
  repo: Repo,
  field: "issue" | "pullRequest",
  fields: string,
  numbers: number[],
  retries: { used: number },
  isRetry = false,
): Promise<Map<number, unknown>> {
  if (isRetry) {
    if (retries.used >= FLOW_SPLIT_RETRY_CAP)
      throw new Error(`flow split retry cap (${FLOW_SPLIT_RETRY_CAP}) reached`);
    retries.used += 1;
  }
  try {
    return await batch(gql, repo, field, fields, numbers);
  } catch (e) {
    // A 5xx only: a dropped connection (status null) says nothing about the query's size.
    const serverError = e instanceof GqlTransportError && e.status !== null && isTransient(e);
    if (numbers.length <= 1 || !serverError) throw e;
    const half = Math.floor(numbers.length / 2);
    const first = await splitBatch(gql, repo, field, fields, numbers.slice(0, half), retries, true);
    const second = await splitBatch(gql, repo, field, fields, numbers.slice(half), retries, true);
    return new Map([...first, ...second]);
  }
}

async function readAll(
  gql: Gql,
  repo: Repo,
  field: "issue" | "pullRequest",
  fields: string,
  numbers: number[],
  retries: { used: number },
): Promise<Map<number, unknown>> {
  const out = new Map<number, unknown>();
  for (let i = 0; i < numbers.length; i += FLOW_BATCH) {
    const got = await splitBatch(
      gql,
      repo,
      field,
      fields,
      numbers.slice(i, i + FLOW_BATCH),
      retries,
    );
    for (const [n, v] of got) out.set(n, v);
  }
  return out;
}

/**
 * Follows each issue's timeline past its first page, up to FLOW_TIMELINE_MAX_PAGES pages in all,
 * appending the events to the issue's node. An issue GitHub no longer has (NOT_FOUND on a later
 * page, as on the first) is set to null, which skips it. Returns how many issues still had more
 * events after the bound (their start and done times may be wrong).
 */
async function pageTimelines(
  gql: Gql,
  repo: Repo,
  timelines: Map<number, unknown>,
): Promise<number> {
  const [owner = "", name = ""] = repo.github.split("/");
  const query = `query FlowTimeline($owner: String!, $name: String!, $number: Int!, $after: String) { ${RATE_LIMIT_SELECTION} repository(owner: $owner, name: $name) { a0: issue(number: $number) { ${timelineFields(true)} } } }`;
  let truncated = 0;
  for (const [number, node] of timelines) {
    const first = path(node, "timelineItems");
    if (!isObj(first) || !Array.isArray(first.nodes)) continue;
    let info = path(first, "pageInfo");
    for (let p = 1; p < FLOW_TIMELINE_MAX_PAGES; p++) {
      if (!isObj(info) || info.hasNextPage !== true || typeof info.endCursor !== "string") break;
      let data: unknown;
      try {
        data = await call(gql, query, { owner, name, number, after: info.endCursor });
      } catch (e) {
        if (!(e instanceof GqlError) || !aliasErrors(e, new Set(["a0"]))) throw e;
        timelines.set(number, null);
        info = null;
        break;
      }
      const next = path(data, "repository", "a0", "timelineItems");
      if (!isObj(next) || !Array.isArray(next.nodes)) {
        throw new Error("unexpected timeline response");
      }
      first.nodes.push(...next.nodes);
      info = path(next, "pageInfo");
    }
    if (isObj(info) && info.hasNextPage === true) truncated += 1;
  }
  return truncated;
}

/** Only an observed Ready entry starts the board journey; planned alone may be a backlog. */
function startsWork(status: string): boolean {
  return status.trim().toLowerCase() === "ready";
}

function isDone(repo: Repo, status: string): boolean {
  const state = Object.hasOwn(repo.statusMap, status) ? repo.statusMap[status] : "planned";
  return hudColumnOf({ status, state: state ?? "planned", closed: false }) === "Done";
}

/** Start and done times from one issue's Status-change events on the repo's own project. */
function issueFlow(
  repo: Repo,
  node: unknown,
): {
  startAt: number | null;
  doneAt: number | null;
  moves: Pick<FlowColumnMove, "at" | "column">[];
} {
  const raw = path(node, "timelineItems", "nodes");
  const events = (Array.isArray(raw) ? raw : [])
    .filter(isObj)
    .filter((e) => path(e, "project", "number") === repo.project)
    .map((e) => ({ at: ms(e.createdAt), status: typeof e.status === "string" ? e.status : "" }))
    .filter((e) => e.at > 0)
    .sort((a, b) => a.at - b.at);
  let startAt: number | null = null;
  let doneAt: number | null = null;
  for (const e of events) {
    if (startAt === null && startsWork(e.status)) startAt = e.at;
    if (isDone(repo, e.status)) doneAt = e.at;
  }
  return {
    startAt,
    doneAt,
    moves: events.map((event) => {
      const state = Object.hasOwn(repo.statusMap, event.status)
        ? repo.statusMap[event.status]
        : "planned";
      return { at: event.at, column: hudColumnOf({ status: event.status, state, closed: false }) };
    }),
  };
}

/** The rollup of the earliest commit that has one; CI runs on pushed heads, so most have none. */
function firstPushCi(node: unknown, required: readonly string[]): FlowPr["firstPushCi"] {
  const nodes = path(node, "commits", "nodes");
  if (!Array.isArray(nodes)) return null;
  for (const n of nodes) {
    const ci = ciVerdict(parseChecks(path(n, "commit", "statusCheckRollup")), required).ci;
    if (ci !== null) return ci;
  }
  return null;
}

/**
 * Hourly, read-only: for active flow work, issues that reached Done and PRs merged in the last
 * FLOW_DAYS, plus enough history for four repository telemetry weeks, reads the Status-change timeline and the first commits' CI. Rows are replaced only when every batch
 * succeeded; a failure keeps the old rows, is recorded as the flow collector's status, never throws.
 */
export async function collectFlow(repo: Repo, store: Store, gql: Gql, now: number): Promise<void> {
  const since = now - Math.max(FLOW_DAYS, REPOSITORY_TELEMETRY_DAYS) * DAY_MS;
  try {
    const retries = { used: 0 };
    const board = store.board(repo.id);
    const done = board.filter((i) => hudColumnOf(i) === "Done" && i.updatedAt >= since);
    const open = board.filter(
      (i) =>
        !i.closed &&
        ["Ready", "Blocked", "In progress", "In review", "Ready for QA"].includes(hudColumnOf(i)),
    );
    // A recent board update can be a move back to Backlog before the first flow collection. Keep
    // those tickets, and previously observed ones, in the history read even though Backlog is not
    // an open flow column.
    const recentlyUpdated = board.filter((i) => i.updatedAt >= since);
    const storedMoves = store.flowColumnMoves().filter((move) => move.repoId === repo.id);
    const savedMoves = storedMoves.filter((move) => move.at >= since);
    const trackedNumbers = new Set(savedMoves.map((move) => move.number));
    const flowIssues = [
      ...done,
      ...open.filter((i) => !done.some((d) => d.issueNumber === i.issueNumber)),
      ...board.filter(
        (i) =>
          trackedNumbers.has(i.issueNumber) &&
          !done.some((d) => d.issueNumber === i.issueNumber) &&
          !open.some((o) => o.issueNumber === i.issueNumber),
      ),
      ...recentlyUpdated.filter(
        (i) =>
          !done.some((d) => d.issueNumber === i.issueNumber) &&
          !open.some((o) => o.issueNumber === i.issueNumber) &&
          !trackedNumbers.has(i.issueNumber),
      ),
    ];
    const openNumbers = new Set(open.map((issue) => issue.issueNumber));
    const merged = store
      .pullRequests(repo.id)
      .filter((p) => p.mergedAt !== null && p.mergedAt >= since);

    // Done rows kept after their card left the board, from before titles were stored: read the
    // issue too, so every retained row gains its title.
    const onBoard = new Set(flowIssues.map((i) => i.issueNumber));
    const untitled = store
      .flowIssues(since)
      .filter(
        (kept) =>
          kept.repoId === repo.id &&
          kept.doneAt !== null &&
          kept.title == null &&
          !onBoard.has(kept.number),
      );
    const timelines = await readAll(
      gql,
      repo,
      "issue",
      ISSUE_FIELDS,
      [...flowIssues.map((i) => i.issueNumber), ...untitled.map((kept) => kept.number)],
      retries,
    );
    const truncated = await pageTimelines(gql, repo, timelines);
    const checks = await readAll(
      gql,
      repo,
      "pullRequest",
      PR_FIELDS,
      merged.map((p) => p.number),
      retries,
    );

    const retainedNumbers = new Set(flowIssues.map((issue) => issue.issueNumber));
    const savedAnchors = new Map<number, FlowColumnMove>();
    for (const move of storedMoves) {
      if (move.at >= since || !retainedNumbers.has(move.number)) continue;
      const previous = savedAnchors.get(move.number);
      if (!previous || previous.at <= move.at) savedAnchors.set(move.number, move);
    }

    const issues: FlowIssue[] = [];
    const moves: FlowColumnMove[] = [...savedMoves, ...savedAnchors.values()];
    const knownMoves = new Set(moves.map((move) => `${move.number}:${move.at}:${move.column}`));
    for (const i of flowIssues) {
      const node = timelines.get(i.issueNumber);
      if (!isObj(node)) continue;
      const flow = issueFlow(repo, node);
      const openingMove = flow.moves.filter((move) => move.at < since).at(-1);
      if (openingMove) {
        const savedAnchor = savedAnchors.get(i.issueNumber);
        if (!savedAnchor || savedAnchor.at <= openingMove.at) {
          if (savedAnchor) {
            const index = moves.indexOf(savedAnchor);
            if (index !== -1) moves.splice(index, 1);
            knownMoves.delete(`${savedAnchor.number}:${savedAnchor.at}:${savedAnchor.column}`);
          }
          const anchor = { ...openingMove, repoId: repo.id, number: i.issueNumber };
          moves.push(anchor);
          savedAnchors.set(i.issueNumber, anchor);
          knownMoves.add(`${anchor.number}:${anchor.at}:${anchor.column}`);
        }
      }
      for (const move of flow.moves) {
        if (move.at < since) continue;
        const key = `${i.issueNumber}:${move.at}:${move.column}`;
        if (knownMoves.has(key)) continue;
        moves.push({ ...move, repoId: repo.id, number: i.issueNumber });
        knownMoves.add(key);
      }
      // A card presently in Done without an observed Done event is not a flow fact. Open cards,
      // however, must remain visible even before their first Ready transition is observed.
      if (
        flow.doneAt === null &&
        !openNumbers.has(i.issueNumber) &&
        !trackedNumbers.has(i.issueNumber)
      ) {
        continue;
      }
      issues.push({
        repoId: repo.id,
        number: i.issueNumber,
        size: i.size,
        title: i.title,
        ...flow,
        doneAt: openNumbers.has(i.issueNumber) ? null : flow.doneAt,
      });
    }
    // A done ticket whose card has left the board keeps its stored row (and title) for the whole
    // window, so the Throughput table still names it.
    const collected = new Set(issues.map((issue) => issue.number));
    for (const kept of store.flowIssues(since)) {
      if (kept.repoId !== repo.id || kept.doneAt === null || collected.has(kept.number)) continue;
      const fetched = path(timelines.get(kept.number), "title");
      issues.push(
        kept.title == null && typeof fetched === "string" ? { ...kept, title: fetched } : kept,
      );
    }
    const prs: FlowPr[] = [];
    for (const p of merged) {
      const node = checks.get(p.number);
      if (!isObj(node) || p.mergedAt === null) continue;
      prs.push({
        repoId: repo.id,
        number: p.number,
        mergedAt: p.mergedAt,
        firstPushCi: firstPushCi(node, repo.requiredChecks ?? []),
      });
    }
    store.replaceFlow(repo.id, issues, prs, moves);
    const stored = issues.filter((i) => i.doneAt !== null);
    const unstarted = stored.filter((i) => i.startAt === null).length;
    const notes = [
      unstarted > 0 ? `${unstarted} done issue(s) without a start excluded from cycle time` : null,
      truncated > 0
        ? `${truncated} issue(s) with over ${FLOW_TIMELINE_MAX_PAGES * FLOW_TIMELINE_PAGE_SIZE} status events: timeline truncated`
        : null,
    ].filter((n) => n !== null);
    store.setStatus(flowCollector(repo.id), true, notes.length > 0 ? notes.join("; ") : null);
  } catch (e) {
    store.setStatus(
      flowCollector(repo.id),
      false,
      `${errMsg(e)} at ${new Date(now).toISOString()}`,
    );
  }
}

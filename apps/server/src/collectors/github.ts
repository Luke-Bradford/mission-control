import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  BOARD_KEEP_DONE_MS,
  type BoardItem,
  bodyDependencies,
  type CiVerdict,
  COMMENTS_MAX_PAGES,
  COMMENTS_PAGE_SIZE,
  ciVerdict,
  controllerCheckOf,
  type DefectRefs,
  type Escalation,
  FINDING_FIX_MAX,
  FINDING_SCENARIO_MAX,
  type GithubRateLimit,
  githubCollector,
  inferTicket,
  isBugLabelled,
  isObj,
  labelPriority,
  OWNER_FIELD,
  OWNERS,
  type Owner,
  PR_KEEP_MS,
  PR_NODE_BUDGET,
  PR_PAGE_SIZE,
  type PrCheck,
  type PrFileInput,
  type PullRequestView,
  parseDefectRefs,
  prSweepCollector,
  RATE_LIMIT_SELECTION,
  REVIEW_STATUS_CONTEXT,
  REVIEW_STATUS_INCOMPLETE,
  type RepoGoal,
  type RepoId,
  SEARCH_MAX_PAGES,
  SEARCH_PAGE_SIZE,
  SIZE_FIELD,
  STAGE_FIELD,
  STAGES,
  type Stage,
  TITLE_MARKER_RE,
  TITLE_MARKERS,
  type TicketState,
  type TicketView,
  type TitleMarker,
} from "@mc/core";
import type { CcConfig } from "../config.ts";
import { observeFlightChecks, observeFlightMain, recordMain } from "../flight/signals.ts";
import { singleSelectField } from "../github/fields.ts";
import { parseJson, rethrowJson } from "../json.ts";
import { prototypeLinkProblem } from "../repo/prototype-links.ts";
import { hasQuestionFence, parseAutonomyQuestion } from "../sd32.ts";
import type { Store } from "../store.ts";
import { str } from "../util.ts";
import {
  exhaustedReading,
  isRateLimitedError,
  isRateLimitedResponse,
  parseRateLimit,
  queryName,
} from "./rate-limit.ts";

const execFileAsync = promisify(execFile);

export const GITHUB_GRAPHQL_URL = "https://api.github.com/graphql";
export const DEFAULT_NEEDS_YOU_LABELS = ["needs-design"];
/** Done items stay on the board this long after their last update. */
export const DONE_VISIBLE_MS = BOARD_KEEP_DONE_MS;
export const HTTP_TIMEOUT_MS = 20_000;
const MAX_BOARD_PAGES = 50;

export type Gql = (query: string, vars: Record<string, unknown>) => Promise<unknown>;

/** What the board reads from a project item; the item list and an issue's own cards share it. */
const ITEM_FIELDS = `
          id
          updatedAt
          ${singleSelectField("status", "Status")}
          ${singleSelectField("priority", "Priority")}
          ${singleSelectField("stage", STAGE_FIELD)}
          ${singleSelectField("owner", OWNER_FIELD)}
          ${singleSelectField("size", SIZE_FIELD)}`;

/** What the board reads from an issue. */
const ISSUE_FIELDS = `
              author { login }
              number title body url state updatedAt createdAt closedAt labels(first: 20) { nodes { name } }
              assignees(first: 10) { nodes { login } }
              repository { name owner { login } }
              parent { number repository { name } }
              subIssuesSummary { total completed }
              blockedBy(first: 10) { nodes { number state repository { name } } }
              milestone { title }`;

const BOARD_QUERY = `query Board($owner: String!, $number: Int!, $after: String) {
  ${RATE_LIMIT_SELECTION}
  repositoryOwner(login: $owner) {
    __typename
    ... on ProjectV2Owner {
    projectV2(number: $number) {
      id
      url
      items(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ${ITEM_FIELDS}
          content {
            ... on Issue {
              ${ISSUE_FIELDS}
            }
          }
        }
      }
    }
    }
  }
}`;

/** The repo's open issues with their cards, for those the Project's item list leaves out. */
const OPEN_ISSUES_QUERY = `query OpenIssues($owner: String!, $name: String!, $after: String) {
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ${ISSUE_FIELDS}
        projectItems(first: 10) {
          nodes {
            project { id number }
            ${ITEM_FIELDS}
          }
        }
      }
    }
  }
}`;

const ISSUE_QUERY = `query Ticket($owner: String!, $name: String!, $number: Int!) {
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number title url state closedAt body
      author { login }
      labels(first: 20) { nodes { name } }
      milestone { title }
      subIssues(first: 50) { nodes { number title state repository { name owner { login } } } }
      closedByPullRequestsReferences(first: 10) { nodes { number title url state merged repository { name owner { login } } } }
    }
  }
}`;

/** How many comments one page of an issue's comment history reads, newest first. */
const COMMENTS_PAGE = 50;

const RECENT_COMMENTS_QUERY = `query RecentComments($owner: String!, $name: String!, $number: Int!, $before: String) {
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) { issue(number: $number) { comments(last: ${COMMENTS_PAGE}, before: $before) { pageInfo { hasPreviousPage startCursor } nodes { author { login } body } } } }
}`;

const CARD_NOW_QUERY = `query CardNow($owner: String!, $name: String!, $number: Int!) {
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      labels(first: 20) { nodes { name } }
      assignees(first: 10) { nodes { login } }
      projectItems(first: 20) {
        nodes {
          project { number }
          ${singleSelectField("status", "Status")}
        }
      }
    }
  }
}`;

const QUEUE_CARD_QUERY = `query QueueCard($owner: String!, $name: String!, $number: Int!, $projectNumber: Int!) {
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner { projectV2(number: $projectNumber) { id } }
  }
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      ${ISSUE_FIELDS}
      projectItems(first: 20) { nodes { ${ITEM_FIELDS} project { id number } } }
    }
  }
}`;

/** Reads the issue's current project item, bypassing the potentially stale project list. */
export async function fetchQueueCard(
  repo: CcConfig["repos"][number],
  number: number,
  gql: Gql,
  now: number,
): Promise<BoardItem | null> {
  const [owner = "", name = ""] = repo.github.split("/");
  const data = await call(gql, QUEUE_CARD_QUERY, {
    owner,
    name,
    number,
    projectNumber: repo.project,
  });
  const projectId = path(data, "repositoryOwner", "projectV2", "id");
  if (typeof projectId !== "string" || projectId === "") return null;
  const issue = path(data, "repository", "issue");
  const items = path(issue, "projectItems", "nodes");
  const item = Array.isArray(items)
    ? items.find((i) => isObj(i) && path(i, "project", "id") === projectId)
    : undefined;
  if (!isObj(item)) return null;
  const card = boardItem(repo, { ...item, content: issue }, now);
  return card === null || card === "unmapped"
    ? null
    : { ...card, projectId: str(path(item, "project", "id"), "") };
}

/** A longer issue body is cut here; the pane links to GitHub for the rest. */
export const TICKET_BODY_MAX = 20_000;

/** A PR's diff is read up to this many files; the QA board's tests-per-PR count is from them. */
export const PR_FILES_MAX = 100;

/** The default branch's rulesets read per poll, for the checks they require. */
const PROTECTION_RULES_MAX = 50;

/** A PR head's checks read per poll; a required check past them reads as missing. */
export const PR_CHECKS_MAX = 50;
/** Reviews read for each PR list entry; enough for the configured bot's current-head verdict. */
const PR_REVIEWS_MAX = 50;
/** Inline comments read for each review; enough to show the configured bot's findings. */
const PR_REVIEW_COMMENTS_MAX = 20;
/** The head commit's rollup: its state and each check run or commit status by name. */
export const CHECK_CONTEXTS = `statusCheckRollup { state contexts(first: ${PR_CHECKS_MAX}) { nodes { __typename ... on CheckRun { id name status conclusion title startedAt completedAt detailsUrl checkSuite { workflowRun { runAttempt workflow { name } } } } ... on StatusContext { context state description targetUrl } } } }`;

/** What the board reads from a pull request; the page query and the one-PR query share it. */
const PR_FIELDS = `
        number title url state isDraft reviewDecision createdAt updatedAt mergedAt headRefName baseRefName isCrossRepository mergeable additions deletions changedFiles
        mergeCommit { oid }
        files(first: ${PR_FILES_MAX}) { pageInfo { hasNextPage endCursor } nodes { path changeType } }
        author { login }
        assignees(first: 10) { nodes { login } }
        closingIssuesReferences(first: 100) { nodes { number repository { nameWithOwner } } }
        comments(last: 100) { nodes { author { login } body url createdAt } }
        reviews(first: ${PR_REVIEWS_MAX}) { nodes { author { login } state body url commit { oid } comments(first: ${PR_REVIEW_COMMENTS_MAX}) { nodes { path line body url } } } }
        commits(last: 1) { nodes { commit { oid committedDate ${CHECK_CONTEXTS} } } }
      `;

/** A repo's milestones: due date, state and issue counts. Read-only; page 1 holds the newest 50. */
const MILESTONES_MAX = 50;
const MILESTONES_QUERY = `query Milestones($owner: String!, $name: String!) {
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) {
    milestones(first: ${MILESTONES_MAX}, orderBy: {field: NUMBER, direction: DESC}) {
      nodes {
        number title state dueOn
        openIssues: issues(states: OPEN) { totalCount }
        closedIssues: issues(states: CLOSED) { totalCount }
      }
    }
  }
}`;

const MAIN_SELECTION = `defaultBranchRef {
      target { ... on Commit { oid committedDate statusCheckRollup { state contexts(first: ${PR_CHECKS_MAX}) { nodes { ... on CheckRun { name conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } } } }
    }`;
const prsQuery = (
  main: boolean,
  size: number,
) => `query PullRequests($owner: String!, $name: String!, $after: String) {
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) {
    ${main ? MAIN_SELECTION : ""}
    pullRequests(first: ${size}, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {${PR_FIELDS}}
    }
  }
}`;

const PR_QUERY = `query PullRequest($owner: String!, $name: String!, $number: Int!) {
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${PR_FIELDS} } }
}`;

const SEARCH_QUERY = `query Escalations($q: String!, $after: String) {
  ${RATE_LIMIT_SELECTION}
  search(query: $q, type: ISSUE, first: ${SEARCH_PAGE_SIZE}, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on Issue {
        number title url createdAt
        labels(first: 20) { nodes { name } }
        comments(last: ${COMMENTS_PAGE_SIZE}) {
          pageInfo { hasPreviousPage startCursor }
          nodes { body createdAt }
        }
      }
    }
  }
}`;

/** An issue's older comments, one page back from `$before` (a previous page's startCursor). */
const COMMENTS_QUERY = `query Comments($owner: String!, $name: String!, $number: Int!, $before: String) {
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      comments(last: ${COMMENTS_PAGE_SIZE}, before: $before) {
        pageInfo { hasPreviousPage startCursor }
        nodes { body createdAt }
      }
    }
  }
}`;

/**
 * A response that carried GraphQL `errors`. `data` is what GitHub sent beside them (a missing
 * aliased node is a NOT_FOUND error at its alias plus `null` in its place), so a caller that can
 * tolerate one error may still use the rest; every other caller just sees the thrown message.
 */
export class GqlError extends Error {
  readonly errors: unknown[];
  readonly data: unknown;
  constructor(message: string, errors: unknown[], data: unknown) {
    super(message);
    this.name = "GqlError";
    this.errors = errors;
    this.data = data;
  }
}

/**
 * The request never got an answer (`status` null: fetch failed) or got an HTTP error status. A
 * caller may retry a lost request or a 5xx (`isTransient`), never a rate-limited answer.
 */
export class GqlTransportError extends Error {
  readonly status: number | null;
  /** The response's X-GitHub-SSO header (SAML single sign-on), or null. */
  readonly sso: string | null;
  readonly rateLimited: boolean;
  readonly retryRead: boolean;
  constructor(
    message: string,
    status: number | null,
    sso: string | null = null,
    rateLimited = false,
    retryRead = false,
  ) {
    super(message);
    this.name = "GqlTransportError";
    this.status = status;
    this.sso = sso;
    this.rateLimited = rateLimited;
    this.retryRead = retryRead;
  }
}

export const isTransient = (e: unknown): boolean =>
  e instanceof GqlTransportError && !e.rateLimited && (e.status === null || e.status >= 500);

/** Retry only a dropped read, leaving longer outages to the sweep's retry. */
export async function retryGithubRead<T>(read: () => Promise<T>, enabled = true): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (!enabled || !(e instanceof GqlTransportError) || !e.retryRead) throw e;
    await new Promise((resolve) => setTimeout(resolve, 1000).unref());
    return read();
  }
}

/** Only the network cause code is safe to include in a transport failure. */
function networkCauseSuffix(e: unknown): string {
  const code = isObj(e) && isObj(e.cause) ? e.cause.code : undefined;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? ` (${code})` : "";
}

/** Only the network cause code is safe to include in a request failure. */
export function githubRequestError(e: unknown): GqlTransportError {
  const timeout = isObj(e) && e.name === "TimeoutError";
  return new GqlTransportError(
    timeout
      ? `github: response timed out after ${HTTP_TIMEOUT_MS / 1000} s`
      : `github: request failed${networkCauseSuffix(e)}`,
    null,
    null,
    false,
    !timeout,
  );
}

/** Read the body separately from parsing so an interrupted response keeps its cause. */
export async function readGithubJson(res: Response): Promise<unknown> {
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    if (isObj(e) && e.name === "TimeoutError") {
      throw new GqlTransportError(
        `github: response timed out after ${HTTP_TIMEOUT_MS / 1000} s`,
        null,
      );
    }
    throw new GqlTransportError(
      `github: response cut off${networkCauseSuffix(e)}`,
      null,
      null,
      false,
      true,
    );
  }
  try {
    return parseJson<unknown>(text, undefined, rethrowJson);
  } catch {
    throw new Error(
      `github: response was not JSON (${res.headers.get("content-type") ?? "unknown"})`,
    );
  }
}

/** Starts the one line a token missing a scope gets; the scheduler looks for it to log at start-up. */
export const MISSING_SCOPE_PREFIX = "gh token lacks the ";
/** The scope GitHub asks for when its message does not name one (a board read). */
const DEFAULT_SCOPE = "read:project";
const INSUFFICIENT_SCOPES = "INSUFFICIENT_SCOPES";

/** The missing-scope line inside a health-row status (which may carry other failures and a time), or null. */
export function missingScopeLine(status: string): string | null {
  const i = status.indexOf(MISSING_SCOPE_PREFIX);
  if (i < 0) return null;
  const m = /^[^;]*? scope: run gh auth refresh -s project/.exec(status.slice(i));
  return m?.[0] ?? null;
}

const errorMessage = (e: unknown): string => (isObj(e) ? String(e.message) : String(e));

/**
 * One line for a GraphQL `errors` list. When every error is INSUFFICIENT_SCOPES (GitHub sends one
 * per queried field) it names the missing scope and the fix; otherwise the messages, each once.
 */
export function describeGqlErrors(errors: unknown[]): string {
  if (errors.length > 0 && errors.every((e) => isObj(e) && e.type === INSUFFICIENT_SCOPES)) {
    // "requires one of the following scopes: ['read:project']": a card move names `project`.
    const named = errors
      .map((e) => /following scopes: \['([^']+)'/.exec(errorMessage(e))?.[1])
      .find((s) => s !== undefined);
    return `${MISSING_SCOPE_PREFIX}${named ?? DEFAULT_SCOPE} scope: run gh auth refresh -s project`;
  }
  return [...new Set(errors.map(errorMessage))].join("; ");
}

/**
 * GraphQL over plain fetch. The token stays inside this closure: it is never logged and never
 * placed in an error message (errors carry fixed text, the HTTP status, or GitHub's own messages).
 */
export function makeGql(
  token: string,
  doFetch: typeof fetch = fetch,
  rates?: { record(query: string, rl: GithubRateLimit): void },
  now: () => number = Date.now,
): Gql {
  return (query, variables) =>
    retryGithubRead(
      async () => {
        let res: Response;
        try {
          res = await doFetch(GITHUB_GRAPHQL_URL, {
            method: "POST",
            headers: {
              Authorization: `bearer ${token}`,
              "Content-Type": "application/json",
              "User-Agent": "mission-control",
            },
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
          });
        } catch (e) {
          throw githubRequestError(e);
        }
        // An exhausted budget answers with no rateLimit block: record it, or the poll never slows.
        if (!res.ok && isRateLimitedResponse(res.status, res.headers)) {
          rates?.record(queryName(query), exhaustedReading(res.headers, now()));
        }
        if (!res.ok) {
          throw new GqlTransportError(
            `github: HTTP ${res.status}`,
            res.status,
            res.headers.get("x-github-sso"),
            isRateLimitedResponse(res.status, res.headers),
          );
        }
        const body = (await readGithubJson(res)) as {
          data?: unknown;
          errors?: { message?: unknown }[];
        };
        if (Array.isArray(body.errors) && body.errors.length > 0) {
          if (body.errors.some(isRateLimitedError)) {
            rates?.record(queryName(query), exhaustedReading(res.headers, now()));
          }
          const line = describeGqlErrors(body.errors);
          throw new GqlError(
            line.startsWith(MISSING_SCOPE_PREFIX) ? line : `github: ${line}`,
            body.errors,
            body.data ?? null,
          );
        }
        const rl = parseRateLimit(body.data, now());
        if (rl) rates?.record(queryName(query), rl);
        return body.data;
      },
      /^\s*(?:query\b|\{)/.test(query),
    );
}

/** How long a token read from `gh auth token` is reused; the token lives in memory only. */
export const GITHUB_TOKEN_TTL_MS = 5 * 60_000;
let tokenKept: { token: string; at: number } | null = null;
let tokenReading: Promise<string> | null = null;

/** Forgets the kept token (tests, and a caller that saw GitHub refuse it). */
export function forgetGithubToken(): void {
  tokenKept = null;
}

async function readGithubToken(timeoutMs?: number): Promise<string> {
  try {
    const token = (
      await execFileAsync(
        "gh",
        ["auth", "token"],
        timeoutMs === undefined ? {} : { timeout: timeoutMs },
      )
    ).stdout.trim();
    if (token !== "") return token;
  } catch {
    // fall through to the fixed message
  }
  throw new Error("gh: could not read a GitHub token (run `gh auth login`)");
}

/**
 * The GitHub token from `gh auth token`, kept in memory for GITHUB_TOKEN_TTL_MS so a request does
 * not spawn gh each time (never logged, never written to disk). A failed read is not kept.
 * `timeoutMs`: kill gh after this long (default: no limit).
 */
export async function githubToken(timeoutMs?: number): Promise<string> {
  if (tokenKept !== null && Date.now() - tokenKept.at < GITHUB_TOKEN_TTL_MS) return tokenKept.token;
  tokenReading ??= readGithubToken(timeoutMs)
    .then((token) => {
      tokenKept = { token, at: Date.now() };
      return token;
    })
    .finally(() => {
      tokenReading = null;
    });
  return tokenReading;
}

export const path = (v: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((acc, k) => (isObj(acc) ? acc[k] : undefined), v);
export const ms = (v: unknown): number => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? 0 : t;
};
const names = (v: unknown): string[] =>
  isObj(v) && Array.isArray(v.nodes)
    ? v.nodes.flatMap((n) => (isObj(n) && typeof n.name === "string" ? [n.name] : []))
    : [];
const logins = (v: unknown): string[] =>
  isObj(v) && Array.isArray(v.nodes)
    ? v.nodes.flatMap((n) => (isObj(n) && typeof n.login === "string" ? [n.login] : []))
    : [];
const singleSelect = (v: unknown): string | null =>
  isObj(v) && typeof v.name === "string" ? v.name : null;

/** An option name that is not one of the known options (or a missing field) maps to null. */
function option<T extends string>(v: unknown, known: readonly T[]): T | null {
  const name = singleSelect(v);
  return known.find((k) => k === name) ?? null;
}

const num = (v: unknown): number => (typeof v === "number" ? v : 0);

/** What a bug's body names, for the QA board's escaped defects; nothing for other cards. */
function defectRefsOf(repo: string, labels: string[], body: unknown): { defectRefs?: DefectRefs } {
  if (!isBugLabelled(labels)) return {};
  const refs = parseDefectRefs(str(body, ""), repo);
  return refs.prs.length + refs.shas.length + refs.paths.length > 0 ? { defectRefs: refs } : {};
}

/** What an issue body waits on, as the card's `after`; nothing when it names no dependency. */
function afterOf(body: unknown): { after?: NonNullable<BoardItem["after"]> } {
  const after = bodyDependencies(str(body, ""));
  return after.issues.length > 0 || after.prs.length > 0 ? { after } : {};
}

function blockers(v: unknown): BoardItem["blockedBy"] {
  const nodes = isObj(v) && Array.isArray(v.nodes) ? v.nodes : [];
  return nodes.flatMap((n) =>
    isObj(n) && typeof n.number === "number"
      ? [
          {
            ref: `${str(path(n, "repository", "name"), "")}#${n.number}`,
            closed: n.state === "CLOSED",
          },
        ]
      : [],
  );
}

/** A rejected gql, or a response that carries GraphQL `errors`, is a failure. */
export async function call(
  gql: Gql,
  query: string,
  vars: Record<string, unknown>,
): Promise<unknown> {
  const res = await gql(query, vars);
  if (isObj(res) && Array.isArray(res.errors) && res.errors.length > 0) {
    throw new Error(describeGqlErrors(res.errors));
  }
  return res;
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The one health line for a read GitHub refused for SAML single sign-on; `url` from X-GitHub-SSO. */
export function ssoRefusalText(owner: string, url: string | null): string {
  const head = `the gh token is not authorised for ${owner}'s single sign-on (SAML).`;
  return url !== null
    ? `${head} Authorise it at ${url}`
    : `${head} Authorise the token for ${owner} in GitHub settings (Applications), then run gh auth refresh`;
}

/** That line when `e` is an SSO refusal, else null. */
export function ssoRefusal(e: unknown, owner: string): string | null {
  if (e instanceof GqlTransportError && e.status === 403 && e.sso !== null) {
    return ssoRefusalText(owner, /(?:^|;)\s*url=([^;\s]+)/.exec(e.sso)?.[1] ?? null);
  }
  if (errMsg(e).includes("SAML enforcement")) return ssoRefusalText(owner, null);
  return null;
}

/** Per store, each repo's Project address from its last successful board read. */
const projectUrls = new WeakMap<Store, Map<string, string>>();

/** The Project's address as GitHub last reported it, or null before the first successful board read. */
export function projectUrlOf(store: Store, repoId: string): string | null {
  return projectUrls.get(store)?.get(repoId) ?? null;
}

interface BoardResult {
  /** The Project's address from any page, or null when GitHub sent none. */
  url: string | null;
  items: BoardItem[];
  unmapped: number;
  /** Every item GitHub returned, before any is filtered out. */
  raw: number;
  /** Items read from the open issues' own cards because the item list left them out; in `items`. */
  recovered: number;
}

export async function fetchBoard(
  repo: CcConfig["repos"][number],
  gql: Gql,
  now: number,
): Promise<BoardResult> {
  const [owner = "", repoName = ""] = repo.github.split("/");
  const items: BoardItem[] = [];
  // Issue numbers from the project list count only once when the open-issues read confirms them.
  const listed = new Set<number>();
  let unmapped = 0;
  let raw = 0;
  // Any page may carry the project id; it is applied to every item once the pages are read.
  let projectId: string | null = null;
  let projectUrl: string | null = null;
  let after: string | null = null;
  for (let p = 0; p < MAX_BOARD_PAGES; p++) {
    const data = await call(gql, BOARD_QUERY, { owner, number: repo.project, after });
    const conn = path(data, "repositoryOwner", "projectV2", "items");
    if (!isObj(conn) || !Array.isArray(conn.nodes)) {
      throw new Error(`project ${repo.project} not found for ${owner}`);
    }
    const projectNodeId = path(data, "repositoryOwner", "projectV2", "id");
    if (typeof projectNodeId === "string") projectId = projectNodeId;
    const projectNodeUrl = path(data, "repositoryOwner", "projectV2", "url");
    if (typeof projectNodeUrl === "string") projectUrl = projectNodeUrl;
    raw += conn.nodes.length;
    for (const node of conn.nodes) {
      // another repo's card can share a number with an issue of this repo the list left out
      const content = path(node, "content");
      if (
        isObj(content) &&
        typeof content.number === "number" &&
        inRepo(content, owner, repoName)
      ) {
        listed.add(content.number);
      }
      const mapped = boardItem(repo, node, now);
      if (mapped === "unmapped") unmapped++;
      else if (mapped !== null) items.push(mapped);
    }
    const pi = isObj(conn.pageInfo) ? conn.pageInfo : {};
    if (pi.hasNextPage !== true || typeof pi.endCursor !== "string") break;
    if (p === MAX_BOARD_PAGES - 1) throw new Error("project board has too many pages");
    after = pi.endCursor;
  }
  // The item list can be stale (22 Oct: frozen for hours); an issue's own cards are not.
  const recovered: BoardItem[] = [];
  let issueAfter: string | null = null;
  for (let p = 0; p < MAX_BOARD_PAGES; p++) {
    const data = await call(gql, OPEN_ISSUES_QUERY, { owner, name: repoName, after: issueAfter });
    const conn = path(data, "repository", "issues");
    if (!isObj(conn) || !Array.isArray(conn.nodes)) {
      throw new Error(`open issues not found for ${repo.github}`);
    }
    for (const issue of conn.nodes) {
      if (!isObj(issue) || typeof issue.number !== "number") continue;
      const cards = path(issue, "projectItems", "nodes");
      const card = (Array.isArray(cards) ? cards : []).find(
        (n) => isObj(n) && path(n, "project", "number") === repo.project,
      );
      if (!isObj(card)) continue;
      const wasListed = listed.has(issue.number);
      const prior = items.findIndex((item) => item.issueNumber === issue.number);
      // The project item list can retain a closed or Done snapshot after GitHub has reopened it.
      // The open-issues read is authoritative for that card on this refresh.
      if (prior !== -1 && !items[prior]?.closed && items[prior]?.state !== "done") continue;
      const mapped = boardItem(repo, { ...card, content: issue }, now);
      if (mapped === "unmapped") {
        if (!wasListed) unmapped++;
      } else if (mapped !== null) {
        if (prior === -1) {
          recovered.push(mapped);
          if (!wasListed) raw++;
        } else {
          items[prior] = mapped;
        }
      }
    }
    const pi = isObj(conn.pageInfo) ? conn.pageInfo : {};
    if (pi.hasNextPage !== true || typeof pi.endCursor !== "string") {
      return {
        url: projectUrl,
        items: [...items, ...recovered].map((i) => ({ ...i, projectId })),
        unmapped,
        raw,
        recovered: recovered.length,
      };
    }
    issueAfter = pi.endCursor;
  }
  throw new Error("open issues have too many pages");
}

/** Whether an issue node (with `repository { name owner { login } }`) belongs to owner/repoName. */
const inRepo = (issue: Record<string, unknown>, owner: string, repoName: string): boolean =>
  str(path(issue, "repository", "name"), "").toLowerCase() === repoName.toLowerCase() &&
  str(path(issue, "repository", "owner", "login"), "").toLowerCase() === owner.toLowerCase();

/**
 * One board item from a project item node whose `content` is its issue; null when the node is not
 * an issue of this repo or is a stale done card, "unmapped" when its Status is not mapped.
 */
function boardItem(
  repo: CcConfig["repos"][number],
  node: unknown,
  now: number,
): BoardItem | "unmapped" | null {
  const [owner = "", repoName = ""] = repo.github.split("/");
  if (!isObj(node) || !isObj(node.content) || typeof node.content.number !== "number") return null;
  const c = node.content;
  // a project can hold issues from other repos; their numbers would open the wrong ticket here
  if (!inRepo(c, owner, repoName)) return null;
  const status = singleSelect(node.status);
  const state: TicketState | undefined =
    status !== null && Object.hasOwn(repo.statusMap, status) ? repo.statusMap[status] : undefined;
  // An item with no Status is kept (Backlog); one whose Status is not mapped is skipped.
  if (status !== null && state === undefined) return "unmapped";
  const closed = c.state === "CLOSED";
  const updatedAt = Math.max(ms(node.updatedAt), ms(c.updatedAt));
  if ((closed || state === "done") && now - updatedAt > DONE_VISIBLE_MS) return null;
  const labels = names(c.labels);
  const field = singleSelect(node.priority);
  const fromLabel = field === null ? labelPriority(labels) : null;
  return {
    repoId: repo.id,
    issueNumber: c.number as number,
    ...(typeof path(c, "author", "login") === "string"
      ? { author: str(path(c, "author", "login"), "") }
      : {}),
    title: str(c.title, ""),
    status: status ?? "",
    state: state ?? "planned",
    labels,
    assignees: logins(c.assignees),
    priority: field ?? fromLabel,
    prioritySource: field !== null ? "field" : fromLabel !== null ? "label" : null,
    closed,
    ...(closed && ms(c.closedAt) > 0 ? { closedAt: ms(c.closedAt) } : {}),
    updatedAt,
    createdAt: ms(c.createdAt),
    itemId: typeof node.id === "string" ? node.id : null,
    projectId: null,
    url: str(c.url, ""),
    stage: option<Stage>(node.stage, STAGES),
    owner: option<Owner>(node.owner, OWNERS),
    size: singleSelect(node.size),
    // Only a parent in this repo is shown; a cross-repo parent has no card here.
    parent:
      path(c, "parent", "repository", "name") === repoName &&
      typeof path(c, "parent", "number") === "number"
        ? (path(c, "parent", "number") as number)
        : null,
    subIssues:
      num(path(c, "subIssuesSummary", "total")) > 0
        ? {
            done: num(path(c, "subIssuesSummary", "completed")),
            total: num(path(c, "subIssuesSummary", "total")),
          }
        : null,
    blockedBy: blockers(c.blockedBy),
    ...afterOf(c.body),
    ...defectRefsOf(repo.github, labels, c.body),
    milestone:
      typeof path(c, "milestone", "title") === "string"
        ? str(path(c, "milestone", "title"), "")
        : null,
  };
}

const openClosed = (v: unknown): "open" | "closed" => (v === "OPEN" ? "open" : "closed");

/** The configured repo a GraphQL `repository { name owner { login } }` names (case-insensitive), else null. */
function repoIdOf(repos: CcConfig["repos"], node: Record<string, unknown>): RepoId | null {
  const name = path(node, "repository", "name");
  const owner = path(node, "repository", "owner", "login");
  if (typeof name !== "string" || typeof owner !== "string") return null;
  const slug = `${owner}/${name}`.toLowerCase();
  return repos.find((r) => r.github.toLowerCase() === slug)?.id ?? null;
}

/** One issue comment: who wrote it (null for a deleted account) and what it says. */
export interface IssueComment {
  author: string | null;
  body: string;
}

/**
 * The issue's newest comment that `skip` does not pass over, reading back through its comment pages
 * until one is found; null when every comment is skipped, it has none, or GitHub has no such issue.
 */
export async function fetchLastComment(
  repo: CcConfig["repos"][number],
  number: number,
  gql: Gql,
  skip: (c: IssueComment) => boolean,
): Promise<IssueComment | null> {
  const [owner = "", name = ""] = repo.github.split("/");
  let before: string | null = null;
  for (;;) {
    let data: unknown;
    try {
      data = await call(gql, RECENT_COMMENTS_QUERY, { owner, name, number, before });
    } catch (e) {
      // GitHub reports a missing issue as a GraphQL error (NOT_FOUND), which makeGql throws
      if (/could not resolve to an issue/i.test(errMsg(e))) return null;
      throw e;
    }
    const comments = path(data, "repository", "issue", "comments");
    const nodes = path(comments, "nodes");
    if (!Array.isArray(nodes)) return null;
    for (const n of nodes.filter(isObj).reverse()) {
      if (typeof n.body !== "string") continue;
      const author = path(n, "author", "login");
      const c = { author: typeof author === "string" ? author : null, body: n.body };
      if (!skip(c)) return c;
    }
    const cursor = path(comments, "pageInfo", "startCursor");
    if (path(comments, "pageInfo", "hasPreviousPage") !== true || typeof cursor !== "string") {
      return null;
    }
    before = cursor;
  }
}

/**
 * One issue's detail, or null when GitHub has no such issue in the repo. `repos` are the configured
 * repos its sub-issues and PRs are matched to (default: just `repo`).
 */
export async function fetchTicket(
  repo: CcConfig["repos"][number],
  number: number,
  gql: Gql,
  repos: CcConfig["repos"] = [repo],
): Promise<TicketView | null> {
  const [owner = "", name = ""] = repo.github.split("/");
  let data: unknown;
  try {
    data = await call(gql, ISSUE_QUERY, { owner, name, number });
  } catch (e) {
    // GitHub reports a missing issue as a GraphQL error (NOT_FOUND), which makeGql throws
    if (/could not resolve to an issue/i.test(errMsg(e))) return null;
    throw e;
  }
  const issue = path(data, "repository", "issue");
  if (!isObj(issue) || typeof issue.number !== "number") return null;
  const nodes = (v: unknown): Record<string, unknown>[] =>
    isObj(v) && Array.isArray(v.nodes) ? v.nodes.filter(isObj) : [];
  const chars = Array.from(str(issue.body, ""));
  return {
    number: issue.number,
    ...(typeof path(issue, "author", "login") === "string"
      ? { author: str(path(issue, "author", "login"), "") }
      : {}),
    title: str(issue.title, ""),
    url: str(issue.url, ""),
    state: openClosed(issue.state),
    closedAt: typeof issue.closedAt === "string" ? Date.parse(issue.closedAt) || null : null,
    // read on the whole body: a section past the cut still holds a merge
    controllerCheck: controllerCheckOf(chars.join("")),
    body: chars.slice(0, TICKET_BODY_MAX).join(""),
    prototypeProblem: prototypeLinkProblem(chars.join(""), repo.github),
    bodyTruncated: chars.length > TICKET_BODY_MAX,
    bodyLength: chars.length,
    labels: names(issue.labels),
    milestone:
      typeof path(issue, "milestone", "title") === "string"
        ? str(path(issue, "milestone", "title"), "")
        : null,
    subIssues: nodes(issue.subIssues).flatMap((n) =>
      typeof n.number === "number"
        ? [
            {
              number: n.number,
              title: str(n.title, ""),
              state: openClosed(n.state),
              repoId: repoIdOf(repos, n),
            },
          ]
        : [],
    ),
    pullRequests: nodes(issue.closedByPullRequestsReferences).flatMap((n) =>
      typeof n.number === "number"
        ? [
            {
              number: n.number,
              title: str(n.title, ""),
              url: str(n.url, ""),
              state: n.merged === true ? ("merged" as const) : openClosed(n.state),
              repoId: repoIdOf(repos, n),
            },
          ]
        : [],
    ),
  };
}

/** What GitHub says of one card right now: enough to tell whether it is still Ready and unclaimed. */
export type CardNow = Pick<BoardItem, "status" | "state" | "closed" | "assignees"> & {
  labels?: string[];
};

/**
 * One issue and its card on the repo's project, read fresh. Null when GitHub has no such issue, the
 * issue is not on the project, or its Status is not one the repo maps (the board skips those too).
 */
export async function fetchCardNow(
  repo: CcConfig["repos"][number],
  number: number,
  gql: Gql,
): Promise<CardNow | null> {
  const [owner = "", name = ""] = repo.github.split("/");
  let data: unknown;
  try {
    data = await call(gql, CARD_NOW_QUERY, { owner, name, number });
  } catch (e) {
    if (/could not resolve to an issue/i.test(errMsg(e))) return null;
    throw e;
  }
  const issue = path(data, "repository", "issue");
  if (!isObj(issue)) return null;
  const items = path(issue, "projectItems", "nodes");
  const onProject = Array.isArray(items)
    ? items.find((i) => isObj(i) && path(i, "project", "number") === repo.project)
    : undefined;
  if (!isObj(onProject)) return null;
  const status = singleSelect(onProject.status);
  const state: TicketState | undefined =
    status !== null && Object.hasOwn(repo.statusMap, status) ? repo.statusMap[status] : undefined;
  if (status !== null && state === undefined) return null;
  return {
    status: status ?? "",
    state: state ?? "planned",
    closed: issue.state === "CLOSED",
    assignees: logins(issue.assignees),
    labels: names(issue.labels),
  };
}

const quote = (s: string) => `"${s.replace(/["\\]/g, "")}"`;

type RawComment = { body: string; createdAt: string };

const rawComments = (conn: unknown): RawComment[] =>
  isObj(conn) && Array.isArray(conn.nodes)
    ? conn.nodes.flatMap((c) =>
        isObj(c) && typeof c.body === "string"
          ? [{ body: c.body, createdAt: str(c.createdAt, "") }]
          : [],
      )
    : [];

/**
 * An issue's comments, paged backwards from the newest page the search carried until one holds an
 * SD-32 marker (the newest fence is authoritative, so older pages are moot after that) or
 * COMMENTS_MAX_PAGES pages in all. `truncated`: older comments remained and no marker was found.
 */
export async function fetchComments(
  repo: CcConfig["repos"][number],
  gql: Gql,
  number: number,
  first: unknown,
): Promise<{ comments: RawComment[]; truncated: boolean }> {
  const [owner = "", name = ""] = repo.github.split("/");
  let comments = rawComments(first);
  let info = path(first, "pageInfo");
  const more = () => isObj(info) && info.hasPreviousPage === true;
  for (let p = 1; p < COMMENTS_MAX_PAGES; p++) {
    if (hasQuestionFence(comments) || !more()) break;
    const before = path(info, "startCursor");
    if (typeof before !== "string") break;
    const data = await call(gql, COMMENTS_QUERY, { owner, name, number, before });
    const conn = path(data, "repository", "issue", "comments");
    if (!isObj(conn)) throw new Error("unexpected comments response");
    comments = [...rawComments(conn), ...comments];
    info = conn.pageInfo;
  }
  return { comments, truncated: !hasQuestionFence(comments) && more() };
}

/** The repo's milestones with their due dates and open and closed issue counts. */
export async function fetchMilestones(
  repo: CcConfig["repos"][number],
  gql: Gql,
): Promise<RepoGoal[]> {
  const [owner = "", name = ""] = repo.github.split("/");
  const nodes = path(
    await call(gql, MILESTONES_QUERY, { owner, name }),
    "repository",
    "milestones",
    "nodes",
  );
  if (!Array.isArray(nodes)) throw new Error(`milestones not found for ${repo.github}`);
  return nodes.flatMap((n) => {
    if (!isObj(n) || typeof n.number !== "number" || typeof n.title !== "string") return [];
    return [
      {
        repoId: repo.id,
        number: n.number,
        title: n.title,
        state: n.state === "CLOSED" ? ("closed" as const) : ("open" as const),
        dueOn: ms(n.dueOn) || null,
        open: num(path(n, "openIssues", "totalCount")),
        closed: num(path(n, "closedIssues", "totalCount")),
      },
    ];
  });
}

async function fetchEscalations(
  repo: CcConfig["repos"][number],
  gql: Gql,
): Promise<{ escalations: Escalation[]; truncated: string[] }> {
  const labels = repo.needsYouLabels ?? DEFAULT_NEEDS_YOU_LABELS;
  const base = `repo:${repo.github} is:issue is:open`;
  const queries = [
    ...TITLE_MARKERS.map((m) => `${base} in:title ${m}`),
    ...labels.map((l) => `${base} label:${quote(l)}`),
  ];
  const truncated: string[] = [];
  const seen = new Map<number, Record<string, unknown>>();
  for (const q of queries) {
    let after: string | null = null;
    for (let p = 0; p < SEARCH_MAX_PAGES; p++) {
      const data = await call(gql, SEARCH_QUERY, { q, after });
      const nodes = path(data, "search", "nodes");
      if (!Array.isArray(nodes)) throw new Error("unexpected search response");
      for (const n of nodes) {
        if (isObj(n) && typeof n.number === "number" && !seen.has(n.number)) seen.set(n.number, n);
      }
      const pi = path(data, "search", "pageInfo");
      if (!isObj(pi) || pi.hasNextPage !== true) break;
      // more results but no cursor to reach them, or the page bound: either way the list is short
      if (typeof pi.endCursor !== "string" || p === SEARCH_MAX_PAGES - 1) {
        if (!truncated.includes("search")) truncated.push("search");
        if (typeof pi.endCursor !== "string") break;
      }
      after = pi.endCursor;
    }
  }
  const out: Escalation[] = [];
  for (const [number, n] of seen) {
    const title = str(n.title, "");
    const marker = TITLE_MARKER_RE.exec(title)?.[1] as TitleMarker | undefined;
    const hasLabel = names(n.labels).some((l) => labels.includes(l));
    if (!marker && !hasLabel) continue;
    // Only a title marker is worth the extra queries: a label-only match shows the comments the
    // search carried, and says when older ones were left unread.
    let paged: { comments: RawComment[]; truncated: boolean };
    if (marker) {
      paged = await fetchComments(repo, gql, number, n.comments);
    } else {
      const carried = rawComments(n.comments);
      paged = {
        comments: carried,
        truncated:
          !hasQuestionFence(carried) && path(n.comments, "pageInfo", "hasPreviousPage") === true,
      };
    }
    if (paged.truncated) truncated.push(`comments of #${number}`);
    const comments = paged.comments;
    const question = parseAutonomyQuestion(comments);
    out.push({
      id: `${repo.id}#${number}`,
      repoId: repo.id,
      issueNumber: number,
      title,
      kind: marker ?? (question ? "autonomy-question" : "operator-decision"),
      source: marker ? "title" : "label",
      openedAt: ms(n.createdAt),
      url: str(n.url, ""),
      question,
    });
  }
  return { escalations: out.sort((a, b) => a.issueNumber - b.issueNumber), truncated };
}

const REVIEWS: Record<string, PullRequestView["review"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes",
  REVIEW_REQUIRED: "requested",
};
export const CHECKS: Record<string, PullRequestView["ci"]> = {
  SUCCESS: "passing",
  FAILURE: "failing",
  ERROR: "failing",
  PENDING: "pending",
  EXPECTED: "pending",
};
const PR_STATES: Record<string, PullRequestView["state"]> = {
  OPEN: "open",
  MERGED: "merged",
  CLOSED: "closed",
};
const MERGEABLE: Record<string, NonNullable<PullRequestView["mergeable"]>> = {
  MERGEABLE: "MERGEABLE",
  CONFLICTING: "CONFLICTING",
  UNKNOWN: "UNKNOWN",
};
const lookup = <T>(table: Record<string, T>, key: unknown): T | null =>
  typeof key === "string" && Object.hasOwn(table, key) ? (table[key] as T) : null;

const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** A PR head's checks by name, from its `statusCheckRollup`: check runs and commit statuses. */
export function parseChecks(rollup: unknown): PrCheck[] {
  const nodes = path(rollup, "contexts", "nodes");
  if (!Array.isArray(nodes)) return [];
  const out: PrCheck[] = [];
  for (const n of nodes) {
    if (!isObj(n)) continue;
    if (n.__typename === "CheckRun") {
      const name = str(n.name, "");
      if (name === "") continue;
      const attempt = path(n, "checkSuite", "workflowRun", "runAttempt");
      out.push({
        ...(typeof n.id === "string" ? { id: n.id } : {}),
        name,
        ...(typeof path(n, "checkSuite", "workflowRun", "workflow", "name") === "string"
          ? { workflow: path(n, "checkSuite", "workflowRun", "workflow", "name") as string }
          : {}),
        kind: "check",
        state:
          n.status !== "COMPLETED"
            ? "pending"
            : PASSING_CONCLUSIONS.has(str(n.conclusion, ""))
              ? "passing"
              : "failing",
        conclusion: str(n.conclusion, "") || str(n.status, ""),
        ...(typeof n.title === "string" && n.title !== "" ? { title: n.title } : {}),
        attempt: typeof attempt === "number" ? attempt : null,
        url: str(n.detailsUrl, "") || null,
        // GitHub dates a queued run from its creation, so only a run that has begun has a start.
        ...(n.status !== "QUEUED" &&
        n.status !== "WAITING" &&
        n.status !== "PENDING" &&
        n.status !== "REQUESTED" &&
        Number.isFinite(Date.parse(str(n.startedAt, "")))
          ? { startedAt: Date.parse(str(n.startedAt, "")) }
          : {}),
        ...(Number.isFinite(Date.parse(str(n.completedAt, "")))
          ? { completedAt: Date.parse(str(n.completedAt, "")) }
          : {}),
      });
    } else if (n.__typename === "StatusContext") {
      const name = str(n.context, "");
      if (name === "") continue;
      out.push({
        name,
        kind: "status",
        state: lookup(CHECKS, n.state) ?? "pending",
        ...(name === REVIEW_STATUS_CONTEXT &&
        lookup(CHECKS, n.state) === "failing" &&
        n.description === REVIEW_STATUS_INCOMPLETE
          ? { skipped: true }
          : {}),
        conclusion: str(n.state, ""),
        attempt: null,
        url: str(n.targetUrl, "") || null,
      });
    }
  }
  return out;
}

function botFindings(
  review: Record<string, unknown>,
): NonNullable<PullRequestView["repoBotReview"]>["findings"] {
  const comments = path(review, "comments", "nodes");
  if (!Array.isArray(comments)) return [];
  return comments.flatMap((comment) => {
    if (!isObj(comment) || typeof comment.path !== "string" || comment.path === "") return [];
    const body = str(comment.body, "").trim();
    const [first = "Repository bot requested a change.", ...rest] = body.split("\n");
    return [
      {
        file: comment.path,
        line: typeof comment.line === "number" && comment.line > 0 ? comment.line : 0,
        summary: first.slice(0, 500),
        scenario: (rest.join("\n").trim() || body || "The repository bot found a problem.").slice(
          0,
          1000,
        ),
        fix: body.slice(0, 2000) || "Address the repository bot's comment.",
      },
    ];
  });
}

/** A line that starts with "Verdict", after Markdown prefixes; group 1 is the rest of the line. */
const VERDICT_LINE = /^[\s>*_#-]*verdict\b(.*)$/i;
/** Markdown and punctuation before a verdict value: "**Verdict:** REQUEST CHANGES", "Verdict — APPROVE". */
const VERDICT_VALUE_PREFIX = /^[\s>*_#:—–-]+/;
const BLOCKING_VERDICT_VALUE = /^(needs? discussion|request(?:ed)? changes|changes requested)\b/i;
const APPROVING_VERDICT_VALUE = /^approved?\b/i;

/**
 * Each explicit verdict value: the rest of a "Verdict: ..." line, or for a "### Verdict" heading the
 * next non-empty line ("**NEEDS DISCUSSION** — ..."). Lines further down do not count.
 */
function verdictValues(body: string): string[] {
  const lines = body.split("\n");
  const values: string[] = [];
  lines.forEach((line, i) => {
    const match = VERDICT_LINE.exec(line);
    if (match === null) return;
    let value = (match[1] ?? "").replace(VERDICT_VALUE_PREFIX, "");
    if (value.trim() === "") {
      const next = lines.slice(i + 1).find((l) => l.replace(/[\s>]/g, "") !== "");
      value = (next ?? "").replace(VERDICT_VALUE_PREFIX, "");
    }
    values.push(value);
  });
  return values;
}

/** A finding line marked [BLOCKING], but not "[BLOCKING]: none" or "No [BLOCKING] items". */
const BLOCKING_ITEM = /^[\s>*_#+\d.)-]*\[blocking\](?![\s*_:-]*(?:none|n\/a|0)\b)/im;

/** The [BLOCKING] item lines and verdict values of a bot comment: what it asks for, not its prose. */
export function blockingAsks(body: string): string {
  const items = body.split("\n").filter((line) => BLOCKING_ITEM.test(line));
  return [...items, ...verdictValues(body)].join("\n");
}

/**
 * The bot's own text asks for changes, whatever its check or the rest of the text says: a verdict
 * value that starts with NEEDS DISCUSSION or REQUEST CHANGES, or a [BLOCKING] item.
 */
function asksForChanges(body: string): boolean {
  return (
    verdictValues(body).some((value) => BLOCKING_VERDICT_VALUE.test(value)) ||
    BLOCKING_ITEM.test(body)
  );
}

function commentVerdict(body: string): "approved" | "changes" | null {
  if (asksForChanges(body)) return "changes";
  // An explicit approving verdict wins over its own words ("APPROVED — No changes requested").
  if (verdictValues(body).some((value) => APPROVING_VERDICT_VALUE.test(value))) return "approved";
  const text = body.toLowerCase();
  const rejectionText = text.replaceAll("no issues found", "").replaceAll("no findings", "");
  if (
    /\b(not approved|changes? requested|request changes|issues? found|needs? changes)\b/.test(
      rejectionText,
    )
  ) {
    return "changes";
  }
  if (/\b(no issues found|no findings|approved|looks good)\b/.test(text)) return "approved";
  return null;
}

/** The configured bot's newest exact-head review, never GitHub's aggregate review decision. */
function repoBotReview(
  repo: CcConfig["repos"][number],
  n: Record<string, unknown>,
  headSha: string | null,
): PullRequestView["repoBotReview"] {
  const policy = repo.review;
  if (policy?.verdict !== "comment" || headSha === null) return null;
  const reviews = path(n, "reviews", "nodes");
  if (!Array.isArray(reviews)) return null;
  const review = reviews.findLast(
    (candidate) =>
      isObj(candidate) &&
      str(path(candidate, "author", "login"), "") === policy.actor &&
      str(path(candidate, "commit", "oid"), "") === headSha &&
      ["APPROVED", "CHANGES_REQUESTED"].includes(str(candidate.state, "")),
  );
  if (!isObj(review)) return null;
  const verdict = review.state === "APPROVED" ? "approved" : "changes";
  const findings = botFindings(review);
  if (verdict === "changes" && findings.length === 0) {
    const body = str(review.body, "").trim();
    findings.push({
      file: ".github/pull-request",
      line: 0,
      summary: "The repository bot requested changes.",
      scenario: body || "The configured repository bot requested changes on this head.",
      fix: body || "Address the repository bot's review and push a new commit.",
    });
  }
  return { actor: policy.actor, sha: headSha, verdict, findings };
}

/** True when every commit reference in the text (7 to 40 hex digits) is the head, in full or abbreviated. */
function namesOnlyCommit(body: string, headSha: string): boolean {
  const head = headSha.toLowerCase();
  const refs = body.toLowerCase().match(/\b[0-9a-f]{7,40}\b/g) ?? [];
  return refs.every((ref) => head.startsWith(ref));
}

/** Who posts a check-verdict bot's findings when the policy names no actor: Actions workflows. */
const DEFAULT_CHECK_BOT_ACTOR = "github-actions";

/** GraphQL names an App's login "claude" where REST says "claude[bot]": compare without the suffix. */
const botName = (login: string): string => login.replace(/\[bot\]$/, "");

/** Most findings one bot comment is stored as; fixText trims the list to its own budget. */
const BOT_COMMENT_CHUNKS_MAX = 8;

/** A long bot comment cut into pieces that each fit a finding's fix field, at line breaks where it can. */
function chunkComment(body: string): string[] {
  const chunks: string[] = [];
  let rest = body;
  while (rest.length > FINDING_FIX_MAX && chunks.length < BOT_COMMENT_CHUNKS_MAX - 1) {
    const at = rest.lastIndexOf("\n", FINDING_FIX_MAX);
    const cut = at > FINDING_FIX_MAX / 2 ? at : FINDING_FIX_MAX;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  chunks.push(rest.slice(0, FINDING_FIX_MAX));
  return chunks.filter((chunk) => chunk !== "");
}

/**
 * For a repo whose bot is judged by its check (not by a review or comment from a named actor), the
 * bot's newest PR comment on this head: the check only links an Actions log the author cannot open,
 * and the findings are in the comment. A comment counts for the head when it names it, or was
 * posted after the head commit and names no other commit.
 */
function checkBotComment(
  repo: CcConfig["repos"][number],
  n: Record<string, unknown>,
  headSha: string | null,
  headCommittedAt: number | null,
): PullRequestView["repoBotReview"] {
  const policy = repo.review;
  if (policy === undefined || policy.verdict === "comment" || headSha === null) return null;
  const comments = path(n, "comments", "nodes");
  if (!Array.isArray(comments)) return null;
  const actor = policy.actor ?? DEFAULT_CHECK_BOT_ACTOR;
  const headComments = comments.filter((candidate): candidate is Record<string, unknown> => {
    if (
      !isObj(candidate) ||
      botName(str(path(candidate, "author", "login"), "")) !== botName(actor)
    )
      return false;
    const body = str(candidate.body, "").trim();
    if (body === "") return false;
    return (
      body.includes(headSha) ||
      (headCommittedAt !== null &&
        namesOnlyCommit(body, headSha) &&
        Date.parse(str(candidate.createdAt, "")) >= headCommittedAt)
    );
  });
  // The newest comment that decides (asks for changes, or approves in its Verdict) wins; a newer
  // comment that decides nothing, such as a coverage report, never clears a blocking review.
  const decision = headComments.findLast((candidate) => {
    const body = str(candidate.body, "");
    return (
      asksForChanges(body) ||
      verdictValues(body).some((value) => APPROVING_VERDICT_VALUE.test(value))
    );
  });
  const comment = decision ?? headComments.at(-1);
  if (comment === undefined) return null;
  const body = str(comment.body, "").trim();
  return {
    actor,
    sha: headSha,
    verdict: "changes",
    ...(asksForChanges(body) ? { blocks: true as const } : {}),
    findings: chunkComment(body).map((chunk, k, all) => ({
      file: ".github/pull-request",
      line: 0,
      summary: `The repository bot requested changes${all.length > 1 ? ` (part ${k + 1} of ${all.length})` : ""}.`,
      // A multi-part comment is already in the fix fields: repeating each part's opening here would
      // spend fixText's budget twice and drop whole findings.
      scenario:
        all.length > 1
          ? `Part ${k + 1} of ${all.length} of the repository bot's comment; its text is in the suggested fix.`
          : chunk.slice(0, FINDING_SCENARIO_MAX),
      fix: chunk,
    })),
  };
}

function repoBotComment(
  repo: CcConfig["repos"][number],
  n: Record<string, unknown>,
  headSha: string | null,
  headCommittedAt: number | null,
): PullRequestView["repoBotReview"] {
  const policy = repo.review;
  if (policy?.verdict !== "comment" || headSha === null) return null;
  const comments = path(n, "comments", "nodes");
  if (!Array.isArray(comments)) return null;
  const comment = comments.findLast((candidate) => {
    if (!isObj(candidate) || str(path(candidate, "author", "login"), "") !== policy.actor)
      return false;
    const body = str(candidate.body, "");
    if (commentVerdict(body) === null) return false;
    // Some bots never write the SHA: a comment posted after the head commit still counts for it,
    // unless it names another commit.
    return (
      body.includes(headSha) ||
      (headCommittedAt !== null &&
        namesOnlyCommit(body, headSha) &&
        Date.parse(str(candidate.createdAt, "")) >= headCommittedAt)
    );
  });
  if (!isObj(comment)) return null;
  const body = str(comment.body, "").trim();
  const verdict = commentVerdict(body);
  if (verdict === null) return null;
  return {
    actor: policy.actor,
    sha: headSha,
    verdict,
    findings:
      verdict === "changes"
        ? [
            {
              file: ".github/pull-request",
              line: 0,
              summary: "The repository bot requested changes.",
              scenario: body,
              fix: "Address the repository bot's review and push a new commit.",
            },
          ]
        : [],
  };
}

const REQUIRED_CHECKS_QUERY = `query RequiredChecks($owner: String!, $name: String!) {
  ${RATE_LIMIT_SELECTION}
  repository(owner: $owner, name: $name) {
    defaultBranchRef {
      branchProtectionRule { requiredStatusChecks { context } }
      rules(first: ${PROTECTION_RULES_MAX}) {
        nodes { type parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } } }
      }
    }
  }
}`;

/** The checks the default branch's protection and rulesets require, by name; [] when none. */
export async function fetchProtectedChecks(
  repo: CcConfig["repos"][number],
  gql: Gql,
): Promise<string[]> {
  const [owner = "", name = ""] = repo.github.split("/");
  const ref = path(
    await call(gql, REQUIRED_CHECKS_QUERY, { owner, name }),
    "repository",
    "defaultBranchRef",
  );
  const contexts = (list: unknown): string[] =>
    Array.isArray(list)
      ? list.flatMap((c) =>
          typeof path(c, "context") === "string" ? [str(path(c, "context"), "")] : [],
        )
      : [];
  const rules = path(ref, "rules", "nodes");
  return [
    ...new Set([
      ...contexts(path(ref, "branchProtectionRule", "requiredStatusChecks")),
      ...(Array.isArray(rules) ? rules : []).flatMap((rule) =>
        contexts(path(rule, "parameters", "requiredStatusChecks")),
      ),
    ]),
  ].filter((c) => c !== "");
}

/** Per store, the checks each repo's default branch required at its last good read. */
const protectedChecks = new WeakMap<Store, Map<string, string[]>>();

/**
 * Re-reads what the default branch requires; a failed read forgets it, so every check decides
 * again. The failure's text, else null.
 */
async function refreshProtectedChecks(
  repo: CcConfig["repos"][number],
  store: Store,
  gql: Gql,
): Promise<string | null> {
  const byRepo = protectedChecks.get(store) ?? new Map<string, string[]>();
  protectedChecks.set(store, byRepo);
  // a repo that names its own checks never needs the read
  if ((repo.requiredChecks ?? []).length > 0) {
    byRepo.delete(repo.id);
    return null;
  }
  try {
    byRepo.set(repo.id, await fetchProtectedChecks(repo, gql));
    return null;
  } catch (e) {
    byRepo.delete(repo.id);
    return errMsg(e);
  }
}

/** Which checks decide CI on a repo's PR heads, and where that list came from. */
export interface CiDeciders {
  /** [] with source "every": every check (but mc/review) decides; with "protection": none does. */
  names: string[];
  source: "config" | "protection" | "every";
}

/**
 * The repo's `required_checks` when set; else what its default branch's protection requires,
 * leaving out mc/review and the repo's own review bot (review-once handles them); else every check.
 */
export function ciDeciders(store: Store, repo: CcConfig["repos"][number]): CiDeciders {
  const own = repo.requiredChecks ?? [];
  if (own.length > 0) return { names: [...own], source: "config" };
  const read = protectedChecks.get(store)?.get(repo.id) ?? [];
  if (read.length === 0) return { names: [], source: "every" };
  // a protection that requires only review checks leaves no CI check to decide, not every one
  const names = read.filter((c) => c !== REVIEW_STATUS_CONTEXT && c !== repo.review?.check);
  return { names, source: "protection" };
}

/** The deciders as one phrase for a park note. */
export function ciDecidedByText(d: CiDeciders): string {
  if (d.source === "config") return `required_checks names ${d.names.join(", ")}`;
  if (d.source === "protection")
    return d.names.length > 0
      ? `branch protection requires ${d.names.join(", ")}`
      : "branch protection requires only review checks";
  return "every check decides";
}

/**
 * The CI verdict of a PR head's checks as the deciders judge it. The repo's review bot is its own
 * gate, so its check never decides CI. With no deciding check left, reported checks pass unless one
 * of them is failing: a failing check of any name fails CI.
 */
export function prCiVerdict(
  repo: CcConfig["repos"][number],
  deciders: CiDeciders,
  checks: readonly PrCheck[],
): CiVerdict {
  const own =
    repo.review === undefined ? checks : checks.filter((c) => c.name !== repo.review?.check);
  const names = deciders.names.filter((c) => c !== repo.review?.check);
  if (deciders.source !== "every" && names.length === 0) {
    const reported = own.filter((c) => c.name !== REVIEW_STATUS_CONTEXT);
    const failing = [...new Set(reported.filter((c) => c.state === "failing").map((c) => c.name))];
    const ci = failing.length > 0 ? "failing" : reported.length > 0 ? "passing" : null;
    return { ci, failing, pending: [], missing: [] };
  }
  return ciVerdict(own, names);
}

function mapPr(
  repo: CcConfig["repos"][number],
  n: Record<string, unknown>,
  deciders: CiDeciders,
): PullRequestView | null {
  if (typeof n.number !== "number") return null;
  const branch = str(n.headRefName, "");
  const closing = path(n, "closingIssuesReferences", "nodes");
  const closingIssues = Array.isArray(closing)
    ? closing.flatMap((issue) =>
        isObj(issue) &&
        typeof issue.number === "number" &&
        str(path(issue, "repository", "nameWithOwner"), "").toLowerCase() ===
          repo.github.toLowerCase()
          ? [issue.number]
          : [],
      )
    : [];
  const first = closingIssues[0];
  const rollup = path(n, "commits", "nodes");
  const last = Array.isArray(rollup) ? rollup[0] : undefined;
  const headOid = path(last, "commit", "oid");
  const headSha = typeof headOid === "string" && headOid !== "" ? headOid : null;
  const committed = Date.parse(str(path(last, "commit", "committedDate"), ""));
  const headCommittedAt = Number.isNaN(committed) ? null : committed;
  const checks = parseChecks(path(last, "commit", "statusCheckRollup"));
  return {
    repoId: repo.id,
    number: n.number,
    title: str(n.title, ""),
    url: str(n.url, ""),
    branch,
    ...(str(n.baseRefName, "") === "" ? {} : { base: str(n.baseRefName, "") }),
    // The loops name the ticket in the branch and almost never write "Closes #n".
    ticket:
      inferTicket(branch, repo.id) ?? (typeof first === "number" ? `${repo.id}#${first}` : null),
    closingIssues,
    state: lookup(PR_STATES, n.state) ?? "closed",
    isDraft: n.isDraft === true,
    review: lookup(REVIEWS, n.reviewDecision),
    // A configured repository bot is its own review gate. Its failed check must reach the author
    // as review findings, rather than parking the run as an ordinary CI failure.
    ci: prCiVerdict(repo, deciders, checks).ci,
    checks,
    createdAt: ms(n.createdAt),
    updatedAt: ms(n.updatedAt),
    mergedAt: typeof n.mergedAt === "string" ? ms(n.mergedAt) : null,
    mergeCommitSha: str(path(n, "mergeCommit", "oid"), "") || null,
    headSha,
    repoBotReview:
      repoBotReview(repo, n, headSha) ??
      repoBotComment(repo, n, headSha, headCommittedAt) ??
      checkBotComment(repo, n, headSha, headCommittedAt),
    mergeable: lookup(MERGEABLE, n.mergeable),
    isCrossRepository: typeof n.isCrossRepository === "boolean" ? n.isCrossRepository : null,
    author: str(path(n, "author", "login"), "") || null,
    assignees: logins(n.assignees),
    additions: typeof n.additions === "number" ? n.additions : null,
    deletions: typeof n.deletions === "number" ? n.deletions : null,
    changedFiles: typeof n.changedFiles === "number" ? n.changedFiles : null,
    ...prFiles(n.files),
  };
}

/** The diff's files; nothing when the response had none, so a partial read never clears them. */
function prFiles(raw: unknown): { files?: PrFileInput[] } {
  const nodes = path(raw, "nodes");
  if (!Array.isArray(nodes)) return {};
  return {
    files: nodes.flatMap((f) =>
      typeof path(f, "path") === "string"
        ? [{ path: str(path(f, "path"), ""), changeType: str(path(f, "changeType"), "") }]
        : [],
    ),
  };
}

/** Read the rest of a large diff; never join file lists from different heads. */
async function completePrFiles(
  repo: CcConfig["repos"][number],
  node: Record<string, unknown>,
  gql: Gql,
  store: Store,
): Promise<PullRequestView | null> {
  const pr = mapPr(repo, node, ciDeciders(store, repo));
  if (!pr || pr.changedFiles == null || (pr.files?.length ?? 0) >= pr.changedFiles) return pr;
  const [owner = "", name = ""] = repo.github.split("/");
  let info = path(node, "files", "pageInfo");
  const seen = new Set<string>();
  while ((pr.files?.length ?? 0) < pr.changedFiles) {
    const after = path(info, "endCursor");
    if (path(info, "hasNextPage") !== true || typeof after !== "string" || seen.has(after))
      throw new Error(`#${pr.number}: incomplete changed-file list`);
    seen.add(after);
    const data = await call(
      gql,
      `query PullRequestFiles($owner: String!, $name: String!, $number: Int!, $after: String!) {
      ${RATE_LIMIT_SELECTION}
      repository(owner: $owner, name: $name) { pullRequest(number: $number) {
        headRefOid
        files(first: ${PR_FILES_MAX}, after: $after) { pageInfo { hasNextPage endCursor } nodes { path changeType } }
      } }
    }`,
      { owner, name, number: pr.number, after },
    );
    const next = path(data, "repository", "pullRequest");
    if (path(next, "headRefOid") !== pr.headSha)
      throw new Error(`#${pr.number}: head changed while reading its files`);
    pr.files = [...(pr.files ?? []), ...(prFiles(path(next, "files")).files ?? [])];
    info = path(next, "files", "pageInfo");
  }
  return pr;
}

/**
 * Pull requests, newest update first. `all: false` reads page 1 only (every poll); `all: true`
 * pages until a node is older than PR_KEEP_MS or it uses its PR node budget, returning only nodes
 * within it. A 5xx can shrink later pages, but never raises that budget.
 * `nodes` is how many nodes GitHub returned, before that filter: 0 means it returned none.
 */
async function fetchPrs(
  repo: CcConfig["repos"][number],
  gql: Gql,
  now: number,
  all: boolean,
  store: Store,
  observe: boolean,
): Promise<{
  prs: PullRequestView[];
  nodes: number;
  main?: Parameters<typeof observeFlightMain>[2];
}> {
  const [owner = "", name = ""] = repo.github.split("/");
  const out: PullRequestView[] = [];
  let main: Parameters<typeof observeFlightMain>[2] | undefined;
  let nodes = 0;
  let after: string | null = null;
  let size = PR_PAGE_SIZE;
  let remaining = all ? PR_NODE_BUDGET : 0;
  for (let p = 0; all || p === 0; p++) {
    let pageSize = all ? Math.min(size, remaining) : size;
    let data: unknown;
    for (;;) {
      try {
        data = await call(gql, prsQuery(p === 0, pageSize), { owner, name, after });
        break;
      } catch (e) {
        // A 5xx on a page (too heavy to finish in time, as on a busy repo): read it again at half
        // the size, and keep that size, with more pages for the same budget. A dropped connection
        // (status null) says nothing about the page's size; a one-PR page that still fails throws.
        const serverError = e instanceof GqlTransportError && e.status !== null && isTransient(e);
        if (pageSize <= 1 || !serverError) throw e;
        size = pageSize = Math.floor(pageSize / 2);
      }
    }
    if (p === 0) {
      const head = path(data, "repository", "defaultBranchRef", "target");
      const sha = path(head, "oid");
      if (typeof sha === "string" && sha !== "") {
        main = {
          sha,
          ci: lookup(CHECKS, path(head, "statusCheckRollup", "state")),
          at: now,
          committedAt:
            typeof path(head, "committedDate") === "string"
              ? Date.parse(path(head, "committedDate") as string)
              : undefined,
          checks: mainFailures(path(head, "statusCheckRollup", "contexts", "nodes")),
        };
      }
    }
    const conn = path(data, "repository", "pullRequests");
    if (!isObj(conn) || !Array.isArray(conn.nodes))
      throw new Error("unexpected pull requests response");
    let reachedOld = false;
    nodes += conn.nodes.length;
    for (const n of conn.nodes) {
      if (!isObj(n)) continue;
      const pr = await completePrFiles(repo, n, gql, store);
      if (!pr) continue;
      if (all && now - pr.updatedAt > PR_KEEP_MS) {
        reachedOld = true;
        continue;
      }
      out.push(pr);
    }
    const pi = isObj(conn.pageInfo) ? conn.pageInfo : {};
    if (reachedOld || pi.hasNextPage !== true || typeof pi.endCursor !== "string") break;
    after = pi.endCursor;
    if (all) {
      remaining -= pageSize;
      if (remaining === 0) break;
    }
  }
  if (observe) observeFlightChecks(store, repo.id, out, now);
  return { prs: out, nodes, main };
}

/** Which change topics a GitHub read changed: the scheduler emits only those (#26 A1). */
export interface GithubChanges {
  /** Board rows, the goal, or pull requests. */
  boards: boolean;
  escalations: boolean;
}

/**
 * The hourly sweep: reads up to its PR node budget and replaces the repo's PR rows with what it
 * read (dropping rows older than PR_KEEP_DAYS), except rows a poll read after this read began
 * (`now`, taken just before the first page; a poll stamps its rows with its own clock just before
 * its PR read). A failure, or GitHub returning no nodes, keeps the old rows; it never throws.
 */
export async function sweepPullRequests(
  repo: CcConfig["repos"][number],
  store: Store,
  gql: Gql,
  now: number,
  observe = false,
): Promise<GithubChanges> {
  const collector = prSweepCollector(repo.id);
  let boards = false;
  try {
    const read = () => fetchPrs(repo, gql, now, true, store, observe);
    const { prs, nodes, main } = await read().catch(async (e: unknown) => {
      if (!isTransient(e)) throw e;
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      return read();
    });
    // GitHub returning no nodes at all is no data, not "no PRs": it must not wipe the rows until
    // the next poll. Nodes that are all older than the keep window do prune.
    if (nodes > 0) boards = store.sweepPullRequests(repo.id, prs, now);
    if (main) (observe ? observeFlightMain : recordMain)(store, repo.id, main);
    store.setStatus(collector, true, null);
  } catch (e) {
    store.setStatus(collector, false, `${errMsg(e)} at ${new Date(now).toISOString()}`);
  }
  return { boards, escalations: false };
}

/**
 * Re-reads only the PRs the engine waits on (CI, a merge), one query each, merged into the stored
 * rows. A failure keeps what was read so far, marks the repo's collector with `prs:`; it never throws.
 * A success leaves the status alone: the next board read rewrites it.
 */
export async function collectWaitedPrs(
  repo: CcConfig["repos"][number],
  store: Store,
  gql: Gql,
  numbers: number[],
  clock: () => number,
  observe = false,
): Promise<GithubChanges> {
  const [owner = "", name = ""] = repo.github.split("/");
  const readAt = clock();
  const prs: PullRequestView[] = [];
  let failure: string | null = null;
  try {
    for (const number of numbers) {
      const node = path(
        await call(gql, PR_QUERY, { owner, name, number }),
        "repository",
        "pullRequest",
      );
      const pr = isObj(node) ? await completePrFiles(repo, node, gql, store) : null;
      if (pr) prs.push(pr);
    }
  } catch (e) {
    failure = errMsg(e);
  }
  if (observe) observeFlightChecks(store, repo.id, prs, readAt);
  const boards = prs.length > 0 && store.upsertPullRequests(repo.id, prs, readAt);
  if (failure !== null) {
    store.setStatus(
      githubCollector(repo.id),
      false,
      `prs: ${failure} at ${new Date(clock()).toISOString()}`,
    );
  }
  return { boards, escalations: false };
}

/**
 * How long a board that had cards is kept while every board read comes back with no items. GitHub's
 * project reads can flap between full and empty while it is degraded (22 Oct: one in six full).
 */
export const EMPTY_BOARD_GRACE_MS = 15 * 60_000;
/** Per store, when each repo's board reads started coming back empty over a board that had cards. */
const emptyBoards = new WeakMap<Store, Map<string, number>>();

/** Most PRs named on `After PR` lines that one poll reads one by one. */
const NAMED_PRS_MAX = 20;

/**
 * Reads the PRs an open card's `After PR` line names that the PR pages left out (older than the
 * sweep window, or past the newest page), so a named PR is never taken for absent while it is open.
 * True when a stored row changed.
 */
async function readNamedPrs(
  repo: CcConfig["repos"][number],
  store: Store,
  gql: Gql,
  clock: () => number,
): Promise<boolean> {
  const have = new Set(store.pullRequests(repo.id).map((p) => p.number));
  const missing = [
    ...new Set(
      store
        .board(repo.id)
        .filter((c) => !c.closed)
        .flatMap((c) => c.after?.prs ?? []),
    ),
  ]
    .filter((n) => !have.has(n))
    .slice(0, NAMED_PRS_MAX);
  if (missing.length === 0) return false;
  const [owner = "", name = ""] = repo.github.split("/");
  const readAt = clock();
  const prs: PullRequestView[] = [];
  for (const number of missing) {
    const node = path(
      await call(gql, PR_QUERY, { owner, name, number }),
      "repository",
      "pullRequest",
    );
    const pr = isObj(node) ? await completePrFiles(repo, node, gql, store) : null;
    if (pr) prs.push(pr);
  }
  return store.upsertPullRequests(repo.id, prs, readAt);
}

/**
 * Read-only refresh of one repo's board and escalations. Each part replaces its rows only when it
 * fully succeeded; a failure keeps the previous rows, is recorded in collector status, and never throws.
 * `now` is when the poll started; `clock` is read just before the PR read, to stamp those rows.
 */
export async function collectGithub(
  repo: CcConfig["repos"][number],
  store: Store,
  gql: Gql,
  now: number,
  clock: () => number = () => now,
  observe = false,
): Promise<GithubChanges> {
  const failures: string[] = [];
  const changes: GithubChanges = { boards: false, escalations: false };
  let unmapped = 0;
  let recovered = 0;
  let truncated: string[] = [];
  try {
    const board = await fetchBoard(repo, gql, now);
    if (board.url !== null) {
      const urls = projectUrls.get(store) ?? new Map<string, string>();
      projectUrls.set(store, urls);
      urls.set(repo.id, board.url);
    }
    // GitHub can answer a board read with no items while it is degraded. Over a board that had
    // cards, empty answers keep the board and say so until they have lasted EMPTY_BOARD_GRACE_MS.
    const empties = emptyBoards.get(store) ?? new Map<string, number>();
    emptyBoards.set(store, empties);
    const kept = store.board(repo.id).length;
    const since = empties.get(repo.id) ?? now;
    if (board.raw === 0 && kept > 0 && now - since < EMPTY_BOARD_GRACE_MS) {
      empties.set(repo.id, since);
      failures.push(`board: board poll returned no items; kept the last board (${kept})`);
    } else {
      empties.delete(repo.id);
      changes.boards = store.replaceBoard(repo.id, board.items);
      unmapped = board.unmapped;
      recovered = board.recovered;
    }
  } catch (e) {
    const [owner = ""] = repo.github.split("/");
    failures.push(`board: ${ssoRefusal(e, owner) ?? errMsg(e)}`);
  }
  // Before the PR read, so its verdicts use what the default branch requires now.
  const protectionFailure = await refreshProtectedChecks(repo, store, gql);
  try {
    const found = await fetchEscalations(repo, gql);
    changes.escalations = store.replaceEscalations(repo.id, found.escalations);
    truncated = found.truncated;
  } catch (e) {
    failures.push(`escalations: ${errMsg(e)}`);
  }
  try {
    // Page 1 only, merged into what the sweep stored; the sweep does the paging and the pruning.
    // Stamped just before the read, not at the poll's start: the board and escalation reads above
    // can take seconds, and a sweep that began in between must not count as newer than this read.
    const readAt = clock();
    const read = await fetchPrs(repo, gql, readAt, false, store, observe);
    if (store.upsertPullRequests(repo.id, read.prs, readAt)) {
      changes.boards = true;
    }
    if (read.main) (observe ? observeFlightMain : recordMain)(store, repo.id, read.main);
  } catch (e) {
    // Keep the rows, but say they are the last good read.
    store.markPullRequestsStale(repo.id);
    failures.push(`prs: ${errMsg(e)}`);
  }
  try {
    if (await readNamedPrs(repo, store, gql, clock)) changes.boards = true;
  } catch (e) {
    failures.push(`named prs: ${errMsg(e)}`);
  }
  try {
    store.replaceMilestones(repo.id, await fetchMilestones(repo, gql));
  } catch (e) {
    failures.push(`milestones: ${errMsg(e)}`);
  }
  const collector = githubCollector(repo.id);
  if (failures.length > 0) {
    store.setStatus(collector, false, `${failures.join("; ")} at ${new Date(now).toISOString()}`);
  } else {
    const notes = [
      ...(unmapped > 0 ? [`skipped ${unmapped} board item(s) with unmapped status`] : []),
      ...(recovered > 0
        ? [`project list missed ${recovered} items; read them from the issues`]
        : []),
      ...(truncated.length > 0 ? [`truncated: ${truncated.join(", ")} hit the page bound`] : []),
      ...(protectionFailure !== null
        ? [`required checks: ${protectionFailure}; every check decides CI`]
        : []),
    ];
    store.setStatus(collector, true, notes.length > 0 ? notes.join("; ") : null);
  }
  return changes;
}

export { isObj } from "@mc/core";

/** The default branch query deliberately fetches only the evidence needed by FLIGHT. */
function mainFailures(nodes: unknown): { name: string; url: string | null }[] {
  if (!Array.isArray(nodes)) return [];
  return nodes.flatMap((node) => {
    if (!isObj(node)) return [];
    if (
      typeof node.name === "string" &&
      typeof node.conclusion === "string" &&
      ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(
        node.conclusion,
      )
    ) {
      return [{ name: node.name, url: str(node.detailsUrl, "") || null }];
    }
    if (typeof node.context === "string" && ["FAILURE", "ERROR"].includes(str(node.state, ""))) {
      return [{ name: node.context, url: str(node.targetUrl, "") || null }];
    }
    return [];
  });
}

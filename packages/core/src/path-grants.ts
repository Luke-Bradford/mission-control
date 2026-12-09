/**
 * A ticket whose change sits outside every seat's area (the root `package.json`, `.gitignore`) lists
 * the files in a `Paths:` line. FLIGHT approves them with a logged decision before the start; the
 * run that starts may then write exactly those files, and no other run may.
 */
import {
  foldForMatch,
  globMatches,
  isProtectedPath,
  pathInArea,
  WORKFLOW_GLOB,
} from "./runtime.ts";

/** A `Paths:` line of a ticket body, with an optional list marker in front. */
const PATHS_LINE = /^[ \t]*(?:[-*][ \t]+)?Paths:[ \t]*(.*)$/gm;
/** One path: plain segments joined with `/`; no glob, no `.` or `..` segment, no leading or trailing `/`. */
const PLAIN_PATH = /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/;

/**
 * Files the crew's own rules and hooks run from, or that hide a file from the hub's diff reads. No
 * grant covers them: a seat that could write them could widen its own write set.
 */
export const UNGRANTABLE_PATHS = [
  ".git",
  ".github/**",
  ".husky/**",
  ".claude/**",
  ".codex/**",
  ".gitmodules",
  ".gitattributes",
  ".npmrc",
  ".pnpmfile.cjs",
] as const;

/** The paths a ticket body lists in its `Paths:` lines, in order, once each. Empty when none. */
export function ticketPathGrants(body: string): string[] {
  const found: string[] = [];
  for (const m of body.matchAll(PATHS_LINE)) {
    for (const raw of (m[1] ?? "").split(/[\s,]+/)) {
      const p = raw.replace(/^`+|`+$/g, "");
      if (p !== "" && !found.includes(p)) found.push(p);
    }
  }
  return found;
}

/** Ticket Paths entries outside `area` or protected by the repo, which need validation and a FLIGHT grant. */
export function pathsNeedingGrant(
  area: readonly string[],
  paths: readonly string[],
  extra: readonly string[] = [],
  workflowsOpen = false,
): string[] {
  return paths.filter(
    (path) =>
      // a superuser repo's seat writes .github/** without a grant
      !openWorkflowPath(path, extra, workflowsOpen) &&
      (!entryInArea(area, path) || isProtectedPath(path, extra, workflowsOpen)),
  );
}

/**
 * Whether every path `entry` can match lies in `area`. An entry with a `.` or `..` segment never
 * does: `globMatches` reads it as text, so `apps/server/../x` would pass as under `apps/server`.
 * A plain file is matched as `pathInArea` does. A glob counts as inside only when some area glob
 * provably covers it segment by segment; anything else is kept for the grant checks.
 */
function entryInArea(area: readonly string[], entry: string): boolean {
  const e = entry.split("/");
  if (e.some((s) => s === "." || s === "..")) return false;
  if (!entry.includes("*")) return pathInArea(area, entry);
  if (area.length === 0 || area.includes(entry)) return true;
  if (e.some((s) => s.includes("**") && s !== "**")) return false;
  return area.some((g) => {
    const a = g.split("/");
    return !a.some((s) => s.includes("**") && s !== "**") && globCovers(a, 0, e, 0);
  });
}

/** Whether the segments of area glob `a` from `ai` cover everything the segments of `e` from `ei` can match. */
function globCovers(a: readonly string[], ai: number, e: readonly string[], ei: number): boolean {
  if (ai === a.length) return true;
  const seg = a[ai] as string;
  if (seg === "**") {
    if (ai === a.length - 1) return true;
    for (let j = ei; j <= e.length; j++) if (globCovers(a, ai + 1, e, j)) return true;
    return false;
  }
  if (ei === e.length || e[ei] === "**") return false;
  return (seg === "*" || seg === e[ei]) && globCovers(a, ai + 1, e, ei + 1);
}

/**
 * Why `path` cannot be granted, or null. A grant names one file. A nested file that a protected
 * glob covers is refused as well: the CLI's Edit denies match those globs at any depth and cannot
 * be narrowed to one nested file. A Codex seat's edits go through `codexEditAllowed`, which checks
 * grants first, so `codex` lifts that one refusal.
 */
export function pathGrantProblem(
  path: string,
  extra: readonly string[] = [],
  codex = false,
  workflowsOpen = false,
): string | null {
  if (!PLAIN_PATH.test(path) || path.split("/").some((s) => s === "." || s === "..")) {
    return "it is not a plain repo-relative file path";
  }
  if (path.split("/").includes(".git")) return "it is inside a .git folder";
  if (
    !openWorkflowPath(path, extra, workflowsOpen) &&
    UNGRANTABLE_PATHS.some((g) => globMatches(g, foldForMatch(path), true) || globMatches(g, path))
  ) {
    return "the crew's own rules and hooks run from it";
  }
  if (!codex && path.includes("/") && isProtectedPath(path, extra, workflowsOpen))
    return NESTED_PROTECTED_PROBLEM;
  return null;
}

export const NESTED_PROTECTED_PROBLEM =
  "a protected-file rule covers it in a folder, so only a file at the repo's top can be granted";

/** Whether a run holding `grants` may write `path`. A grant is the exact file, folded as APFS folds names. */
export function grantedPath(grants: readonly string[], path: string): boolean {
  const p = foldForMatch(path);
  return grants.some((g) => foldForMatch(g) === p);
}

/** Whether `path` is a file under `.github/`, folded as APFS folds names. */
export function isWorkflowPath(path: string): boolean {
  const p = foldForMatch(path);
  if (p.split("/").some((s) => s === "." || s === "..")) return false;
  return p.startsWith(".github/") && globMatches(WORKFLOW_GLOB, p, true);
}

/** Whether `path` is a workflow file that an open (superuser) repo lets a seat write, past the repo's own protected-file rules. */
function openWorkflowPath(path: string, extra: readonly string[], workflowsOpen: boolean): boolean {
  return workflowsOpen && isWorkflowPath(path) && !isProtectedPath(path, extra, true);
}

/**
 * Whether a run may write `path` outside its area and the protected set: FLIGHT granted it, or the
 * repo is a superuser one (`workflowsOpen`) and it sits under `.github/`.
 */
export function seatGrantedPath(
  grants: readonly string[],
  path: string,
  workflowsOpen: boolean,
  extra: readonly string[] = [],
): boolean {
  // a repo's own protected-file rule over .github/ still wins over the open workflows
  return grantedPath(grants, path) || openWorkflowPath(path, extra, workflowsOpen);
}

/** The words of the FLIGHT decision that approves `paths` for `ref`; `approvedGrantPaths` reads them back. */
export const grantDecisionText = (ref: string, paths: readonly string[]): string =>
  `Approved ${ref} to write ${paths.join(", ")}`;

/** The paths a grant decision's text approves, or an empty list for text that is not one. */
export function approvedGrantPaths(ref: string, decision: string): string[] {
  const head = `Approved ${ref} to write `;
  return decision.startsWith(head) ? decision.slice(head.length).split(", ") : [];
}

export const grantRefusedText = (ref: string, paths: readonly string[]): string =>
  `Not started: ${ref} lists Paths: ${paths.join(", ")} outside the seat's area, and FLIGHT has not approved them. FLIGHT approves with mc start_seat { paths }.`;
export const grantUngrantableText = (path: string, why: string): string =>
  `Not started: Paths: ${path} cannot be granted: ${why}.`;
export const GRANT_NOT_LISTED_TEXT =
  "Not started: paths were given, but the ticket has no Paths: line. Add the line to the ticket, then start it again.";
export const grantNotOnTicketText = (ref: string, paths: readonly string[]): string =>
  `Not started: ${paths.join(", ")} is not in ${ref}'s Paths: line. A grant covers only what the ticket lists.`;
export const GRANT_PLANNER_TEXT = "Not started: a planner writes no files, so paths do not apply.";

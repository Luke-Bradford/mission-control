import { COMMS_CONTROLLER } from "@mc/core";

/** The reasons that stay the operator's whatever a repo's direction hands to FLIGHT. */
const OPERATOR_ONLY_REASONS: ReadonlySet<string> = new Set([
  "money",
  "in-person",
  "unrebuildable-loss",
  "outside-access",
  "reserved-approval",
]);

/** A sentence of a repo's direction that hands FLIGHT the decision and forbids asking the operator. */
const FLIGHT_DECIDES = /FLIGHT decides\b[\s\S]*?\bnever ask the operator\b/i;
/**
 * A GitHub workflow file, by its path (in the question, a link or an option): protected, so only the
 * controller can change it. Words alone ("review workflow") also name product features, so a
 * question routes to the controller only when it names the file.
 */
const WORKFLOW_PATH = /\.github\/workflows\/[\w.-]+/;

/** The sentence of `direction` that says FLIGHT decides and never asks the operator, if any. */
export function flightDecidesOrder(direction: string | undefined): string | null {
  if (!direction) return null;
  const match = FLIGHT_DECIDES.exec(direction);
  if (!match) return null;
  // widen to the whole sentence (or line) that holds the order, so the quote reads on its own
  const line = direction.lastIndexOf("\n", match.index);
  const stop = direction.lastIndexOf(". ", match.index);
  const start = Math.max(line === -1 ? 0 : line + 1, stop === -1 ? 0 : stop + 2);
  const tail = direction.slice(match.index + match[0].length);
  const end = /[.\n]/.exec(tail);
  return direction
    .slice(start, match.index + match[0].length + (end ? end.index + 1 : tail.length))
    .trim();
}

/** The first of `labels` that `order` names as a whole word, if any (a label may hold hyphens). */
function namedLabel(order: string, labels: readonly string[]): string | null {
  const lower = order.toLowerCase();
  return (
    labels.find((label) => {
      const want = label.toLowerCase();
      for (let at = lower.indexOf(want); at !== -1; at = lower.indexOf(want, at + 1)) {
        const before = lower[at - 1] ?? " ";
        const after = lower[at + want.length] ?? " ";
        if (!/[\w-]/.test(before) && !/[\w-]/.test(after)) return true;
      }
      return false;
    }) ?? null
  );
}

/**
 * Why an operator question must not reach Needs you (#2544), or null when it may: the repo's
 * direction gives FLIGHT the decision for a label the main ticket carries, or only the controller
 * can make the change. A protected item and an operator-only reason always reach the operator.
 */
export function misroutedOperatorQuestion(input: {
  direction: string | undefined;
  /** The main ticket's board labels; none when the question has no ticket on the board. */
  labels: readonly string[];
  whyOperator: string | undefined;
  protectedItem: boolean;
  texts: readonly string[];
}): string | null {
  if (input.protectedItem || OPERATOR_ONLY_REASONS.has(input.whyOperator ?? "")) return null;
  const path = input.texts.map((text) => WORKFLOW_PATH.exec(text)?.[0]).find(Boolean);
  if (path)
    return `Not briefed: ${path} is a protected file. Seats and FLIGHT cannot change it, and the controller can, so the change is the controller's. Send it to ${COMMS_CONTROLLER} in Comms instead of Needs you.`;
  const order = flightDecidesOrder(input.direction);
  const label = order === null ? null : namedLabel(order, input.labels);
  if (order !== null && label !== null)
    return `Not briefed: this repo's direction gives ${label} decisions to you. It says: "${order}" Decide it yourself, record the decision on the ticket, and carry on. Only money, in-person work, an unrebuildable loss, outside access or a reserved approval goes to the operator.`;
  return null;
}

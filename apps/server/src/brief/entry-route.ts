import { COMMS_CONTROLLER } from "@mc/core";

/** The reasons that stay the operator's whatever a repo's direction hands to FLIGHT. */
const OPERATOR_ONLY_REASONS: ReadonlySet<string> = new Set([
  "money",
  "security-exception",
  "irreversible",
  "floor-approval",
]);

/** A sentence of a repo's direction that hands FLIGHT the decision and forbids asking the operator. */
const FLIGHT_DECIDES = /FLIGHT decides\b[\s\S]*?\bnever ask the operator\b/i;
/**
 * A GitHub workflow file, by path (in a link or an option) or in words (the question itself may not
 * hold a path): protected, so only the controller can change it.
 */
const WORKFLOW_PATH = /\.github\/workflows\/[\w.-]+/;
const WORKFLOW_WORDS = /\b(?:GitHub|CI|review|review-gate|protected) workflow\b|\bworkflow file\b/i;

/** The sentence of `direction` that says FLIGHT decides and never asks the operator, if any. */
export function flightDecidesOrder(direction: string | undefined): string | null {
  if (!direction) return null;
  const match = FLIGHT_DECIDES.exec(direction);
  if (!match) return null;
  // widen to the whole sentence (or line) that holds the order, so the quote reads on its own
  const start = Math.max(
    direction.lastIndexOf("\n", match.index) + 1,
    direction.lastIndexOf(". ", match.index) + 2,
  );
  const tail = direction.slice(match.index + match[0].length);
  const end = /[.\n]/.exec(tail);
  return direction
    .slice(start, match.index + match[0].length + (end ? end.index + 1 : tail.length))
    .trim();
}

/**
 * Why an operator question must not reach Needs you (#2544), or null when it may: the repo's
 * direction gives the decision to FLIGHT, or only the controller can make the change. A protected
 * item and an operator-only reason always reach the operator.
 */
export function misroutedOperatorQuestion(input: {
  direction: string | undefined;
  whyOperator: string | undefined;
  protectedItem: boolean;
  texts: readonly string[];
}): string | null {
  if (input.protectedItem) return null;
  const path = input.texts.map((text) => WORKFLOW_PATH.exec(text)?.[0]).find(Boolean);
  if (path || input.texts.some((text) => WORKFLOW_WORDS.test(text)))
    return `Not briefed: ${path ?? "a GitHub workflow"} is a protected file. Seats and FLIGHT cannot change it, and the controller can, so the change is the controller's. Send it to ${COMMS_CONTROLLER} in Comms instead of Needs you.`;
  if (OPERATOR_ONLY_REASONS.has(input.whyOperator ?? "")) return null;
  const order = flightDecidesOrder(input.direction);
  if (order)
    return `Not briefed: this repo's direction gives this decision to you. It says: "${order}" Decide it yourself, record the decision on the ticket, and carry on. Only money, a security exception, an irreversible step or a floor approval goes to the operator.`;
  return null;
}

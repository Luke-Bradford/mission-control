/**
 * The floor under every server test: a test run never reaches the operator's live cmux or
 * browser, whichever terminal it runs in. Vitest sets VITEST; under it the real `cmux` command and
 * the real `open` are refused, so a test that forgets a stand-in fails loudly instead of making
 * workspaces, panes or browser tabs. A test that stubs `open` itself sets OPEN_STUBBED_ENV.
 */
export const OPEN_STUBBED_ENV = "MC_TEST_OPEN_STUBBED";

const inTest = (): boolean => process.env.VITEST !== undefined;

/** Whether this call would reach the live cmux app (the bare `cmux` command, or activating it). */
export function refusedCmuxCall(file: string, args: readonly string[]): boolean {
  return inTest() && (file === "cmux" || args.includes("/usr/bin/open"));
}

/** Whether the hub may run the real `open` for the operator's sign-in tab. */
export function mayOpenBrowser(): boolean {
  return !inTest() || process.env[OPEN_STUBBED_ENV] === "1";
}

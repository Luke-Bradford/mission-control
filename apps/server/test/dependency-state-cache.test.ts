import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CcConfig } from "../src/config.ts";
import {
  clearDependencyStateCache,
  closedReader,
  DEPENDENCY_STATE_TTL_MS,
} from "../src/queue/dependencies.ts";

const repo = { github: "o/mc" } as CcConfig["repos"][number];
const BODY = "Depends on #5";
const none = () => undefined;

describe("closedReader's dependency-state cache", () => {
  beforeEach(clearDependencyStateCache);

  it("reuses a state read inside the TTL, and reads again once it has expired", async () => {
    const fetchTicket = vi.fn(async () => ({ state: "closed" }));
    const first = await closedReader(none, repo, fetchTicket, BODY, 1000);
    expect(first(5)).toBe(true);
    const inside = await closedReader(
      none,
      repo,
      fetchTicket,
      BODY,
      1000 + DEPENDENCY_STATE_TTL_MS - 1,
    );
    expect(inside(5)).toBe(true);
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    const expired = await closedReader(
      none,
      repo,
      fetchTicket,
      BODY,
      1000 + DEPENDENCY_STATE_TTL_MS,
    );
    expect(expired(5)).toBe(true);
    expect(fetchTicket).toHaveBeenCalledTimes(2);
  });

  it("does not cache an unreadable issue, and prefers the board's answer", async () => {
    const fetchTicket = vi.fn(async () => null);
    const unknown = await closedReader(none, repo, fetchTicket, BODY, 1000);
    expect(unknown(5)).toBeUndefined();
    await closedReader(none, repo, fetchTicket, BODY, 1001);
    expect(fetchTicket).toHaveBeenCalledTimes(2);
    const board = await closedReader(() => false, repo, fetchTicket, BODY, 1002);
    expect(board(5)).toBe(false);
    expect(fetchTicket).toHaveBeenCalledTimes(2);
  });
});

import { describe, expect, it } from "vitest";
import { mcpLoadFailure } from "../src/runtime/session.ts";

describe("mcpLoadFailure", () => {
  it("names mc when the init line lists it as failed", () => {
    expect(
      mcpLoadFailure({
        type: "system",
        subtype: "init",
        mcp_servers: [
          { name: "mc", status: "failed" },
          { name: "other", status: "connected" },
        ],
      }),
    ).toEqual(["mc"]);
  });

  it("reads a failedMcpServers list with an error code", () => {
    expect(
      mcpLoadFailure({
        type: "system",
        subtype: "init",
        failedMcpServers: [{ name: "mc", errorCode: "TOOLS_LIST_FAILED" }],
      }),
    ).toEqual(["mc"]);
  });

  it("ignores a connected mc and failures of other servers", () => {
    expect(
      mcpLoadFailure({
        type: "system",
        subtype: "init",
        mcp_servers: [
          { name: "mc", status: "connected" },
          { name: "other", status: "failed" },
        ],
      }),
    ).toBeNull();
    expect(mcpLoadFailure({ type: "assistant" })).toBeNull();
  });
});

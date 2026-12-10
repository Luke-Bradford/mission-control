import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const roles = join(dirname(fileURLToPath(import.meta.url)), "../../../roles");
const role = readFileSync(join(roles, "FLIGHT.md"), "utf8");
const readme = readFileSync(join(roles, "README.md"), "utf8");

describe("roles/README.md", () => {
  it("lists FLIGHT as a writer, apart from its built-in mode", () => {
    const row = readme.split("\n").find((line) => line.startsWith("| **FLIGHT** |"));
    expect(row?.split("|")[4]?.trim()).toBe("writer");
    expect(readme).toContain("**Mode** is how the seat works in practice");
    expect(readme).toContain(
      "FLIGHT is a writer because it commits and pushes, but its built-in `mode` is `read-only`",
    );
  });
});

/** A sentence that waits on a controller's say-so: an approval, an independent check, a wait. */
const WAITS_ON_CONTROLLER =
  /\b(approval|approve|independent)\b|\b(waits?|waiting|needs?)\b[^.]*\bcontroller\b|\bcontroller\b[^.]*\b(waits?|waiting)\b/i;

describe("roles/FLIGHT.md", () => {
  it("no line of the role waits on a controller", () => {
    const sentences = role
      .split("\n")
      .flatMap((line) => line.split(/(?<=\.)\s+/))
      .filter((sentence) => /controller/i.test(sentence));
    expect(sentences.some((s) => /^You are the controller\b/.test(s))).toBe(true);
    expect(role).not.toContain("There is no controller");
    expect(sentences.filter((s) => WAITS_ON_CONTROLLER.test(s))).toEqual([]);
  });

  it("starts from the purpose and says how to unblock and pass things on", () => {
    expect(role).toContain("## What this is for");
    expect(role).toContain("## What the operator sees");
    expect(role).toContain("## How to unblock");
    expect(role).toContain("## How to pass things on");
    expect(role).toContain("clear a PR yourself with `mc merge_pr`");
    expect(role).toContain("Never leave a block silent");
    // the operator's own protections are never routed around
    expect(role).toContain("you never route around them");
  });

  it("treats a repeated park lift as a hub fault and ends stale seat instructions", () => {
    expect(role).toContain("**Parks you lift by hand:**");
    expect(role).toContain(
      "a second time, on any ticket, and you changed nothing about its cause beyond the lift",
    );
    expect(role).toContain("That is a hub fault");
    expect(role).toContain("**Seat instructions:**");
    expect(role).toContain("applies to every run of that seat until revoked");
    expect(role).toContain("Use it only for how a seat always works");
    expect(role).toContain("for one run, use `mc message_seat`");
    expect(role).toContain("live instructions with their ids");
    expect(role).toContain(
      "When the reason for one of yours is gone, revoke it with `mc revoke_instruction`",
    );
  });
});

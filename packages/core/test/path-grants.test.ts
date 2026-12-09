import { describe, expect, it } from "vitest";
import {
  approvedGrantPaths,
  type CrewCliInput,
  crewCliArgs,
  grantDecisionText,
  grantedPath,
  isWorkflowPath,
  pathGrantProblem,
  pathsNeedingGrant,
  protectedFileRules,
  seatGrantedPath,
  ticketPathGrants,
} from "../src/index.ts";

describe("ticketPathGrants", () => {
  it("reads a Paths: line, with a list marker, backticks and commas", () => {
    expect(ticketPathGrants("## What\n\nPaths: package.json\n")).toEqual(["package.json"]);
    expect(ticketPathGrants("- Paths: `package.json`, `.gitignore`")).toEqual([
      "package.json",
      ".gitignore",
    ]);
  });

  it("ignores the word Paths: inside a sentence, and lists each path once", () => {
    expect(ticketPathGrants("A ticket can list `Paths:` outside the areas.")).toEqual([]);
    expect(ticketPathGrants("Paths: a.json\nPaths: a.json b.json")).toEqual(["a.json", "b.json"]);
  });

  it("drops entries in the seat's area before checking grants", () => {
    expect(
      pathsNeedingGrant(
        ["apps/server/**", "packages/core/**"],
        ticketPathGrants("Paths: apps/server/**, apps/server/src/telemetry.ts, packages/core/**"),
      ),
    ).toEqual([]);
    expect(pathsNeedingGrant(["apps/server/**"], ticketPathGrants("Paths: apps/web/**"))).toEqual([
      "apps/web/**",
    ]);
    expect(
      pathsNeedingGrant(
        ["apps/server/**"],
        ticketPathGrants("Paths: apps/server/**, package.json"),
      ),
    ).toEqual(["package.json"]);
    // wildcard-segment and folder areas cover the globs under them
    expect(pathsNeedingGrant(["apps/*"], ["apps/server/**"])).toEqual([]);
    expect(pathsNeedingGrant(["apps/server"], ["apps/server/src/**"])).toEqual([]);
    expect(pathsNeedingGrant(["apps/*/server/**"], ["apps/*/server/src/**"])).toEqual([]);
    expect(pathsNeedingGrant(["apps/server"], ["apps/*/src/**"])).toEqual(["apps/*/src/**"]);
    // a glob that can expand outside a wildcarded area is kept
    expect(pathsNeedingGrant(["apps/*/server/**"], ["apps/**/server/**"])).toEqual([
      "apps/**/server/**",
    ]);
    expect(
      pathsNeedingGrant(["apps/server/**"], ["apps/server*/x/**", "apps/server/../web/**"]),
    ).toEqual(["apps/server*/x/**", "apps/server/../web/**"]);
    expect(pathsNeedingGrant(["apps/**"], ["apps/web/package.json"])).toEqual([
      "apps/web/package.json",
    ]);
  });

  it("keeps a plain entry with a . or .. segment, as it keeps such a glob", () => {
    const climbs = ["apps/server/../../README.md", "apps/server/./x.ts"];
    expect(pathsNeedingGrant(["apps/server/**"], climbs)).toEqual(climbs);
    for (const p of climbs) expect(pathGrantProblem(p)).not.toBeNull();
  });
});

describe("pathGrantProblem", () => {
  it("accepts a file at the top, protected or not", () => {
    expect(pathGrantProblem("package.json")).toBeNull();
    expect(pathGrantProblem(".gitignore")).toBeNull();
    expect(pathGrantProblem("CLAUDE.md")).toBeNull();
  });

  it.each([
    "../x",
    "/etc/passwd",
    "a/../b",
    "src/*",
    "a b",
    "dir/",
    ".git",
    "x/.git/config",
    ".github/workflows/ci.yml",
    ".claude/settings.json",
    ".codex/config.toml",
    ".husky/pre-commit",
    ".npmrc",
    ".gitattributes",
    "apps/web/package.json",
  ])("refuses %s", (p) => {
    expect(pathGrantProblem(p)).not.toBeNull();
  });

  it("grants a nested protected file to a Codex seat, which checks grants before protection", () => {
    expect(pathGrantProblem("studio/vitest.config.ts", [], true)).toBeNull();
    expect(pathGrantProblem("studio/package.json", [], true)).toBeNull();
    expect(pathGrantProblem("studio/vitest.config.ts")).not.toBeNull();
  });

  it("still refuses what the crew's rules run from, for a Codex seat", () => {
    for (const p of [".github/workflows/ci.yml", ".claude/settings.json", "x/.git/config", "../x"])
      expect(pathGrantProblem(p, [], true)).not.toBeNull();
  });
});

describe("grantedPath and the decision text", () => {
  it("matches the exact file, folding case as APFS does", () => {
    expect(grantedPath(["package.json"], "package.json")).toBe(true);
    expect(grantedPath(["package.json"], "Package.json")).toBe(true);
    expect(grantedPath(["package.json"], "apps/web/package.json")).toBe(false);
    expect(grantedPath([], "package.json")).toBe(false);
  });

  it("reads back the paths a decision approved for its own ticket only", () => {
    const text = grantDecisionText("mc#1", ["package.json", ".gitignore"]);
    expect(approvedGrantPaths("mc#1", text)).toEqual(["package.json", ".gitignore"]);
    expect(approvedGrantPaths("mc#2", text)).toEqual([]);
  });
});

describe("a run's Edit and Write rules with a grant", () => {
  const cwd = "/w/x";
  const denies = (granted: string[]) => protectedFileRules(cwd, [], granted);

  it("denies the top package.json without a grant, and lets it through with one", () => {
    expect(denies([])).toContain("Edit(//w/x/**/package.json)");
    expect(denies(["package.json"])).not.toContain("Edit(//w/x/**/package.json)");
    expect(denies(["package.json"])).not.toContain("Write(//w/x/**/package.json)");
  });

  it("still denies a package.json in a folder, and every other protected file", () => {
    const rules = denies(["package.json"]);
    expect(rules).toContain("Edit(//w/x/*/**/package.json)");
    expect(rules).toContain("Edit(//w/x/pnpm-lock.yaml)");
    expect(rules).toContain("Edit(//w/x/**/tsconfig*.json)");
  });

  it("refuses a granted file in a protected folder", () => {
    expect(() => denies(["apps/web/package.json"])).toThrow(/cannot be granted/);
  });

  it("allows the granted file on the CLI line only for the run that holds it", () => {
    const base: CrewCliInput = {
      model: "sonnet",
      mode: "writer",
      rolePromptFile: "/mc/roles/GUIDO.md",
      sessionId: "11111111-2222-4333-8444-555555555555",
      resume: false,
      area: ["apps/server/**"],
      sandbox: {
        cwd: "/mc/wt/guido-1",
        gitCommonDir: "/mc/clone/.git",
        worktreeGitDir: "/mc/clone/.git/worktrees/guido-1",
        home: "/home/you",
        dataDir: "/home/you/.local/share/mission-control",
        denyRead: [],
        pnpmStoreDir: "/mc/crew/.mc-pnpm-store/shared",
      },
      mcpConfigFile: "/home/you/.local/share/mission-control/crew/guido-1:1.mcp.json",
      hook: { command: "'/n' || exit 2", timeoutS: 1 },
    };
    const withGrant = crewCliArgs({ ...base, granted: ["package.json"] });
    const without = crewCliArgs(base);
    expect(withGrant).toContain("Edit(//mc/wt/guido-1/package.json)");
    expect(withGrant).toContain("Write(//mc/wt/guido-1/package.json)");
    expect(without).not.toContain("Edit(//mc/wt/guido-1/package.json)");
    expect(without).toContain("Edit(//mc/wt/guido-1/**/package.json)");
    expect(withGrant).not.toContain("Edit(//mc/wt/guido-1/**/package.json)");
    // a superuser repo's seat: .github is allowed and no longer denied
    const open = crewCliArgs({ ...base, workflowsOpen: true });
    expect(open).toContain("Edit(//mc/wt/guido-1/.github/**)");
    expect(open.filter((a) => a === "Edit(//mc/wt/guido-1/.github/**)")).toHaveLength(1);
    expect(without).toContain("Edit(//mc/wt/guido-1/.github/**)"); // the deny, standard repo
    expect(without.indexOf("--disallowedTools")).toBeLessThan(
      without.indexOf("Edit(//mc/wt/guido-1/.github/**)"),
    );
  });
});

describe("seatGrantedPath", () => {
  it("lets a superuser repo's seat write under .github only", () => {
    expect(seatGrantedPath([], ".github/workflows/x.yml", true)).toBe(true);
    expect(seatGrantedPath([], ".github/workflows/x.yml", false)).toBe(false);
    expect(seatGrantedPath([], ".github", true)).toBe(false);
    expect(seatGrantedPath([], ".husky/pre-commit", true)).toBe(false);
    expect(seatGrantedPath(["a.json"], "a.json", false)).toBe(true);
    expect(seatGrantedPath([], "apps/.github/x.yml", true)).toBe(false);
  });

  it("does not open .github over a repo's own protected-file rule", () => {
    expect(seatGrantedPath([], ".github/workflows/x.yml", true, [".github/**"])).toBe(false);
    expect(
      seatGrantedPath([".github/workflows/x.yml"], ".github/workflows/x.yml", true, [".github/**"]),
    ).toBe(true);
  });
});

describe("workflow paths on a superuser repo", () => {
  it("refuses a path with a dot segment", () => {
    for (const p of [
      ".github/../package.json",
      ".github/workflows/../../package.json",
      ".github/./x.yml",
    ]) {
      expect(isWorkflowPath(p)).toBe(false);
      expect(seatGrantedPath([], p, true)).toBe(false);
    }
    expect(isWorkflowPath(".github/workflows/x.yml")).toBe(true);
  });

  it("needs no grant for a ticket Paths line under .github when the repo is open", () => {
    const paths = [".github/workflows/x.yml", "package.json"];
    expect(pathsNeedingGrant(["apps/server"], paths)).toEqual(paths);
    expect(pathsNeedingGrant(["apps/server"], paths, [], true)).toEqual(["package.json"]);
    // a repo's own protected-file rule over .github still needs a grant
    expect(pathsNeedingGrant(["apps/server"], paths, [".github/**"], true)).toEqual(paths);
    expect(pathsNeedingGrant(["apps/server"], ["x/../.github/a.yml"], [], true)).toHaveLength(1);
  });

  it("does not call a workflow file ungrantable on an open repo", () => {
    expect(pathGrantProblem(".github/workflows/x.yml")).not.toBeNull();
    expect(pathGrantProblem(".github/workflows/x.yml", [], false, true)).toBeNull();
    expect(pathGrantProblem(".husky/pre-commit", [], false, true)).not.toBeNull();
  });
});

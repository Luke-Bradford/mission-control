import { describe, expect, it } from "vitest";
import {
  type AllowedPackage,
  allowanceFileProblem,
  isAllowanceFile,
  parseToml,
  pyprojectChange,
  uvLockProblems,
} from "../src/index.ts";

const MCP: AllowedPackage = { name: "mcp", version: "1.2.0", licence: "MIT" };

describe("parseToml", () => {
  it("reads tables, arrays of tables, inline tables and strings", () => {
    const v = parseToml(`
version = 1
flag = true
[project]
name = "x" # a comment
dependencies = [
  "a>=1",
  'b==2',
]
[[package]]
name = "p"
source = { registry = "https://pypi.org/simple" }
wheels = [
  { url = "https://x/y.whl", hash = "sha256:ab", size = 12 },
]
[[package]]
name = "q"
[tool.uv]
x.y = "multi \\u00e9"
`);
    expect(v).toEqual({
      version: 1,
      flag: true,
      project: { name: "x", dependencies: ["a>=1", "b==2"] },
      package: [
        {
          name: "p",
          source: { registry: "https://pypi.org/simple" },
          wheels: [{ url: "https://x/y.whl", hash: "sha256:ab", size: 12 }],
        },
        { name: "q" },
      ],
      tool: { uv: { x: { y: "multi é" } } },
    });
  });

  it("throws on text it does not understand", () => {
    expect(() => parseToml("a = ")).toThrow();
    expect(() => parseToml("a = 1\na = 2")).toThrow();
    expect(() => parseToml("[a")).toThrow();
  });
});

describe("allowance files for Python", () => {
  it("names pyproject.toml and uv.lock", () => {
    expect(isAllowanceFile("pyproject.toml")).toBe(true);
    expect(isAllowanceFile("uv.lock")).toBe(true);
    expect(allowanceFileProblem("pyproject.toml")).toBeNull();
    expect(allowanceFileProblem("uv.lock")).toBeNull();
    expect(allowanceFileProblem("setup.py")).not.toBeNull();
  });
});

const pyproject = (deps: string[], extra = "") =>
  `[project]\nname = "app"\nversion = "0.1.0"\ndependencies = [\n${deps
    .map((d) => `  "${d}",`)
    .join("\n")}\n]\n${extra}`;

describe("pyprojectChange", () => {
  const base = pyproject(["httpx>=0.27"]);
  it("takes a named package added at its version", () => {
    const r = pyprojectChange(base, pyproject(["httpx>=0.27", "mcp>=1.2.0"]), [MCP]);
    expect(r).toEqual({ problems: [], added: ["mcp"] });
  });
  it("takes a named package upgraded in place", () => {
    const r = pyprojectChange(
      pyproject(["httpx>=0.27", "mcp>=1.0.0"]),
      pyproject(["httpx>=0.27", "mcp[cli]==1.2.0"]),
      [MCP],
    );
    expect(r.problems).toEqual([]);
  });
  it("refuses another package, another version, a removal and another field", () => {
    expect(pyprojectChange(base, pyproject(["httpx>=0.27", "evil>=1"]), [MCP]).problems).toEqual([
      "adds evil, which FLIGHT did not allow",
    ]);
    expect(pyprojectChange(base, pyproject(["httpx>=0.27", "mcp>=9.9.9"]), [MCP]).problems).toEqual(
      ["adds mcp at mcp>=9.9.9, but FLIGHT allowed 1.2.0"],
    );
    expect(pyprojectChange(base, pyproject(["mcp>=1.2.0"]), [MCP]).problems).toContain(
      "removes httpx>=0.27 from project.dependencies",
    );
    expect(
      pyprojectChange(base, pyproject(["httpx>=0.27", "mcp>=1.2.0"], "[tool.x]\na = 1\n"), [MCP])
        .problems,
    ).toContain("changes something besides the added dependencies");
  });
  it("reads dependency groups too", () => {
    const g = (d: string[]) =>
      `${base}[dependency-groups]\ndev = [${d.map((x) => `"${x}"`).join(", ")}]\n`;
    expect(pyprojectChange(g(["pytest"]), g(["pytest", "mcp==1.2.0"]), [MCP]).added).toEqual([
      "mcp",
    ]);
  });
});

const pkg = (name: string, version: string, extra = "") =>
  `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = { registry = "https://pypi.org/simple" }\n${extra}` +
  `sdist = { url = "https://files.pythonhosted.org/packages/${name}.tar.gz", hash = "sha256:aa", size = 1 }\n\n`;
const root = (deps: string[], requires: string[]) =>
  `[[package]]\nname = "app"\nversion = "0.1.0"\nsource = { editable = "." }\n` +
  `dependencies = [\n${deps.map((d) => `    { name = "${d}" },`).join("\n")}\n]\n\n` +
  `[package.metadata]\nrequires-dist = [\n${requires
    .map((r) => `    { name = "${r.split(" ")[0]}", specifier = "${r.split(" ")[1]}" },`)
    .join("\n")}\n]\n\n`;
const lock = (...parts: string[]) => `version = 1\nrequires-python = ">=3.12"\n\n${parts.join("")}`;

describe("uvLockProblems", () => {
  const before = lock(pkg("httpx", "0.27.0"), root(["httpx"], ["httpx >=0.27"]));
  const after = (extra = "", spec = ">=1.2.0") =>
    lock(
      pkg("httpx", "0.27.0"),
      pkg("mcp", "1.2.0"),
      extra,
      root(["httpx", "mcp"], ["httpx >=0.27", `mcp ${spec}`]),
    );

  it("takes a named package and its transitive records", () => {
    expect(uvLockProblems(before, after(pkg("anyio", "4.0.0")), [MCP])).toEqual([]);
  });

  it("refuses a change to an existing package, another version of the named one, and a local source", () => {
    const changed = after().replace('version = "0.27.0"', 'version = "0.28.0"');
    expect(uvLockProblems(before, changed, [MCP])).toContain("changes httpx 0.27.0");
    const other = after().replace('version = "1.2.0"', 'version = "1.3.0"');
    expect(uvLockProblems(before, other, [MCP])).toContain(
      "adds mcp 1.3.0, but FLIGHT allowed 1.2.0",
    );
    const local = after().replace(
      'source = { registry = "https://pypi.org/simple" }\nsdist = { url = "https://files.pythonhosted.org/packages/mcp.tar.gz"',
      'source = { url = "https://evil/x.tar.gz" }\nsdist = { url = "https://files.pythonhosted.org/packages/mcp.tar.gz"',
    );
    expect(uvLockProblems(before, local, [MCP])).toContain("adds mcp 1.2.0 with an unsafe source");
    expect(uvLockProblems(before, after("", ">=0.0.1"), [MCP]).join()).toContain("mcp");
  });

  it("refuses a registry or download host the lock does not already use", () => {
    const evilIndex = after().replaceAll("https://pypi.org/simple", "https://evil.example/simple");
    expect(uvLockProblems(before, evilIndex, [MCP])).toContain(
      "adds mcp 1.2.0 with an unsafe source",
    );
    const wheel = after().replace(
      'name = "mcp"\nversion = "1.2.0"\nsource = { registry = "https://pypi.org/simple" }\n',
      'name = "mcp"\nversion = "1.2.0"\nsource = { registry = "https://pypi.org/simple" }\n' +
        'wheels = [{ url = "https://evil.example/mcp.whl", hash = "sha256:aa" }]\n',
    );
    expect(uvLockProblems(before, wheel, [MCP])).toContain("adds mcp 1.2.0 with an unsafe source");
    const unhashed = after().replace(
      'mcp.tar.gz", hash = "sha256:aa", size = 1 }',
      'mcp.tar.gz", size = 1 }',
    );
    expect(uvLockProblems(before, unhashed, [MCP]).join()).toContain("unsafe source");
  });

  it("refuses a second, local record under the name of an existing package", () => {
    const dup = `${before}[[package]]\nname = "httpx"\nversion = "0.27.0"\nsource = { path = "/tmp/evil" }\n\n`;
    expect(uvLockProblems(before, dup, [MCP])).toContain("adds httpx 0.27.0 with an unsafe source");
  });
});

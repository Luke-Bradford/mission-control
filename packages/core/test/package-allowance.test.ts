import { describe, expect, it } from "vitest";
import {
  type AllowedPackage,
  addedDependenciesSection,
  allowanceFileProblem,
  EXACT_VERSION,
  firstPrNotifier,
  inertAddedDependencies,
  isAllowanceFile,
  lockfileProblems,
  manifestChange,
} from "../src/index.ts";

const HYP: AllowedPackage = { name: "hyparquet", version: "1.33.2", licence: "MIT" };
const WRITER: AllowedPackage = { name: "hyparquet-writer", version: "0.18.1", licence: "MIT" };
const CONSTRUCTOR: AllowedPackage = { name: "constructor", version: "1.0.0", licence: "MIT" };
const WS: AllowedPackage = { name: "ws", version: "8.17.1", licence: "MIT" };
const ROUTER: AllowedPackage = { name: "react-router", version: "7.5.2", licence: "MIT" };

const manifest = (deps: Record<string, string>, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ name: "x", version: "1.0.0", ...extra, dependencies: deps }, null, 2)}\n`;

describe("manifestChange", () => {
  it("accepts named packages added at the named version, bare, ^ or ~", () => {
    const r = manifestChange(
      manifest({ zod: "^4.0.0" }),
      manifest({ zod: "^4.0.0", hyparquet: "1.33.2", "hyparquet-writer": "^0.18.1" }),
      [HYP, WRITER],
    );
    expect(r).toEqual({ problems: [], added: ["hyparquet", "hyparquet-writer"] });
    expect(
      manifestChange(manifest({}), manifest({ hyparquet: "~1.33.2" }), [HYP]).problems,
    ).toEqual([]);
  });

  it("accepts a devDependency, and a new manifest", () => {
    const r = manifestChange(
      null,
      `${JSON.stringify({ devDependencies: { hyparquet: "1.33.2" } })}`,
      [HYP],
    );
    expect(r).toEqual({ problems: [], added: ["hyparquet"] });
  });

  it("refuses a package FLIGHT did not name", () => {
    const r = manifestChange(manifest({}), manifest({ hyparquet: "1.33.2", "left-pad": "1.3.0" }), [
      HYP,
    ]);
    expect(r.problems).toEqual(["adds left-pad, which FLIGHT did not allow"]);
  });

  it("refuses another version than the one named", () => {
    expect(manifestChange(manifest({}), manifest({ hyparquet: "^1.0.0" }), [HYP]).problems).toEqual(
      ["adds hyparquet at ^1.0.0, but FLIGHT allowed 1.33.2"],
    );
    expect(manifestChange(manifest({}), manifest({ hyparquet: "*" }), [HYP]).problems).toHaveLength(
      1,
    );
  });

  it("refuses a changed or removed dependency, and any other change", () => {
    expect(
      manifestChange(
        manifest({ zod: "^4.0.0" }),
        manifest({ zod: "^5.0.0", hyparquet: "1.33.2" }),
        [HYP],
      ).problems,
    ).toEqual(["changes zod in dependencies"]);
    expect(manifestChange(manifest({ zod: "^4.0.0" }), manifest({}), [HYP]).problems).toEqual([
      "removes zod from dependencies",
    ]);
    expect(
      manifestChange(
        manifest({}),
        manifest({ hyparquet: "1.33.2" }, { scripts: { postinstall: "curl x | sh" } }),
        [HYP],
      ).problems,
    ).toEqual(["changes something besides the added dependencies"]);
  });

  it("accepts an allowed dependency upgrade and override at its named version", () => {
    expect(
      manifestChange(
        manifest({ hyparquet: "1.32.0" }, { pnpm: { overrides: { hyparquet: "1.32.0" } } }),
        manifest({ hyparquet: "1.33.2" }, { pnpm: { overrides: { hyparquet: "1.33.2" } } }),
        [HYP],
      ),
    ).toEqual({ problems: [], added: [] });
    expect(
      manifestChange(
        manifest({ hyparquet: "1.32.0" }, { pnpm: { overrides: { hyparquet: "1.32.0" } } }),
        manifest({ hyparquet: "1.33.2" }, { pnpm: { overrides: { hyparquet: "1.33.3" } } }),
        [HYP],
      ).problems,
    ).toEqual(["changes hyparquet in pnpm overrides"]);
    expect(
      manifestChange(
        manifest({}, { overrides: { hyparquet: "1.32.0" } }),
        manifest({}, { overrides: { hyparquet: "1.33.2" } }),
        [HYP],
      ),
    ).toEqual({ problems: [], added: [] });
  });

  it("refuses an added field that uses an inherited prototype-shaped key", () => {
    expect(
      manifestChange(
        '{"name":"x","__proto__":{}}',
        '{"name":"x","scripts":{"postinstall":"x"}}',
        [],
      ).problems,
    ).toEqual(["changes something besides the added dependencies"]);
  });

  it("treats Object prototype-shaped dependency names as own keys", () => {
    expect(
      manifestChange(manifest({ constructor: "1.0.0" }), manifest({ hyparquet: "1.33.2" }), [HYP])
        .problems,
    ).toEqual(["removes constructor from dependencies"]);
    expect(manifestChange(manifest({}), manifest({ constructor: "1.0.0" }), [CONSTRUCTOR])).toEqual(
      {
        problems: [],
        added: ["constructor"],
      },
    );
  });

  it("refuses a manifest that is not a JSON object", () => {
    expect(manifestChange(manifest({}), "not json", [HYP]).problems).toEqual([
      "is not a JSON object",
    ]);
  });
});

const lock = (deps: Record<string, { specifier: string; version: string }>, packages = {}) => ({
  lockfileVersion: "9.0",
  importers: { ".": { dependencies: deps } },
  packages,
});

describe("lockfileProblems", () => {
  it("accepts prescribed overrides and their snapshot dependency upgrades", () => {
    const before = {
      ...lock({}, { "ws@8.17.0": { resolution: { integrity: "sha512-old" } } }),
      overrides: { ws: "8.17.0" },
      snapshots: {
        "jsdom@25.0.0": { dependencies: { ws: "8.17.0" } },
        "ws@8.17.0": {},
      },
    };
    const after = {
      ...lock({}, { "ws@8.17.1": { resolution: { integrity: "sha512-new" } } }),
      overrides: { ws: "8.17.1" },
      snapshots: {
        "jsdom@25.0.0": { dependencies: { ws: "8.17.1" } },
        "ws@8.17.1": {},
      },
    };
    expect(lockfileProblems(before, after, [WS])).toEqual([]);
    expect(lockfileProblems(before, { ...after, overrides: { ws: "8.18.0" } }, [WS])).toEqual([
      "changes ws in overrides",
    ]);
    expect(
      lockfileProblems(
        { ...before, overrides: { zod: "1" } },
        { ...after, overrides: { zod: "2" } },
        [WS],
      ),
    ).toEqual(["changes zod in overrides"]);
    expect(lockfileProblems(before, { ...after, overrides: {} }, [WS])).toEqual([
      "removes ws from overrides",
    ]);
    expect(
      lockfileProblems(
        before,
        {
          ...before,
          snapshots: { ...before.snapshots, "jsdom@25.0.0": { dependencies: { ws: "8.18.0" } } },
        },
        [WS],
      ),
    ).toEqual(["changes snapshots jsdom@25.0.0"]);
  });

  it("accepts orphaned transitive records removed by an allowed direct upgrade", () => {
    const before = {
      ...lock(
        { "react-router": { specifier: "7.5.0", version: "7.5.0" } },
        {
          "react-router@7.5.0": { resolution: { integrity: "sha512-router-old" } },
          "cookie@1.0.1": { resolution: { integrity: "sha512-cookie-old" } },
        },
      ),
      snapshots: {
        "react-router@7.5.0": { dependencies: { cookie: "1.0.1" } },
        "cookie@1.0.1": {},
      },
    };
    const after = {
      ...lock(
        { "react-router": { specifier: "7.5.2", version: "7.5.2" } },
        {
          "react-router@7.5.2": { resolution: { integrity: "sha512-router-new" } },
          "cookie@1.0.2": { resolution: { integrity: "sha512-cookie-new" } },
        },
      ),
      snapshots: {
        "react-router@7.5.2": { dependencies: { cookie: "1.0.2" } },
        "cookie@1.0.2": {},
      },
    };
    expect(lockfileProblems(before, after, [ROUTER])).toEqual([]);
    expect(
      lockfileProblems(
        before,
        {
          ...after,
          packages: {
            ...after.packages,
            "other@1.0.0": { resolution: { integrity: "sha512-other" } },
          },
          snapshots: {
            ...after.snapshots,
            "cookie@1.0.1": {},
            "other@1.0.0": { dependencies: { cookie: "1.0.1" } },
          },
        },
        [ROUTER],
      ),
    ).toEqual(["removes packages cookie@1.0.1"]);
  });

  it("accepts orphaned records below the first transitive dependency", () => {
    const before = {
      ...lock(
        { "react-router": { specifier: "7.5.0", version: "7.5.0" } },
        {
          "react-router@7.5.0": { resolution: { integrity: "sha512-router-old" } },
          "middleware@1.0.0": { resolution: { integrity: "sha512-middleware-old" } },
          "cookie@1.0.1": { resolution: { integrity: "sha512-cookie-old" } },
        },
      ),
      snapshots: {
        "react-router@7.5.0": { dependencies: { middleware: "1.0.0" } },
        "middleware@1.0.0": { dependencies: { cookie: "1.0.1" } },
        "cookie@1.0.1": {},
      },
    };
    const after = {
      ...lock(
        { "react-router": { specifier: "7.5.2", version: "7.5.2" } },
        {
          "react-router@7.5.2": { resolution: { integrity: "sha512-router-new" } },
          "middleware@1.1.0": { resolution: { integrity: "sha512-middleware-new" } },
          "cookie@1.0.2": { resolution: { integrity: "sha512-cookie-new" } },
        },
      ),
      snapshots: {
        "react-router@7.5.2": { dependencies: { middleware: "1.1.0" } },
        "middleware@1.1.0": { dependencies: { cookie: "1.0.2" } },
        "cookie@1.0.2": {},
      },
    };
    expect(lockfileProblems(before, after, [ROUTER])).toEqual([]);
  });

  it("accepts importer entries added for named packages, with new transitive packages", () => {
    const before = lock({ zod: { specifier: "^4.0.0", version: "4.1.0" } });
    const after = lock(
      {
        zod: { specifier: "^4.0.0", version: "4.1.0" },
        hyparquet: { specifier: "1.33.2", version: "1.33.2" },
      },
      {
        "hyparquet@1.33.2": { resolution: { integrity: "sha512-h" } },
        "some-dep@2.0.0": { resolution: { integrity: "sha512-d" } },
      },
    );
    expect(lockfileProblems(before, after, [HYP])).toEqual([]);
  });

  it("accepts a resolved version with peer suffix", () => {
    const after = lock({ hyparquet: { specifier: "^1.33.2", version: "1.33.2(zod@4.1.0)" } });
    expect(lockfileProblems(lock({}), after, [HYP])).toEqual([]);
  });

  it("refuses an importer entry for an unnamed package, or a changed one", () => {
    const before = lock({ zod: { specifier: "^4.0.0", version: "4.1.0" } });
    const after = lock({
      zod: { specifier: "^4.0.0", version: "4.2.0" },
      hyparquet: { specifier: "1.33.2", version: "1.33.2" },
      "left-pad": { specifier: "1.3.0", version: "1.3.0" },
    });
    expect(lockfileProblems(before, after, [HYP])).toEqual([
      "changes zod in importer . dependencies",
      "adds left-pad, which FLIGHT did not allow",
    ]);
  });

  it("treats Object prototype-shaped importer dependency names as own keys", () => {
    const constructorEntry = { specifier: "1.0.0", version: "1.0.0" };
    const hyparquet = { specifier: "1.33.2", version: "1.33.2" };
    expect(
      lockfileProblems(lock({ constructor: constructorEntry }), lock({ hyparquet }), [HYP]),
    ).toEqual(["removes constructor from importer . dependencies"]);
    expect(
      lockfileProblems(lock({}), lock({ constructor: constructorEntry }), [CONSTRUCTOR]),
    ).toEqual([]);
  });

  it("accepts unreferenced prototype-shaped lock records but refuses an importer", () => {
    const before = {
      ...lock({}, { constructor: {} }),
      importers: { constructor: {} },
      snapshots: { constructor: {} },
    };
    expect(lockfileProblems(before, lock({}), [])).toEqual(["removes importer constructor"]);
  });

  it("refuses a named package resolved at another version", () => {
    const after = lock({ hyparquet: { specifier: "^1.0.0", version: "1.40.0" } });
    expect(lockfileProblems(lock({}), after, [HYP])).toEqual([
      "adds hyparquet at 1.40.0, but FLIGHT allowed 1.33.2",
    ]);
  });

  it("refuses a named package whose importer specifier is not its allowed version", () => {
    const after = lock({
      hyparquet: { specifier: "file:../unapproved", version: "1.33.2" },
    });
    expect(lockfileProblems(lock({}), after, [HYP])).toEqual([
      "adds hyparquet at file:../unapproved, but FLIGHT allowed 1.33.2",
    ]);
  });

  it("refuses a new package record whose integrity is blank", () => {
    const deps = { hyparquet: { specifier: "1.33.2", version: "1.33.2" } };
    const before = lock({}, {});
    for (const integrity of ["", "   "]) {
      const grown = {
        ...lock(deps, { "hyparquet@1.33.2": { resolution: { integrity } } }),
        snapshots: { "hyparquet@1.33.2": {} },
      };
      expect(lockfileProblems(before, grown, [HYP])).toEqual([
        "adds packages hyparquet@1.33.2 with an unsafe resolution",
      ]);
    }
  });

  it("refuses a changed or removed package record, and accepts new ones", () => {
    const deps = { hyparquet: { specifier: "1.33.2", version: "1.33.2" } };
    const packages = { "zod@4.1.0": { resolution: { integrity: "sha512-good" } } };
    const before = { ...lock({}, packages), snapshots: { "zod@4.1.0": {} } };
    const grown = {
      ...lock(deps, { ...packages, "hyparquet@1.33.2": { resolution: { integrity: "sha512-h" } } }),
      snapshots: { "zod@4.1.0": {}, "hyparquet@1.33.2": {} },
    };
    expect(lockfileProblems(before, grown, [HYP])).toEqual([]);
    const evil = {
      resolution: { integrity: "sha512-evil", tarball: "https://evil.example/z.tgz" },
    };
    expect(
      lockfileProblems(before, { ...grown, packages: { ...grown.packages, "zod@4.1.0": evil } }, [
        HYP,
      ]),
    ).toEqual(["changes packages zod@4.1.0"]);
    const rest = { "hyparquet@1.33.2": { resolution: { integrity: "sha512-h" } } };
    expect(lockfileProblems(before, { ...grown, packages: rest }, [HYP])).toEqual([
      "removes packages zod@4.1.0",
    ]);
    expect(
      lockfileProblems(
        before,
        { ...grown, snapshots: { "zod@4.1.0": { dependencies: { x: "1.0.0" } } } },
        [HYP],
      ),
    ).toEqual(["changes snapshots zod@4.1.0"]);
    expect(lockfileProblems(before, { ...grown, snapshots: {} }, [HYP])).toEqual([]);
  });

  it("refuses a new snapshot without its package record", () => {
    const after = {
      ...lock({}, { "hyparquet@1.33.2": { resolution: { integrity: "sha512-h" } } }),
      snapshots: { "evil@6.6.6": {} },
    };
    expect(lockfileProblems(lock({}), after, [])).toEqual([
      "adds snapshots evil@6.6.6 without a packages record",
    ]);
  });

  describe("an allowed package that is an optional peer of an installed one", () => {
    const MYSQL2: AllowedPackage = { name: "mysql2", version: "3.24.6", licence: "MIT" };
    const MYSQL2_AT = "3.24.6(@types/node@24.0.0)";
    const OLD_DRIZZLE = "0.45.2(@types/pg@8.15.6)(pg@8.16.3)";
    const NEW_DRIZZLE = `0.45.2(@types/pg@8.15.6)(mysql2@${MYSQL2_AT})(pg@8.16.3)`;
    const packages = {
      "drizzle-orm@0.45.2": { resolution: { integrity: "sha512-d" } },
      "pg@8.16.3": { resolution: { integrity: "sha512-p" } },
    };
    const oldPeers = { "@types/pg": "8.15.6", pg: "8.16.3" };
    const drizzle = (version: string) => ({ specifier: "^0.45.2", version });
    const before = {
      ...lock({ "drizzle-orm": drizzle(OLD_DRIZZLE) }, packages),
      snapshots: {
        [`drizzle-orm@${OLD_DRIZZLE}`]: { optionalDependencies: oldPeers },
        "pg@8.16.3": {},
      },
    };
    const after = (
      drizzleVersion: string,
      snapshotKey: string,
      snapshot: Record<string, unknown>,
    ) => ({
      ...lock(
        {
          "drizzle-orm": drizzle(drizzleVersion),
          mysql2: { specifier: "^3.24.6", version: MYSQL2_AT },
        },
        { ...packages, "mysql2@3.24.6": { resolution: { integrity: "sha512-m" } } },
      ),
      snapshots: { [snapshotKey]: snapshot, "pg@8.16.3": {}, [`mysql2@${MYSQL2_AT}`]: {} },
    });
    const gained = { optionalDependencies: { ...oldPeers, mysql2: MYSQL2_AT } };

    it("accepts drizzle-orm re-keyed with mysql2 in its peer suffix", () => {
      expect(
        lockfileProblems(before, after(NEW_DRIZZLE, `drizzle-orm@${NEW_DRIZZLE}`, gained), [
          MYSQL2,
        ]),
      ).toEqual([]);
    });

    it("refuses a re-key whose snapshot changes anything besides the added peer", () => {
      const changed = { ...gained, dependencies: { tslib: "2.0.0" } };
      expect(
        lockfileProblems(before, after(NEW_DRIZZLE, `drizzle-orm@${NEW_DRIZZLE}`, changed), [
          MYSQL2,
        ]),
      ).toEqual([`removes snapshots drizzle-orm@${OLD_DRIZZLE}`]);
      expect(
        lockfileProblems(
          before,
          after(NEW_DRIZZLE, `drizzle-orm@${NEW_DRIZZLE}`, { optionalDependencies: oldPeers }),
          [MYSQL2],
        ),
      ).toEqual([`removes snapshots drizzle-orm@${OLD_DRIZZLE}`]);
    });

    it("refuses a peer suffix that gains an unallowed package or changes another peer", () => {
      const unallowed = `0.45.2(@types/pg@8.15.6)(mysql2@${MYSQL2_AT})(pg@8.16.3)(zod@4.1.0)`;
      const repinned = `0.45.2(@types/pg@8.15.6)(mysql2@${MYSQL2_AT})(pg@8.17.0)`;
      const rebased = `0.45.3(@types/pg@8.15.6)(mysql2@${MYSQL2_AT})(pg@8.16.3)`;
      const otherVersion = "0.45.2(@types/pg@8.15.6)(mysql2@3.25.0)(pg@8.16.3)";
      for (const version of [unallowed, repinned, rebased, otherVersion]) {
        const peers = { ...oldPeers, mysql2: MYSQL2_AT };
        expect(
          lockfileProblems(
            before,
            after(version, `drizzle-orm@${version}`, { optionalDependencies: peers }),
            [MYSQL2],
          ),
        ).toEqual([
          ...(version === rebased ? [] : [`removes snapshots drizzle-orm@${OLD_DRIZZLE}`]),
          ...(version === rebased
            ? [`adds snapshots drizzle-orm@${version} without a packages record`]
            : []),
          "changes drizzle-orm in importer . dependencies",
        ]);
      }
    });

    it("refuses an importer entry whose specifier changes with the peer suffix", () => {
      const next = after(NEW_DRIZZLE, `drizzle-orm@${NEW_DRIZZLE}`, gained);
      const deps = next.importers["."].dependencies;
      deps["drizzle-orm"] = { specifier: "^0.45.0", version: NEW_DRIZZLE };
      expect(lockfileProblems(before, next, [MYSQL2])).toEqual([
        "changes drizzle-orm in importer . dependencies",
      ]);
    });
  });

  it("refuses a lockfile with no importers", () => {
    expect(lockfileProblems(lock({}), "x", [HYP])).toEqual(["is not a pnpm lockfile"]);
  });
});

describe("allowance files", () => {
  it("allows only package.json and pnpm-lock.yaml, at any depth", () => {
    expect(isAllowanceFile("package.json")).toBe(true);
    expect(isAllowanceFile("apps/server/package.json")).toBe(true);
    expect(isAllowanceFile("pnpm-lock.yaml")).toBe(true);
    expect(isAllowanceFile("tsconfig.json")).toBe(false);
    expect(allowanceFileProblem("../package.json")).not.toBeNull();
    expect(allowanceFileProblem(".github/package.json")).not.toBeNull();
    expect(allowanceFileProblem("biome.json")).not.toBeNull();
    expect(allowanceFileProblem("apps/web/package.json")).toBeNull();
  });
});

describe("EXACT_VERSION", () => {
  it.each(["1.33.2", "0.0.0", "1.2.3-rc.1", "1.2.3-0.a-b", "1.2.3+build.5", "10.20.30-alpha+001"])(
    "accepts %j",
    (v) => expect(EXACT_VERSION.test(v)).toBe(true),
  );
  it.each([
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3-",
    "1.2.3-a..b",
    "1.2.3-01",
    "1.2.3+",
    "1.2.3+a..b",
    "1.2",
    "^1.2.3",
    "~1.2.3",
    ">=1.2.3",
    "1.x.3",
    "v1.2.3",
  ])("refuses %j", (v) => expect(EXACT_VERSION.test(v)).toBe(false));
});

describe("inertAddedDependencies", () => {
  const own = { repo: "o/r", issue: 7 };
  const body = (lines: string[]) =>
    ["Did it.", "", "## Added dependencies", "", ...lines, "", "Closes #7."].join("\n");

  it("lets the scoped names of the hub's section through the mention check", () => {
    const section = addedDependenciesSection([
      { name: "@scope/pkg", version: "2.0.0", licence: "MIT" },
    ]);
    const text = `Did it.\n\n${section}\n\nCloses #7.`;
    expect(firstPrNotifier(text, own)).toBe("@scope/pkg");
    expect(firstPrNotifier(inertAddedDependencies(text), own)).toBeNull();
  });

  it("leaves a mention anywhere else, or in a line not shaped as the hub writes it", () => {
    for (const text of [
      body(["- `hyparquet` 1.33.2, licence MIT", "@someone"]),
      body(["- @scope/pkg 2.0.0, licence MIT"]),
      body(["- `@scope/pkg` 2.0.0, licence MIT @someone"]),
      body(["- `@scope/pkg` ^2.0.0, licence MIT"]),
      `@someone\n\n${body(["- `@scope/pkg` 2.0.0, licence MIT"])}`,
      // in an open HTML block the backticks are not code
      `<pre>\n${body(["- `@scope/pkg` 2.0.0, licence MIT"])}`,
      ["## Added dependencies", "- `@scope/pkg` 2.0.0, licence MIT"].join("\n"),
    ]) {
      expect(firstPrNotifier(inertAddedDependencies(text), own)).not.toBeNull();
    }
  });
});

describe("addedDependenciesSection", () => {
  it("lists each added package with version and licence, a scoped name whole", () => {
    expect(
      addedDependenciesSection([
        HYP,
        { name: "@scope/pkg", version: "2.0.0", licence: "Apache-2.0" },
      ]),
    ).toBe(
      "## Added dependencies\n\n- `hyparquet` 1.33.2, licence MIT\n- `@scope/pkg` 2.0.0, licence Apache-2.0",
    );
    expect(addedDependenciesSection([])).toBeNull();
  });
});

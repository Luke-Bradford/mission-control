/**
 * A ticket that needs a new package: FLIGHT allows named packages, at exact versions, in named
 * manifest and lockfile paths, for one run (`allow_dependency`). The commit tool then accepts those
 * files when their change adds or upgrades just the named packages; the PR lists what was added.
 */
import { unclosedMarkdown } from "./guard.ts";
import { NESTED_PROTECTED_PROBLEM, pathGrantProblem } from "./path-grants.ts";

export interface AllowedPackage {
  name: string;
  version: string;
  licence: string;
}

/** An npm package name, scoped or not. */
export const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
/** One exact SemVer 2.0.0 version (semver.org's own pattern): no range, no leading zero. */
export const EXACT_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** A licence as the package states it, such as MIT or (MIT OR Apache-2.0). */
export const LICENCE = /^[A-Za-z0-9.+()\- ]{1,100}$/;

const MANIFEST = "package.json";
const LOCKFILE = "pnpm-lock.yaml";
const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
/** The lockfile's records of resolved packages: a new package may add records, never change one. */
const LOCK_RECORDS = ["packages", "snapshots"] as const;
/** The lockfile parts a new package may add to, each checked entry by entry. */
const LOCK_GROWS = new Set<string>(["importers", ...LOCK_RECORDS]);

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** Whether `path` is a file an allowance can name: a package.json or pnpm-lock.yaml. */
export function isAllowanceFile(path: string): boolean {
  return baseName(path) === MANIFEST || baseName(path) === LOCKFILE;
}

export const isManifest = (path: string): boolean => baseName(path) === MANIFEST;

/** Why `path` cannot be in an allowance, or null. Unlike a start grant, a nested manifest can. */
export function allowanceFileProblem(path: string): string | null {
  const why = pathGrantProblem(path);
  if (why !== null && why !== NESTED_PROTECTED_PROBLEM) return why;
  if (!isAllowanceFile(path)) return `only a ${MANIFEST} or ${LOCKFILE} can be allowed`;
  return null;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => same(x, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    return (
      ka.length === Object.keys(b).length &&
      ka.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]))
    );
  }
  return false;
}

const withoutKeys = (o: Record<string, unknown>, keys: ReadonlySet<string>) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.has(k)));

const notAllowedText = (name: string): string => `adds ${name}, which FLIGHT did not allow`;
const otherVersionText = (name: string, got: string, allowed: string): string =>
  `adds ${name} at ${got}, but FLIGHT allowed ${allowed}`;

/**
 * Compares one group of direct dependencies. `ok` says whether an added entry's value fits the
 * named version. Each new named package goes into `added`; an existing named package can move to
 * its allowed version without becoming an added dependency.
 */
function compareDeps(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  where: string,
  allowed: readonly AllowedPackage[],
  ok: (value: unknown, version: string) => string | null,
  problems: string[],
  added: string[],
  kept: (was: unknown, now: unknown) => boolean = () => false,
): void {
  for (const [name, value] of Object.entries(after)) {
    if (Object.hasOwn(before, name)) {
      if (!same(before[name], value)) {
        const pkg = allowed.find((p) => p.name === name);
        if ((pkg === undefined || ok(value, pkg.version) !== null) && !kept(before[name], value)) {
          problems.push(`changes ${name} in ${where}`);
        }
      }
      continue;
    }
    const pkg = allowed.find((p) => p.name === name);
    if (pkg === undefined) {
      problems.push(notAllowedText(name));
      continue;
    }
    const got = ok(value, pkg.version);
    if (got !== null) problems.push(otherVersionText(name, got, pkg.version));
    else if (!added.includes(name)) added.push(name);
  }
  for (const name of Object.keys(before)) {
    if (!Object.hasOwn(after, name)) problems.push(`removes ${name} from ${where}`);
  }
}

const overridesOf = (manifest: Record<string, unknown>, field: "overrides" | "pnpm") => {
  const value = field === "overrides" ? manifest.overrides : manifest.pnpm;
  if (!isObject(value)) return {};
  return field === "overrides" ? value : isObject(value.overrides) ? value.overrides : {};
};

const withoutDependencyChanges = (manifest: Record<string, unknown>): Record<string, unknown> => {
  const result = withoutKeys(manifest, new Set<string>([...DEP_FIELDS, "overrides"]));
  if (!isObject(result.pnpm)) return result;
  result.pnpm = withoutKeys(result.pnpm, new Set(["overrides"]));
  return result;
};

const parseObject = (text: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(text);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
};

/**
 * What a package.json change does: the named packages it adds, and every way it goes beyond them.
 * `before` is null for a new manifest. A spec is the version itself, or it with `^` or `~`.
 */
export function manifestChange(
  before: string | null,
  after: string,
  allowed: readonly AllowedPackage[],
): { problems: string[]; added: string[] } {
  const a = parseObject(after);
  const b = before === null ? {} : parseObject(before);
  if (a === null || b === null) return { problems: ["is not a JSON object"], added: [] };
  const problems: string[] = [];
  const added: string[] = [];
  if (!same(withoutDependencyChanges(b), withoutDependencyChanges(a))) {
    problems.push("changes something besides the added dependencies");
  }
  const spec = (value: unknown, version: string): string | null =>
    value === version || value === `^${version}` || value === `~${version}` ? null : String(value);
  for (const field of DEP_FIELDS) {
    const bf = b[field] ?? {};
    const af = a[field] ?? {};
    if (!isObject(bf) || !isObject(af)) {
      problems.push(`has a ${field} that is not an object`);
      continue;
    }
    compareDeps(bf, af, field, allowed, spec, problems, added);
  }
  const override = (value: unknown, version: string): string | null =>
    value === version ? null : String(value);
  compareDeps(
    overridesOf(b, "overrides"),
    overridesOf(a, "overrides"),
    "overrides",
    allowed,
    override,
    problems,
    added,
  );
  compareDeps(
    overridesOf(b, "pnpm"),
    overridesOf(a, "pnpm"),
    "pnpm overrides",
    allowed,
    override,
    problems,
    added,
  );
  return { problems, added };
}

/**
 * A pnpm version or snapshot key split into its base and its top-level peer groups:
 * `0.45.2(a@1)(b@2(c@3))` gives `0.45.2` and `a@1`, `b@2(c@3)`. Null when the brackets do not
 * balance or anything sits between groups.
 */
function splitPeers(id: string): { base: string; peers: string[] } | null {
  const at = id.indexOf("(");
  if (at === -1) return { base: id, peers: [] };
  const peers: string[] = [];
  let depth = 0;
  let start = at;
  for (let i = at; i < id.length; i++) {
    const c = id[i];
    if (c === "(") {
      if (depth === 0) {
        if (i !== start) return null;
        start = i + 1;
      }
      depth++;
    } else if (c === ")") {
      depth--;
      if (depth < 0) return null;
      if (depth === 0) {
        peers.push(id.slice(start, i));
        start = i + 1;
      }
    }
  }
  return depth === 0 && start === id.length ? { base: id.slice(0, at), peers } : null;
}

/** A peer group `name@version`, a scoped name included. */
function peerParts(peer: string): { name: string; version: string } | null {
  const open = peer.indexOf("(");
  const at = peer.lastIndexOf("@", open === -1 ? peer.length : open);
  return at > 0 ? { name: peer.slice(0, at), version: peer.slice(at + 1) } : null;
}

/**
 * The peers `now` gains over `was` when installing a named package re-keys an existing entry:
 * the same base, every old peer kept as it was, and each new peer a named package at its named
 * version. Null for any other change.
 */
function peersGained(
  was: string,
  now: string,
  allowed: readonly AllowedPackage[],
): { name: string; version: string }[] | null {
  const a = splitPeers(was);
  const b = splitPeers(now);
  if (a === null || b === null || a.base !== b.base) return null;
  const rest = [...b.peers];
  for (const peer of a.peers) {
    const i = rest.indexOf(peer);
    if (i === -1) return null;
    rest.splice(i, 1);
  }
  if (rest.length === 0) return null;
  const gained: { name: string; version: string }[] = [];
  for (const peer of rest) {
    const p = peerParts(peer);
    const pkg = p === null ? undefined : allowed.find((x) => x.name === p.name);
    if (p === null || pkg === undefined) return null;
    if (p.version !== pkg.version && !p.version.startsWith(`${pkg.version}(`)) return null;
    gained.push(p);
  }
  return gained;
}

/** The snapshot fields a resolved peer is listed in. */
const PEER_FIELDS = ["dependencies", "optionalDependencies"] as const;

/**
 * Whether snapshot `now` is snapshot `was` with each gained peer added, at the version its key
 * names, to its dependencies or optionalDependencies, and nothing else changed.
 */
function snapshotGains(
  was: unknown,
  now: unknown,
  gained: readonly { name: string; version: string }[],
): boolean {
  if (!isObject(was) || !isObject(now)) return false;
  const rest: Record<string, unknown> = { ...now };
  for (const field of PEER_FIELDS) {
    if (isObject(now[field])) rest[field] = { ...now[field] };
  }
  for (const { name, version } of gained) {
    const field = PEER_FIELDS.find((f) => {
      const deps = rest[f];
      const old = was[f];
      return (
        isObject(deps) && deps[name] === version && !(isObject(old) && Object.hasOwn(old, name))
      );
    });
    if (field === undefined) return false;
    const deps = rest[field] as Record<string, unknown>;
    delete deps[name];
    if (Object.keys(deps).length === 0 && !Object.hasOwn(was, field)) delete rest[field];
  }
  return same(was, rest);
}

/** Whether snapshot `id`, gone from `now`, is there under a new key that only gains named peers. */
function rekeyed(
  id: string,
  record: unknown,
  was: Record<string, unknown>,
  now: Record<string, unknown>,
  allowed: readonly AllowedPackage[],
): boolean {
  return Object.entries(now).some(([newId, newRecord]) => {
    if (Object.hasOwn(was, newId)) return false;
    const gained = peersGained(id, newId, allowed);
    return gained !== null && snapshotGains(record, newRecord, gained);
  });
}

/** The package name at the start of a pnpm package or snapshot record key. */
function recordPackageName(id: string): string {
  const peerAt = id.indexOf("(");
  const bare = peerAt === -1 ? id : id.slice(0, peerAt);
  return bare.slice(0, bare.lastIndexOf("@"));
}

const isAllowedRecord = (id: string, allowed: readonly AllowedPackage[]): boolean =>
  allowed.some((p) => p.name === recordPackageName(id));

const recordVersion = (id: string): string => {
  const peerAt = id.indexOf("(");
  const bare = peerAt === -1 ? id : id.slice(0, peerAt);
  return bare.slice(bare.lastIndexOf("@") + 1);
};

const atVersion = (value: unknown, version: string): boolean =>
  typeof value === "string" && (value === version || value.startsWith(`${version}(`));

/** Whether a snapshot changes only existing dependencies to allowed versions. */
function snapshotDependencyUpgrade(
  was: unknown,
  now: unknown,
  allowed: readonly AllowedPackage[],
): boolean {
  if (!isObject(was) || !isObject(now)) return false;
  const rest: Record<string, unknown> = { ...now };
  for (const field of PEER_FIELDS) {
    if (!isObject(now[field])) continue;
    const before = was[field];
    if (!isObject(before)) continue;
    const after = now[field];
    const deps = { ...after };
    for (const [name, value] of Object.entries(after)) {
      if (same(before[name], value)) continue;
      const pkg = allowed.find((p) => p.name === name);
      if (pkg !== undefined && Object.hasOwn(before, name) && atVersion(value, pkg.version)) {
        deps[name] = before[name];
      }
    }
    rest[field] = deps;
  }
  return same(was, rest);
}

/** Whether an importer or snapshot in `lock` still resolves the package record `id`. */
function recordReferenced(id: string, lock: Record<string, unknown>): boolean {
  const name = recordPackageName(id);
  const version = recordVersion(id);
  const refers = (deps: unknown): boolean => {
    if (!isObject(deps) || !Object.hasOwn(deps, name)) return false;
    const value = deps[name];
    return atVersion(isObject(value) ? value.version : value, version);
  };
  if (isObject(lock.importers)) {
    for (const importer of Object.values(lock.importers)) {
      if (!isObject(importer)) continue;
      if (DEP_FIELDS.some((field) => refers(importer[field]))) return true;
    }
  }
  if (isObject(lock.snapshots)) {
    for (const [snapshotId, snapshot] of Object.entries(lock.snapshots)) {
      const peerAt = snapshotId.indexOf("(");
      if ((peerAt === -1 ? snapshotId : snapshotId.slice(0, peerAt)) === id) return true;
      if (!isObject(snapshot)) continue;
      if (PEER_FIELDS.some((field) => refers(snapshot[field]))) return true;
    }
  }
  return false;
}

/** Whether an allowed package's replaced snapshot was the old record's only parent. */
function orphanedByAllowedUpgrade(
  id: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  allowed: readonly AllowedPackage[],
): boolean {
  if (!isObject(before.snapshots) || !isObject(after.snapshots)) return false;
  const name = recordPackageName(id);
  const version = recordVersion(id);
  for (const [snapshotId, snapshot] of Object.entries(before.snapshots)) {
    if (!isObject(snapshot) || !isAllowedRecord(snapshotId, allowed)) continue;
    const refers = PEER_FIELDS.some((field) => {
      const deps = snapshot[field];
      return isObject(deps) && Object.hasOwn(deps, name) && atVersion(deps[name], version);
    });
    if (refers && !Object.hasOwn(after.snapshots, snapshotId)) return true;
  }
  return false;
}

/**
 * What goes beyond the named packages in a parsed pnpm lockfile: each importer may only gain
 * direct entries for them, resolved at the named version (a peer suffix allowed). `packages` and
 * `snapshots` may only gain records (their dependencies, shown in the PR's lockfile diff): a
 * record already there keeps its resolution, integrity and the rest exactly, except that a
 * snapshot may move an existing dependency to an allowed version. A named package that is an
 * optional peer of an installed one may also re-key an existing importer entry or snapshot.
 */
export function lockfileProblems(
  before: unknown,
  after: unknown,
  allowed: readonly AllowedPackage[],
): string[] {
  const b = before === null ? { importers: {} } : before;
  if (!isObject(b) || !isObject(after) || !isObject(after.importers) || !isObject(b.importers)) {
    return ["is not a pnpm lockfile"];
  }
  const problems: string[] = [];
  for (const key of new Set([...Object.keys(b), ...Object.keys(after)])) {
    if (key === "overrides") continue;
    if (!LOCK_GROWS.has(key) && !same(b[key], after[key])) problems.push(`changes ${key}`);
  }
  for (const key of LOCK_RECORDS) {
    const was = b[key] ?? {};
    const now = after[key] ?? {};
    if (!isObject(was) || !isObject(now)) {
      problems.push(`has ${key} that is not an object`);
      continue;
    }
    for (const [id, record] of Object.entries(was)) {
      if (!Object.hasOwn(now, id)) {
        if (
          !isAllowedRecord(id, allowed) &&
          (recordReferenced(id, after) || !orphanedByAllowedUpgrade(id, b, after, allowed)) &&
          (key !== "snapshots" || !rekeyed(id, record, was, now, allowed))
        ) {
          problems.push(`removes ${key} ${id}`);
        }
      } else if (
        !same(record, now[id]) &&
        !(key === "snapshots" && snapshotDependencyUpgrade(record, now[id], allowed))
      ) {
        problems.push(`changes ${key} ${id}`);
      }
    }
    if (key === "packages") {
      for (const [id, record] of Object.entries(now)) {
        if (Object.hasOwn(was, id)) continue;
        const resolution = isObject(record) ? record.resolution : null;
        if (
          !isObject(resolution) ||
          Object.keys(resolution).length !== 1 ||
          !Object.hasOwn(resolution, "integrity") ||
          typeof resolution.integrity !== "string"
        ) {
          problems.push(`adds packages ${id} with an unsafe resolution`);
        }
      }
    }
  }
  const packages = after.packages;
  const snapshots = after.snapshots;
  const oldSnapshots = b.snapshots ?? {};
  if (isObject(packages) && isObject(snapshots) && isObject(oldSnapshots)) {
    for (const id of Object.keys(snapshots)) {
      if (Object.hasOwn(oldSnapshots, id)) continue;
      const peerAt = id.indexOf("(");
      const packageId = peerAt === -1 ? id : id.slice(0, peerAt);
      if (!Object.hasOwn(packages, packageId)) {
        problems.push(`adds snapshots ${id} without a packages record`);
      }
    }
  }
  const resolved = (value: unknown, version: string): string | null => {
    const v = isObject(value) ? value.version : value;
    if (typeof v !== "string") return String(v);
    if (v !== version && !v.startsWith(`${version}(`)) return v;
    if (isObject(value)) {
      const specifier = value.specifier;
      if (specifier !== version && specifier !== `^${version}` && specifier !== `~${version}`) {
        return String(specifier);
      }
    }
    return null;
  };
  const kept = (was: unknown, now: unknown): boolean => {
    if (!isObject(was) || !isObject(now)) return false;
    const version = new Set(["version"]);
    return (
      typeof was.version === "string" &&
      typeof now.version === "string" &&
      same(withoutKeys(was, version), withoutKeys(now, version)) &&
      peersGained(was.version, now.version, allowed) !== null
    );
  };
  const fields = new Set<string>(DEP_FIELDS);
  const added: string[] = [];
  for (const [id, imp] of Object.entries(after.importers)) {
    const was = Object.hasOwn(b.importers, id) ? b.importers[id] : {};
    if (!isObject(imp) || !isObject(was)) {
      problems.push(`has an importer ${id} that is not an object`);
      continue;
    }
    if (!same(withoutKeys(was, fields), withoutKeys(imp, fields))) {
      problems.push(`changes importer ${id}`);
    }
    for (const field of DEP_FIELDS) {
      const bf = was[field] ?? {};
      const af = imp[field] ?? {};
      if (!isObject(bf) || !isObject(af)) {
        problems.push(`has an importer ${id} ${field} that is not an object`);
        continue;
      }
      compareDeps(bf, af, `importer ${id} ${field}`, allowed, resolved, problems, added, kept);
    }
  }
  for (const id of Object.keys(b.importers)) {
    if (!Object.hasOwn(after.importers, id)) problems.push(`removes importer ${id}`);
  }
  const override = (value: unknown, version: string): string | null =>
    value === version ? null : String(value);
  const beforeOverrides = isObject(b.overrides) ? b.overrides : {};
  const afterOverrides = isObject(after.overrides) ? after.overrides : {};
  compareDeps(beforeOverrides, afterOverrides, "overrides", allowed, override, problems, added);
  return problems;
}

export const ADDED_DEPENDENCIES_HEADING = "## Added dependencies";

const addedLine = (p: AllowedPackage): string =>
  `- \`${p.name}\` ${p.version}, licence ${p.licence}`;
/** One line as `addedLine` writes it: the name alone in a code span. */
const ADDED_LINE = /^- `([^`]+)` (\S+), licence (.+)$/;

/**
 * The PR body's section listing each added package, or null when none was added. A scoped name
 * is written whole, `@` included, in a code span: GitHub does not mention inside code, and
 * `inertAddedDependencies` lets these lines through the mention check.
 */
export function addedDependenciesSection(added: readonly AllowedPackage[]): string | null {
  if (added.length === 0) return null;
  return [ADDED_DEPENDENCIES_HEADING, "", ...added.map(addedLine)].join("\n");
}

/**
 * `body` for the mention check: in the Added dependencies section, each line as
 * `addedDependenciesSection` writes it has its scoped name's `@` dropped. Only the lines just
 * after the heading and its blank line are read, and only when the text before the heading is not
 * in an open code or HTML block, so each name sits in a code span on GitHub. Anything else, an
 * `@` after the name included, is left for the check to find.
 */
export function inertAddedDependencies(body: string): string {
  const lines = body.split("\n");
  const start = lines.indexOf(ADDED_DEPENDENCIES_HEADING);
  if (start < 0 || lines[start + 1] !== "") return body;
  if (unclosedMarkdown(lines.slice(0, start).join("\n"))) return body;
  for (let i = start + 2; i < lines.length; i++) {
    const m = ADDED_LINE.exec(lines[i] ?? "");
    const [, name = "", version = "", licence = ""] = m ?? [];
    const fits =
      m !== null && NPM_NAME.test(name) && EXACT_VERSION.test(version) && LICENCE.test(licence);
    if (!fits) break;
    lines[i] = addedLine({ name: name.replace(/^@/, ""), version, licence });
  }
  return lines.join("\n");
}

const packageList = (packages: readonly AllowedPackage[]): string =>
  packages.map((p) => `${p.name} ${p.version} (${p.licence})`).join(", ");

/** FLIGHT's logged decision for an allowance. */
export const dependencyDecisionText = (
  call: string,
  packages: readonly AllowedPackage[],
  files: readonly string[],
): string => `Allowed ${call} to add ${packageList(packages)} in ${files.join(", ")}`;
export const dependencyAllowedText = (
  call: string,
  packages: readonly AllowedPackage[],
  files: readonly string[],
): string =>
  `${dependencyDecisionText(call, packages, files)}, for this run only. ${call} commits them with mc commit. Recorded in Decided without you.`;
export const dependencyFileRefusedText = (path: string, why: string): string =>
  `Not allowed: ${path}: ${why}.`;

/** The commit tool's refusal of an allowed file whose change goes beyond the allowance. */
export const dependencyChangeText = (path: string, problems: readonly string[]): string =>
  `Not committed: ${path} ${problems.join("; ")}. Only the packages FLIGHT allowed may be added or upgraded; ask FLIGHT to allow more with mc ask_flight.`;

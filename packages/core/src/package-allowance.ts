/**
 * A ticket that needs a new package: FLIGHT allows named packages, at exact versions, in named
 * manifest and lockfile paths, for one run (`allow_dependency`). The commit tool then accepts those
 * files when their change adds or upgrades just the named packages; the PR lists what was added.
 */
import { unclosedMarkdown } from "./guard.ts";
import { NESTED_PROTECTED_PROBLEM, pathGrantProblem } from "./path-grants.ts";
import { parseToml } from "./toml.ts";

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
const PYPROJECT = "pyproject.toml";
const UV_LOCK = "uv.lock";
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

/** Whether `path` is a file an allowance can name: a package.json, pnpm-lock.yaml, pyproject.toml or uv.lock. */
export function isAllowanceFile(path: string): boolean {
  return [MANIFEST, LOCKFILE, PYPROJECT, UV_LOCK].includes(baseName(path));
}

export const isManifest = (path: string): boolean => baseName(path) === MANIFEST;
export const isPyproject = (path: string): boolean => baseName(path) === PYPROJECT;
export const isUvLock = (path: string): boolean => baseName(path) === UV_LOCK;

/** Why `path` cannot be in an allowance, or null. Unlike a start grant, a nested manifest can. */
export function allowanceFileProblem(path: string): string | null {
  const why = pathGrantProblem(path);
  if (why !== null && why !== NESTED_PROTECTED_PROBLEM) return why;
  if (!isAllowanceFile(path))
    return `only a ${MANIFEST}, ${LOCKFILE}, ${PYPROJECT} or ${UV_LOCK} can be allowed`;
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
          recordReferenced(id, after) &&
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
          typeof resolution.integrity !== "string" ||
          resolution.integrity.trim() === ""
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

/** A Python package name as PEP 503 compares it: lower case, runs of `-`, `_` and `.` as one `-`. */
const pyName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");
const findAllowed = (name: string, allowed: readonly AllowedPackage[]) =>
  allowed.find((p) => pyName(p.name) === pyName(name));

/** One PEP 508 requirement as `name[extras]>=1.2.3`: only `==`, `>=` and `~=` with a version. */
const REQUIREMENT =
  /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[A-Za-z0-9._, -]*\])?\s*(?:(==|>=|~=)\s*([^\s,;]+))?$/;
const requirementOf = (v: unknown) => {
  const m = typeof v === "string" ? REQUIREMENT.exec(v.trim()) : null;
  return m === null ? null : { name: m[1] as string, op: m[2], version: m[3] };
};

/**
 * Compares two lists of dependency entries as sets: an entry in both is kept; each new one must
 * name an allowed package and fit its version (`fits` returns null when it does); an old one that
 * is gone must have a new entry for the same package. Each package new to the list goes in `added`.
 */
function compareEntries(
  before: readonly unknown[],
  after: readonly unknown[],
  where: string,
  allowed: readonly AllowedPackage[],
  nameOf: (entry: unknown) => string | null,
  fits: (entry: unknown, version: string) => string | null,
  problems: string[],
  added: string[],
): void {
  const old = [...before];
  const fresh: unknown[] = [];
  for (const entry of after) {
    const i = old.findIndex((o) => same(o, entry));
    if (i === -1) fresh.push(entry);
    else old.splice(i, 1);
  }
  const freshNames = fresh.map((e) => nameOf(e));
  for (const entry of fresh) {
    const name = nameOf(entry);
    const pkg = name === null ? undefined : findAllowed(name, allowed);
    if (name === null || pkg === undefined) {
      problems.push(notAllowedText(name ?? JSON.stringify(entry)));
      continue;
    }
    const got = fits(entry, pkg.version);
    if (got !== null) problems.push(otherVersionText(name, got, pkg.version));
    else if (!old.some((o) => nameOf(o) !== null && pyName(nameOf(o) as string) === pyName(name))) {
      if (!added.includes(pkg.name)) added.push(pkg.name);
    }
  }
  for (const entry of old) {
    const name = nameOf(entry);
    const replaced =
      name !== null && freshNames.some((n) => n !== null && pyName(n) === pyName(name));
    if (!replaced)
      problems.push(
        `removes ${typeof entry === "string" ? entry : (name ?? "an entry")} from ${where}`,
      );
  }
}

const requirementName = (v: unknown): string | null => requirementOf(v)?.name ?? null;
const requirementFits = (v: unknown, version: string): string | null => {
  const r = requirementOf(v);
  return r !== null && r.op !== undefined && r.version === version ? null : String(v);
};

/** The `pyproject.toml` places that list dependencies, each as `[where, list]`. */
function pyprojectLists(doc: Record<string, unknown>): Map<string, unknown[]> {
  const lists = new Map<string, unknown[]>();
  const take = (where: string, v: unknown) => {
    if (Array.isArray(v)) lists.set(where, v);
  };
  const tables = (where: string, v: unknown) => {
    if (!isObject(v)) return;
    for (const [group, list] of Object.entries(v)) take(`${where}.${group}`, list);
  };
  const project = isObject(doc.project) ? doc.project : {};
  take("project.dependencies", project.dependencies);
  tables("project.optional-dependencies", project["optional-dependencies"]);
  tables("dependency-groups", doc["dependency-groups"]);
  const tool = isObject(doc.tool) ? doc.tool : {};
  const uv = isObject(tool.uv) ? tool.uv : {};
  take("tool.uv.dev-dependencies", uv["dev-dependencies"]);
  return lists;
}

/** The document with every dependency list taken out, to compare what is left. */
function withoutPyprojectLists(doc: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
  const project = isObject(copy.project) ? copy.project : null;
  if (project !== null) {
    delete project.dependencies;
    delete project["optional-dependencies"];
  }
  delete copy["dependency-groups"];
  const tool = isObject(copy.tool) ? copy.tool : null;
  if (tool !== null && isObject(tool.uv)) delete tool.uv["dev-dependencies"];
  return copy;
}

const parseDoc = (text: string | null): Record<string, unknown> | null => {
  if (text === null) return {};
  try {
    return parseToml(text);
  } catch {
    return null;
  }
};

/**
 * What a pyproject.toml change does: the named packages it adds, and every way it goes beyond
 * them. A named package may be added to or upgraded in any dependency list, as `name`, `name==V`,
 * `name>=V` or `name~=V` (V the named version, extras allowed). `before` is null for a new file.
 */
export function pyprojectChange(
  before: string | null,
  after: string,
  allowed: readonly AllowedPackage[],
): { problems: string[]; added: string[] } {
  const a = parseDoc(after);
  const b = parseDoc(before);
  if (a === null || b === null) return { problems: ["is not valid TOML"], added: [] };
  const problems: string[] = [];
  const added: string[] = [];
  if (!same(withoutPyprojectLists(b), withoutPyprojectLists(a))) {
    problems.push("changes something besides the added dependencies");
  }
  const was = pyprojectLists(b);
  const now = pyprojectLists(a);
  for (const where of new Set([...was.keys(), ...now.keys()])) {
    compareEntries(
      was.get(where) ?? [],
      now.get(where) ?? [],
      where,
      allowed,
      requirementName,
      requirementFits,
      problems,
      added,
    );
  }
  return { problems, added };
}

const packagesOfLock = (doc: Record<string, unknown>): Record<string, unknown>[] =>
  (Array.isArray(doc.package) ? doc.package : []).filter(isObject);

const lockKey = (p: Record<string, unknown>): string =>
  `${String(p.name)} ${String(p.version ?? "")} ${JSON.stringify(p.source ?? null)}`;
const lockLabel = (p: Record<string, unknown>): string =>
  p.version === undefined ? String(p.name) : `${String(p.name)} ${String(p.version)}`;
/** A package of the project itself (editable, virtual or local), not one from an index. */
const isLocalPackage = (p: Record<string, unknown>): boolean => {
  const s = p.source;
  return isObject(s) && ["editable", "virtual", "directory", "path"].some((k) => k in s);
};

const entryName = (v: unknown): string | null =>
  isObject(v) && typeof v.name === "string" ? v.name : null;
const specifierFits = (v: unknown, version: string): string | null => {
  const spec = isObject(v) ? v.specifier : undefined;
  if (spec === undefined) return null;
  return typeof spec === "string" &&
    new RegExp(`^(==|>=|~=)\\s*${version.replace(/\./g, "\\.")}$`).test(spec)
    ? null
    : String(spec);
};
const anyEntry = (): null => null;

/** The project's own `[[package]]`: it may only gain or move entries for named packages. */
function rootProblems(
  was: Record<string, unknown>,
  now: Record<string, unknown>,
  allowed: readonly AllowedPackage[],
  problems: string[],
): void {
  const label = lockLabel(now);
  const lists = ["dependencies"] as const;
  const tables = ["dev-dependencies", "optional-dependencies"] as const;
  const meta = (p: Record<string, unknown>) => (isObject(p.metadata) ? p.metadata : {});
  const strip = (p: Record<string, unknown>) => {
    const copy = { ...p };
    for (const k of [...lists, ...tables]) delete copy[k];
    const m = { ...meta(p) };
    delete m["requires-dist"];
    delete m["requires-dev"];
    if (isObject(p.metadata) || Object.keys(m).length > 0) copy.metadata = m;
    return copy;
  };
  if (!same(strip(was), strip(now))) problems.push(`changes ${label}`);
  const none: string[] = [];
  const compare = (
    b: unknown,
    a: unknown,
    where: string,
    fits: typeof specifierFits | typeof anyEntry,
  ) =>
    compareEntries(
      Array.isArray(b) ? b : [],
      Array.isArray(a) ? a : [],
      where,
      allowed,
      entryName,
      fits,
      problems,
      none,
    );
  compare(was.dependencies, now.dependencies, `${label} dependencies`, anyEntry);
  const groups = (
    b: unknown,
    a: unknown,
    where: string,
    fits: typeof specifierFits | typeof anyEntry,
  ) => {
    const bo = isObject(b) ? b : {};
    const ao = isObject(a) ? a : {};
    for (const g of new Set([...Object.keys(bo), ...Object.keys(ao)]))
      compare(bo[g], ao[g], `${where} ${g}`, fits);
  };
  for (const t of tables) groups(was[t], now[t], `${label} ${t}`, anyEntry);
  compare(
    meta(was)["requires-dist"],
    meta(now)["requires-dist"],
    `${label} requires-dist`,
    specifierFits,
  );
  groups(
    meta(was)["requires-dev"],
    meta(now)["requires-dev"],
    `${label} requires-dev`,
    specifierFits,
  );
}

/**
 * What goes beyond the named packages in a uv.lock change. New `[[package]]` records may be added
 * (the named packages at their named version, and what they pull in), each from an index with no
 * local path. An existing record stays exactly as it was, except the project's own record, which
 * may gain entries for the named packages, and a named package, which may move to its version.
 * A record may go only when it is a named package or no package of that name is left.
 */
export function uvLockProblems(
  before: string | null,
  after: string,
  allowed: readonly AllowedPackage[],
): string[] {
  const a = parseDoc(after);
  const b = parseDoc(before);
  if (a === null || b === null || !Array.isArray(a.package)) return ["is not a uv lockfile"];
  const problems: string[] = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (key !== "package" && !same(a[key], b[key])) problems.push(`changes ${key}`);
  }
  const was = packagesOfLock(b);
  const now = packagesOfLock(a);
  const nowNames = new Set(now.map((p) => pyName(String(p.name))));
  const nowByKey = new Map(now.map((p) => [lockKey(p), p]));
  const wasKeys = new Set(was.map(lockKey));
  /** The project's own records that moved: a new local record is allowed only as one of these. */
  const handled = new Set<string>();
  for (const old of was) {
    const key = lockKey(old);
    const fresh = nowByKey.get(key);
    if (fresh === undefined) {
      const root = isLocalPackage(old) ? now.find((p) => p.name === old.name) : undefined;
      if (root !== undefined && isLocalPackage(root)) {
        handled.add(lockKey(root));
        rootProblems(old, root, allowed, problems);
      } else if (
        findAllowed(String(old.name), allowed) === undefined &&
        nowNames.has(pyName(String(old.name)))
      ) {
        problems.push(`changes ${lockLabel(old)}`);
      }
    } else if (!same(old, fresh)) {
      if (isLocalPackage(old)) rootProblems(old, fresh, allowed, problems);
      else problems.push(`changes ${lockLabel(old)}`);
    }
  }
  for (const p of now) {
    if (wasKeys.has(lockKey(p)) || handled.has(lockKey(p))) continue;
    const pkg = findAllowed(String(p.name), allowed);
    if (pkg !== undefined && p.version !== pkg.version) {
      problems.push(`adds ${lockLabel(p)}, but FLIGHT allowed ${pkg.version}`);
    }
    if (!safeRecord(p, was)) problems.push(`adds ${lockLabel(p)} with an unsafe source`);
  }
  return problems;
}

const PYPI_INDEX = "https://pypi.org/simple";
const PYPI_FILES = "https://files.pythonhosted.org";

const registryOf = (p: Record<string, unknown>): string | null =>
  isObject(p.source) && typeof p.source.registry === "string" ? p.source.registry : null;

/** The files a lock record downloads: its sdist and wheels, as `{ url, hash }` objects. */
const downloadsOf = (p: Record<string, unknown>): unknown[] => [
  ...(isObject(p.sdist) ? [p.sdist] : []),
  ...(Array.isArray(p.wheels) ? p.wheels : []),
];

const originOf = (url: string): string | null => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
};

/**
 * Whether a new record comes from an index and downloads from hosts the lock already trusts: its
 * registry is one an old record uses (or PyPI), and each sdist and wheel is an https URL with a
 * hash, on an origin an old record of that registry downloads from (or PyPI's file host).
 */
function safeRecord(p: Record<string, unknown>, was: readonly Record<string, unknown>[]): boolean {
  const source = p.source;
  const registry = registryOf(p);
  if (!isObject(source) || Object.keys(source).length !== 1 || registry === null) return false;
  const sameIndex = was.filter((o) => registryOf(o) === registry);
  if (sameIndex.length === 0 && registry !== PYPI_INDEX) return false;
  const origins = new Set<string>(registry === PYPI_INDEX ? [PYPI_FILES] : []);
  for (const o of sameIndex) {
    for (const d of downloadsOf(o)) {
      const origin = isObject(d) && typeof d.url === "string" ? originOf(d.url) : null;
      if (origin !== null) origins.add(origin);
    }
  }
  return downloadsOf(p).every((d) => {
    if (!isObject(d) || typeof d.url !== "string" || typeof d.hash !== "string") return false;
    const origin = originOf(d.url);
    return origin !== null && origins.has(origin);
  });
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

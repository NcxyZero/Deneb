import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parse, stringify } from "smol-toml";
import { checkModule, contentHash, normalized, readFolder, sha256, type ModuleFiles } from "../registry/files.ts";
import { isModuleId, isSafePath, parseManifestText, type Manifest } from "../registry/manifest.ts";
import { bestVersion, isRequirement, satisfies } from "../registry/semver.ts";
import {
  MAIN_INDEX, downloadModule, fetchBytes, loadIndex, parseCustomIndex, type CustomIndex, type FetchBytes, type IndexSource, type LoadedIndex,
} from "../registry/source.ts";
import type { Seen } from "../registry/trust.ts";
import { readZip } from "../registry/zip.ts";
import { refreshAgents, setUpAgents } from "./agents.ts";
import { embeddedFolder, embeddedFiles, toolVersion } from "./embedded.ts";

// Deneb in a game's project: deneb.toml says what is wanted, `deneb install` puts the Luau package with the wanted
// modules into the project, and deneb.lock (to be committed) remembers the exact versions and every installed file.

export const MANIFEST = "deneb.toml";
export const LOCK = "deneb.lock";

export type Layout = "altair" | "vega" | "custom";
export type Sources = { main: IndexSource; read: FetchBytes };
export const ONLINE: Sources = { main: MAIN_INDEX, read: fetchBytes };

type Wanted = { kind: "version"; requirement: string; index: string } | { kind: "path"; path: string };
type Project = { layout: Layout; package: string; modules: Map<string, Wanted>; indexes: Map<string, CustomIndex> };
type LockedModule = { version: string; source: string; sha256: string };
type Lock = {
  deneb: string;
  package: string;
  modules: Record<string, LockedModule>;
  indexes: Record<string, Seen>;
  files: Record<string, string>; // path inside the package -> SHA-256
};

// the game's starter files: where they go, and where the package is in the game
const LAYOUTS: Record<Exclude<Layout, "custom">, { package: string; instance: string; files: Record<string, string> }> = {
  altair: {
    package: "src/util/Deneb",
    instance: "util.Deneb",
    files: {
      "src/server/serverConfig/DenebConfig.luau": "layouts/DenebConfig.luau",
      "src/server/modules/DenebController.luau": "layouts/altair/DenebController.luau",
      "src/client/modules/DenebClient.luau": "layouts/altair/DenebClient.luau",
    },
  },
  vega: {
    package: "src/shared/modules/Deneb",
    instance: "shared.modules.Deneb",
    files: {
      "src/server/modules/DenebConfig.luau": "layouts/DenebConfig.luau",
      "src/server/controllers/DenebController.luau": "layouts/vega/DenebController.luau",
      "src/client/controllers/DenebClient.luau": "layouts/vega/DenebClient.luau",
    },
  },
};

// --- reading the project ---

export function detectLayout(root: string): Layout {
  if (existsSync(join(root, "vega.toml"))) return "vega";
  const altair = ["src/server/modules", "src/server/serverConfig", "src/client/modules", "src/util"];
  return altair.every((folder) => existsSync(join(root, folder))) ? "altair" : "custom";
}

function isPackagePath(path: unknown): path is string {
  // (at least two folders: never the whole project or its src)
  return isSafePath(path) && path.includes("/");
}

function readToml(path: string): Record<string, unknown> {
  try {
    return parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`${basename(path)} is not valid TOML: ${(error as Error).message.split("\n")[0]}`);
  }
}

function readProject(root: string): Project {
  const path = join(root, MANIFEST);
  if (!existsSync(path)) throw new Error(`there is no ${MANIFEST} here (run: deneb init)`);
  const data = readToml(path) as { project?: Record<string, unknown>; modules?: Record<string, unknown>; indexes?: Record<string, unknown> };
  const layout = data.project?.layout;
  const folder = data.project?.package;
  if (layout !== "altair" && layout !== "vega" && layout !== "custom") throw new Error(`${MANIFEST}: "layout" must be "altair", "vega" or "custom"`);
  if (!isPackagePath(folder)) throw new Error(`${MANIFEST}: "package" must be a folder such as "src/util/Deneb"`);

  const indexes = new Map<string, CustomIndex>();
  for (const [name, value] of Object.entries(data.indexes ?? {})) indexes.set(name, parseCustomIndex(name, value));
  const modules: Project["modules"] = new Map();
  for (const [id, value] of Object.entries(data.modules ?? {})) {
    if (!isModuleId(id)) throw new Error(`${MANIFEST}: "${id}" is not a module ID`);
    if (isRequirement(value)) {
      modules.set(id, { kind: "version", requirement: value, index: "main" });
      continue;
    }
    const { path: modulePath, index, version } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    if (typeof modulePath === "string") modules.set(id, { kind: "path", path: modulePath });
    else if (typeof index === "string" && isRequirement(version)) {
      if (!indexes.has(index)) throw new Error(`${MANIFEST}: "${id}" wants the index "${index}", which is not under [indexes]`);
      modules.set(id, { kind: "version", requirement: version, index });
    } else throw new Error(`${MANIFEST}: "${id}" must be a version ("1.0.0") or { path = "..." }`);
  }
  return { layout, package: folder, modules, indexes };
}

function readLock(root: string): Lock {
  const path = join(root, LOCK);
  const empty: Lock = { deneb: "", package: "", modules: {}, indexes: {}, files: {} };
  return existsSync(path) ? { ...empty, ...readToml(path) as Partial<Lock> } : empty;
}

// --- deciding which modules, and getting their files ---

type Resolved = { manifest: Manifest; luau: ModuleFiles; locked: LockedModule };

function builtIn(id: string): { manifest: Manifest; luau: ModuleFiles } | undefined {
  const manifest = embeddedFiles().get(`modules/${id}/deneb.module.json`);
  return manifest === undefined ? undefined : { manifest: parseManifestText(manifest), luau: embeddedFolder(`modules/${id}/roblox`) };
}

function luauHalf(manifest: Manifest, files: ModuleFiles): ModuleFiles {
  const luau: ModuleFiles = new Map();
  if (manifest.roblox === undefined) return luau;
  const prefix = `${manifest.roblox}/`;
  for (const [path, content] of files) if (path.startsWith(prefix)) luau.set(path.slice(prefix.length), content);
  return luau;
}

class Resolver {
  readonly seen: Record<string, Seen>;
  private readonly root: string;
  private readonly project: Project;
  private readonly lock: Lock;
  private readonly update: boolean;
  private readonly sources: Sources;
  private readonly indexes = new Map<string, Promise<LoadedIndex>>();

  constructor(root: string, project: Project, lock: Lock, update: boolean, sources: Sources) {
    this.root = root;
    this.project = project;
    this.lock = lock;
    this.update = update;
    this.sources = sources;
    this.seen = Object.fromEntries(Object.entries(lock.indexes).filter(([name]) => project.indexes.has(name)));
  }

  private loadIndex(name: string): Promise<LoadedIndex> {
    let index = this.indexes.get(name);
    if (!index) {
      const source = name === "main" ? this.sources.main : this.project.indexes.get(name)!;
      index = loadIndex(source, this.seen[name], this.sources.read).then((loaded) => {
        if (name !== "main") this.seen[name] = loaded.seen;
        return loaded;
      });
      this.indexes.set(name, index);
    }
    return index;
  }

  // everything in deneb.toml, and what those modules depend on (from the built-in modules or the main index, unless
  // deneb.toml says where a dependency comes from)
  async resolveAll(): Promise<Map<string, Resolved>> {
    const resolved = new Map<string, Resolved>();
    const requirements = new Map<string, string[]>();
    for (const [id, wanted] of this.project.modules) requirements.set(id, wanted.kind === "version" ? [wanted.requirement] : []);
    const queue = [...requirements.keys()];
    for (let rounds = 0; queue.length > 0; rounds += 1) {
      if (rounds > 500) throw new Error("the modules' dependencies cannot be resolved");
      const id = queue.shift()!;
      const needed = requirements.get(id)!;
      const known = resolved.get(id);
      if (known && needed.every((requirement) => satisfies(known.manifest.version, requirement))) continue;
      const found = await this.resolve(id, this.project.modules.get(id) ?? { kind: "version", requirement: needed[0]!, index: "main" }, needed);
      resolved.set(id, found);
      for (const [dependency, requirement] of Object.entries(found.manifest.dependencies)) {
        const list = requirements.get(dependency) ?? [];
        if (!list.includes(requirement)) requirements.set(dependency, [...list, requirement]);
        queue.push(dependency);
      }
    }
    return resolved;
  }

  private async resolve(id: string, wanted: Wanted, needed: readonly string[]): Promise<Resolved> {
    const check = (manifest: Manifest, where: string): void => {
      if (manifest.id !== id) throw new Error(`${where} is the module "${manifest.id}", not "${id}"`);
      for (const requirement of needed) {
        if (!satisfies(manifest.version, requirement)) throw new Error(`${id} ${requirement} is wanted, but ${where} has ${manifest.version}`);
      }
    };
    if (wanted.kind === "path") {
      // (a folder, or a .zip file of one)
      const path = resolve(this.root, wanted.path);
      if (!existsSync(path)) throw new Error(`${id}: ${wanted.path} does not exist`);
      const files = statSync(path).isDirectory() ? readFolder(path) : readZip(readFileSync(path));
      const manifest = checkModule(files);
      check(manifest, wanted.path);
      // (its version and hash change all the time while you work on it)
      return { manifest, luau: luauHalf(manifest, files), locked: { version: "", source: `path:${wanted.path}`, sha256: "" } };
    }
    const own = builtIn(id);
    if (own) {
      check(own.manifest, `deneb ${toolVersion()}`);
      return { ...own, locked: { version: own.manifest.version, source: "built-in", sha256: "" } };
    }

    const index = await this.loadIndex(wanted.index);
    const locked = this.lock.modules[id];
    const source = `index:${wanted.index}`;
    const keep = !this.update && locked?.source === source && needed.every((requirement) => satisfies(locked.version, requirement));
    const version = keep ? locked.version : bestVersion(index.modules.get(id)?.keys() ?? [], needed);
    if (!version) throw new Error(`the index "${wanted.index}" has no ${id} that satisfies ${needed.join(" and ")}`);
    const { manifest, files } = await downloadModule(index, id, version, this.sources.read);
    const hash = contentHash(files);
    if (locked?.source === source && locked.version === version && locked.sha256 !== hash) {
      throw new Error(`${id} ${version} is not the same as when ${LOCK} was made: refused (a published version never changes)`);
    }
    return { manifest, luau: luauHalf(manifest, files), locked: { version, source, sha256: hash } };
  }
}

// --- the commands ---

export async function install(root: string, options: { update?: boolean; force?: boolean } = {}, sources: Sources = ONLINE): Promise<string[]> {
  const project = readProject(root);
  const lock = readLock(root);
  if (lock.package !== "" && lock.package !== project.package && existsSync(join(root, lock.package))) {
    throw new Error(`"package" changed: first move the folder ${lock.package} to ${project.package}, and change "package" in ${LOCK} too`);
  }
  const resolver = new Resolver(root, project, lock, options.update === true, sources);
  const modules = await resolver.resolveAll();

  const files: ModuleFiles = new Map(embeddedFolder("package"));
  for (const [id, { manifest, luau }] of modules) {
    if (luau.size > 0 && !luau.has("init.luau")) throw new Error(`${id} ${manifest.version} has no init.luau`);
    for (const [path, content] of luau) files.set(`modules/${id}/${path}`, content);
  }

  // nothing that was changed by hand is lost: such files stop the installation (unless --force)
  const folder = join(root, project.package);
  const hashes = Object.fromEntries([...files].map(([path, content]) => [path, sha256(content)]));
  const inTheWay: string[] = [];
  const toRemove: string[] = [];
  for (const path of new Set([...files.keys(), ...Object.keys(lock.files)])) {
    if (!isSafePath(path)) throw new Error(`${LOCK}: invalid file name ${JSON.stringify(path)}`);
    const target = join(folder, path);
    if (!existsSync(target)) continue;
    const current = sha256(normalized(path, readFileSync(target)));
    if (current !== hashes[path] && current !== lock.files[path]) inTheWay.push(`${project.package}/${path}`);
    else if (!files.has(path)) toRemove.push(path);
  }
  if (inTheWay.length > 0 && options.force !== true) {
    throw new Error(`these files were changed by hand (move your changes elsewhere, or use --force to replace them):\n  ${inTheWay.join("\n  ")}`);
  }
  for (const [path, content] of files) {
    const target = join(folder, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  for (const path of toRemove) {
    rmSync(join(folder, path));
    for (let parent = dirname(join(folder, path)); parent !== folder && readdirSync(parent).length === 0; parent = dirname(parent)) rmdirSync(parent);
  }

  const sorted = [...modules].sort(([left], [right]) => (left < right ? -1 : 1));
  const next: Lock = {
    deneb: toolVersion(),
    package: project.package,
    modules: Object.fromEntries(sorted.map(([id, { locked }]) => [id, locked])),
    indexes: resolver.seen,
    files: Object.fromEntries(Object.entries(hashes).sort(([left], [right]) => (left < right ? -1 : 1))),
  };
  writeFileSync(join(root, LOCK), `# Made by "deneb install". Commit this file; do not edit it\n${stringify(next)}`);

  return [
    `Installed the Deneb package ${toolVersion()} into ${project.package}`,
    ...sorted.map(([id, { manifest, luau, locked }]) =>
      `  ${id} ${manifest.version} (${locked.source})${luau.size === 0 ? ", no Luau half" : ""}`),
    ...refreshAgents(root, project.package),
  ];
}

// for a project that has Deneb already
export function addAgents(root: string): string[] {
  const project = readProject(root);
  if (!existsSync(join(root, project.package, "AGENTS.md"))) throw new Error("the guidelines are not installed yet (run: deneb install)");
  return setUpAgents(root, project.package);
}

export async function init(
  root: string, options: { layout?: string; package?: string; ai?: boolean } = {}, sources: Sources = ONLINE,
): Promise<string[]> {
  if (existsSync(join(root, MANIFEST))) throw new Error(`there is already a ${MANIFEST} here (run: deneb install)`);
  const layout = (options.layout ?? detectLayout(root)) as Layout;
  if (layout !== "altair" && layout !== "vega" && layout !== "custom") throw new Error('--layout must be "altair", "vega" or "custom"');
  const known = layout === "custom" ? undefined : LAYOUTS[layout];
  const folder = options.package ?? known?.package ?? (existsSync(join(root, "src", "shared")) ? "src/shared/Deneb" : "src/Deneb");
  if (!isPackagePath(folder)) throw new Error('--package must be a folder such as "src/util/Deneb"');
  if (known && folder !== known.package) throw new Error(`the layout "${layout}" needs the package in ${known.package} (or use --layout custom)`);
  if (existsSync(join(root, folder))) throw new Error(`${folder} already exists`);

  const modules = [...embeddedFiles().keys()].flatMap((name) => /^modules\/([^/]+)\/deneb\.module\.json$/.exec(name)?.[1] ?? []).sort();
  const versions = modules.map((id) => `${id} = "${builtIn(id)!.manifest.version}"`).join("\n");
  writeFileSync(join(root, MANIFEST), `# What this game uses of Deneb. After a change run: deneb install
# Guide: https://github.com/NcxyZero/Deneb

[project]
# Where things go: "altair", "vega" or "custom" (only the Luau package; you start it yourself)
layout = "${layout}"
# The Luau package. "deneb install" replaces its files, so keep your own code outside this folder
package = "${folder}"

[modules]
# "1.0.0" also takes newer compatible versions ("deneb update"); "=1.0.0" is exactly that one.
# configs and leaderboard come with the tool, other modules from the main index ("deneb search"). A private module on
# this computer, a folder or a .zip file: clans = { path = "../deneb-clans" }
${versions}
`);
  let installed: string[];
  try {
    installed = await install(root, {}, sources);
  } catch (error) {
    rmSync(join(root, MANIFEST));
    throw error;
  }

  const lines = [`Created ${MANIFEST} (layout: ${layout})`, ...installed];
  for (const [path, source] of Object.entries(known?.files ?? {})) {
    const target = join(root, path);
    if (existsSync(target)) {
      lines.push(`Kept ${path}, which already exists`);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, embeddedFiles().get(source)!.replaceAll("__PACKAGE__", known!.instance));
    lines.push(`Created ${path} (yours to change)`);
  }
  if (options.ai !== false) lines.push(...setUpAgents(root, folder));
  lines.push("", "Next:");
  if (known) {
    const config = Object.keys(known.files)[0]!;
    lines.push(`  1. In ${config} set "host" and your place IDs`);
  } else {
    lines.push(
      `  1. Start the package yourself, once on each side (the options are described in ${folder}/Types.luau):`,
      '       server: require(path.to.Deneb):Start({ host = "https://...", environment = "dev", secretName = "deneb_key" })',
      "       client: require(path.to.Deneb):Start()",
    );
  }
  lines.push(
    '  2. Creator Dashboard > Secrets: add "deneb_key" with the game\'s sync key from the panel. For tests in Studio',
    "     everybody adds a Local Secret with the same name and their own sync key for dev only",
    "  3. Experience Settings > Security: allow HTTP requests",
    `  4. Commit ${MANIFEST}, ${LOCK} and the new and changed files`,
    ...(options.ai === false ? [] : ["  5. For AI agents: create an AI key in the panel, and connect this folder with: deneb login <address of Deneb>"]),
  );
  return lines;
}

// the modules the project can use, by a part of their ID, name or description
export async function search(root: string, query: string, sources: Sources = ONLINE): Promise<string[]> {
  const project = existsSync(join(root, MANIFEST)) ? readProject(root) : undefined;
  const lock = readLock(root);
  const words = query.toLowerCase();
  const lines: string[] = [];
  for (const source of [sources.main, ...project?.indexes.values() ?? []]) {
    const index = await loadIndex(source, lock.indexes[source.name], sources.read);
    for (const [id, versions] of index.modules) {
      const version = bestVersion(versions.keys(), [])!;
      const { manifest } = versions.get(version)!;
      if (!`${id} ${manifest.name} ${manifest.description}`.toLowerCase().includes(words)) continue;
      lines.push(`${id} = "${version}"${source.name === "main" ? "" : ` (index: ${source.name})`}  ${manifest.description}`);
    }
  }
  return lines.length > 0 ? lines : ["Nothing was found."];
}

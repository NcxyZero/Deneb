import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { checkModule, describeFiles, readFolder, type FileEntry } from "./files.ts";
import { isModuleId, type Manifest } from "./manifest.ts";
import { compareVersions, isVersion, satisfies } from "./semver.ts";
import { parseIndex } from "./source.ts";

// Making and checking index.json of an index folder: plugins/<id>/<version>/<the module's files>

type Entry = { manifest: Manifest; files: Record<string, FileEntry> };

// module IDs that ship with Deneb: no index may offer them
export const BUILT_IN_IDS: readonly string[] = ["configs", "leaderboard"];

function folders(path: string): string[] {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
}

// index.json for the modules in the folder (with a fixed order, so it only changes when a module does)
export function buildIndex(root: string): string {
  const plugins = join(root, "plugins");
  const modules: Record<string, Record<string, Entry>> = {};
  for (const id of existsSync(plugins) ? folders(plugins) : []) {
    if (!isModuleId(id)) throw new Error(`plugins/${id}: not a valid module ID`);
    if (BUILT_IN_IDS.includes(id)) throw new Error(`plugins/${id}: this ID belongs to a module built into Deneb`);
    const versions: Record<string, Entry> = {};
    const names = folders(join(plugins, id));
    for (const name of names) if (!isVersion(name)) throw new Error(`plugins/${id}/${name}: the folder name must be a version`);
    for (const version of names.sort(compareVersions)) {
      try {
        const files = readFolder(join(plugins, id, version));
        const manifest = checkModule(files);
        if (manifest.id !== id || manifest.version !== version) throw new Error(`the manifest says ${manifest.id} ${manifest.version}`);
        versions[version] = { manifest, files: describeFiles(files) };
      } catch (error) {
        throw new Error(`plugins/${id}/${version}: ${(error as Error).message}`);
      }
    }
    if (Object.keys(versions).length > 0) modules[id] = versions;
  }
  for (const [id, versions] of Object.entries(modules)) {
    for (const [version, entry] of Object.entries(versions)) {
      for (const [dependency, requirement] of Object.entries(entry.manifest.dependencies)) {
        if (BUILT_IN_IDS.includes(dependency)) continue;
        if (!Object.keys(modules[dependency] ?? {}).some((candidate) => satisfies(candidate, requirement))) {
          throw new Error(`plugins/${id}/${version}: no version of "${dependency}" in this index satisfies ${requirement}`);
        }
      }
    }
  }
  return `${JSON.stringify({ format: 1, modules }, null, 2)}\n`;
}

// problems of an index folder. published: index.json as it was before this change (a published version never changes
// and never disappears: games and servers have its hashes)
export function checkIndex(root: string, published?: string): string[] {
  let built: string;
  try {
    built = buildIndex(root);
  } catch (error) {
    return [(error as Error).message];
  }
  const problems: string[] = [];
  const path = join(root, "index.json");
  const current = existsSync(path) ? readFileSync(path, "utf8").replaceAll("\r\n", "\n") : "";
  if (current !== built) problems.push("index.json is not up to date (run: deneb index build)");
  if (published !== undefined) {
    const now = parseIndex(built);
    for (const [id, versions] of parseIndex(published).modules) {
      for (const [version, entry] of versions) {
        const same = now.modules.get(id)?.get(version);
        if (!same) problems.push(`${id} ${version} was published and cannot be removed`);
        else if (JSON.stringify(same.files) !== JSON.stringify(entry.files)) {
          problems.push(`${id} ${version} was published and cannot change (publish a new version)`);
        }
      }
    }
  }
  return problems;
}

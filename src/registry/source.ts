import { MAX_FILE_BYTES, checkFiles, checkModule, sha256, type FileEntry, type ModuleFiles } from "./files.ts";
import { isModuleId, parseManifest, type Manifest } from "./manifest.ts";
import { isVersion } from "./semver.ts";
import { checkPins, verifyIndex, type Seen } from "./trust.ts";

// Reading an index: what it offers, and one module's files (every file is checked against the index)

export type MainIndex = { name: "main"; url: string };
export type CustomIndex = {
  name: string;
  url: string; // the folder with index.json, ends with "/"
  rootKeys: string[];
  threshold: number;
  tokenEnv?: string; // the environment variable with the access token of a private repository
};
export type IndexSource = MainIndex | CustomIndex;

// The main index. Once the plugin-index folder has its own repository, this becomes
// "https://raw.githubusercontent.com/<owner>/<repository>/main/". On purpose it is no setting: modules run with the
// full rights of the server, so another index has to prove itself (trust.ts, docs/CUSTOM_INDEX.md)
export const MAIN_INDEX: MainIndex = {
  name: "main",
  url: "https://raw.githubusercontent.com/NcxyZero/Deneb/main/plugin-index/",
};

export type IndexedVersion = { manifest: Manifest; files: Record<string, FileEntry> };
export type IndexContent = { modules: Map<string, Map<string, IndexedVersion>> };
export type LoadedIndex = IndexContent & { source: IndexSource; seen: Seen };

export type FetchBytes = (url: string, maximum: number, token?: string) => Promise<Buffer>;

const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT = 20_000;

export const fetchBytes: FetchBytes = async (url, maximum, token) => {
  const headers: Record<string, string> = { "User-Agent": "deneb" };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: Response;
  try {
    // (no redirects: the address is what is trusted, and the token must not go anywhere else)
    response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT) });
  } catch (error) {
    const cause = (error as { cause?: { message?: string } }).cause?.message;
    throw new Error(`${url} cannot be read: ${cause ?? (error as Error).message}`);
  }
  if (!response.ok || !response.body) throw new Error(`${url} answered with HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maximum) throw new Error(`${url} is larger than ${maximum} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

// the content of index.json
export function parseIndex(content: string): IndexContent {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error("index.json is not valid JSON");
  }
  const data = value as { format?: unknown; modules?: unknown } | null;
  if (data?.format !== 1 || typeof data.modules !== "object" || data.modules === null) {
    throw new Error("index.json has an unknown format (a newer Deneb may be needed)");
  }
  const modules: IndexContent["modules"] = new Map();
  for (const [id, versions] of Object.entries(data.modules as Record<string, unknown>)) {
    if (!isModuleId(id) || typeof versions !== "object" || versions === null) throw new Error(`index.json: invalid module ${JSON.stringify(id)}`);
    const known = new Map<string, IndexedVersion>();
    for (const [version, entry] of Object.entries(versions as Record<string, unknown>)) {
      const { manifest: rawManifest, files } = (entry ?? {}) as { manifest?: unknown; files?: unknown };
      // (a module made for another module API: not offered here, the rest of the index still works)
      let manifest: Manifest;
      try {
        manifest = parseManifest(rawManifest);
      } catch {
        continue;
      }
      if (!isVersion(version) || manifest.id !== id || manifest.version !== version || typeof files !== "object" || files === null) {
        throw new Error(`index.json: invalid entry ${id} ${version}`);
      }
      const entries = files as Record<string, FileEntry>;
      for (const [path, file] of Object.entries(entries)) {
        if (typeof file?.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error(`index.json: ${id} ${version} has no hash for ${path}`);
      }
      checkFiles(new Map(Object.entries(entries).map(([path, file]) => [path, file.size])));
      known.set(version, { manifest, files: entries });
    }
    if (known.size > 0) modules.set(id, known);
  }
  return { modules };
}

function isCustom(source: IndexSource): source is CustomIndex {
  return "rootKeys" in source;
}

// an index from data/indexes.json or deneb.toml
export function parseCustomIndex(name: string, value: unknown): CustomIndex {
  const data = (value ?? {}) as Record<string, unknown>;
  if (typeof data.url !== "string" || !/^https:\/\/[^?#\s]+\/$/.test(data.url)) {
    throw new Error(`index "${name}": "url" must be the https:// address of a folder and end with "/"`);
  }
  if (!Array.isArray(data.rootKeys) || typeof data.threshold !== "number") throw new Error(`index "${name}": "rootKeys" and "threshold" are needed`);
  const source: CustomIndex = { name, url: data.url, rootKeys: data.rootKeys as string[], threshold: data.threshold };
  if (data.tokenEnv !== undefined) {
    if (typeof data.tokenEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(data.tokenEnv)) {
      throw new Error(`index "${name}": "tokenEnv" must be the name of an environment variable`);
    }
    source.tokenEnv = data.tokenEnv;
  }
  checkPins(source);
  return source;
}

function tokenOf(source: IndexSource): string | undefined {
  if (!isCustom(source) || !source.tokenEnv) return undefined;
  const token = process.env[source.tokenEnv];
  if (!token) throw new Error(`index "${source.name}": the environment variable ${source.tokenEnv} is not set`);
  return token;
}

// seen: what this machine accepted from this index before (custom indexes); keep the returned `seen`
export async function loadIndex(source: IndexSource, seen: Seen = { root: 0, serial: 0 }, read: FetchBytes = fetchBytes): Promise<LoadedIndex> {
  const token = tokenOf(source);
  if (!isCustom(source)) {
    const index = await read(`${source.url}index.json`, MAX_INDEX_BYTES, token);
    return { ...parseIndex(index.toString("utf8")), source, seen };
  }
  const [root, snapshot, index] = await Promise.all([
    read(`${source.url}root.json`, 65_536, token),
    read(`${source.url}snapshot.json`, 65_536, token),
    read(`${source.url}index.json`, MAX_INDEX_BYTES, token),
  ]);
  const accepted = verifyIndex({ root: root.toString("utf8"), snapshot: snapshot.toString("utf8"), index }, source, seen);
  return { ...parseIndex(index.toString("utf8")), source, seen: accepted };
}

// the files of one version; each must have exactly the size and the hash from the index
export async function downloadModule(
  index: LoadedIndex, id: string, version: string, read: FetchBytes = fetchBytes,
): Promise<{ manifest: Manifest; files: ModuleFiles }> {
  const entry = index.modules.get(id)?.get(version);
  if (!entry) throw new Error(`the index "${index.source.name}" has no ${id} ${version}`);
  const token = tokenOf(index.source);
  const paths = Object.keys(entry.files);
  const files: ModuleFiles = new Map();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const path = paths[next++]!;
      const expected = entry.files[path]!;
      const content = await read(`${index.source.url}plugins/${id}/${version}/${path}`, Math.min(expected.size, MAX_FILE_BYTES), token);
      if (content.length !== expected.size || sha256(content) !== expected.sha256) {
        throw new Error(`${id} ${version}: ${path} does not match the hash in the index`);
      }
      files.set(path, content);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, paths.length) }, worker));
  const manifest = checkModule(files);
  if (manifest.id !== id || manifest.version !== version) throw new Error(`the files of ${id} ${version} are of ${manifest.id} ${manifest.version}`);
  return { manifest, files };
}

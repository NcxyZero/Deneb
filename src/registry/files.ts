import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MANIFEST_FILE, isSafePath, parseManifestText, type Manifest } from "./manifest.ts";

// A module's files as a map (path with "/" -> content), and the limits every module keeps to

export type ModuleFiles = Map<string, Buffer>;
export type FileEntry = { size: number; sha256: string };

export const MAX_FILES = 200;
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_TOTAL_BYTES = 5 * 1024 * 1024;

const TEXT_FILE = /\.(?:ts|js|mjs|json|css|svg|md|txt|html|luau|lua|sql|toml)$/i;
const SKIPPED = new Set(["node_modules"]); // (and every name that starts with "."); modules bundle what they need

export function sha256(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

// text files always with LF, so a checkout on Windows gives the same hashes as GitHub
export function normalized(path: string, content: Buffer): Buffer {
  if (!TEXT_FILE.test(path) || !content.includes(13)) return content;
  return Buffer.from(content.toString("utf8").replaceAll("\r\n", "\n"), "utf8");
}

export function checkFiles(sizes: ReadonlyMap<string, number>): void {
  if (sizes.size > MAX_FILES) throw new Error(`more than ${MAX_FILES} files`);
  let total = 0;
  const seen = new Set<string>();
  for (const [path, size] of sizes) {
    if (!isSafePath(path)) throw new Error(`the file name ${JSON.stringify(path)} is not allowed`);
    if (seen.has(path.toLowerCase())) throw new Error(`two files differ only in letter case: ${path}`);
    seen.add(path.toLowerCase());
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error(`${path} is larger than ${MAX_FILE_BYTES} bytes`);
    total += size;
  }
  if (total > MAX_TOTAL_BYTES) throw new Error(`the files are larger than ${MAX_TOTAL_BYTES} bytes together`);
}

// every file below a folder (links are not followed)
export function readFolder(root: string): ModuleFiles {
  const files: ModuleFiles = new Map();
  const visit = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
      const path = prefix + entry.name;
      if (entry.isDirectory()) visit(join(folder, entry.name), `${path}/`);
      else if (entry.isFile()) {
        files.set(path, normalized(path, readFileSync(join(folder, entry.name))));
        if (files.size > MAX_FILES) throw new Error(`more than ${MAX_FILES} files`);
      }
    }
  };
  visit(root, "");
  return files;
}

// the module in these files: its manifest is valid and every file it names exists
export function checkModule(files: ModuleFiles): Manifest {
  const manifestFile = files.get(MANIFEST_FILE);
  if (!manifestFile) throw new Error(`${MANIFEST_FILE} is missing`);
  const manifest = parseManifestText(manifestFile.toString("utf8"));
  checkFiles(new Map([...files].map(([path, content]) => [path, content.length])));
  for (const path of [manifest.server, manifest.web, manifest.style]) {
    if (path !== undefined && !files.has(path)) throw new Error(`${MANIFEST_FILE} names ${path}, which does not exist`);
  }
  if (manifest.roblox !== undefined && !files.has(`${manifest.roblox}/init.luau`)) {
    throw new Error(`${manifest.roblox}/init.luau (the module's Luau half) does not exist`);
  }
  return manifest;
}

export function describeFiles(files: ModuleFiles): Record<string, FileEntry> {
  const entries: Record<string, FileEntry> = {};
  for (const path of [...files.keys()].sort()) {
    const content = files.get(path)!;
    entries[path] = { size: content.length, sha256: sha256(content) };
  }
  return entries;
}

// one hash for all files together: it changes when any of them does
export function contentHash(files: ModuleFiles): string {
  return sha256(JSON.stringify(describeFiles(files)));
}

export function writeFiles(root: string, files: ModuleFiles): void {
  for (const [path, content] of files) {
    if (!isSafePath(path)) throw new Error(`the file name ${JSON.stringify(path)} is not allowed`);
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, normalized, type ModuleFiles } from "./files.ts";
import { MANIFEST_FILE } from "./manifest.ts";

// Modules as .zip files: `deneb module pack` makes them, and so does every other program. Reading one is strict, because
// it comes from outside: sizes are checked before anything is unpacked, and links, encrypted files and paths that lead
// elsewhere are refused (the paths once more by checkFiles and writeFiles).

export const MAX_ZIP_BYTES = MAX_TOTAL_BYTES + 1024 * 1024;
const MAX_ENTRIES = 5_000; // with what is skipped (a zipped node_modules, for example)

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const END_BYTES = 22;
const CENTRAL_BYTES = 46;
const LOCAL_BYTES = 30;
const STORED = 0;
const DEFLATED = 8;

type Entry = { name: string; method: number; crc: number; packed: number; size: number; offset: number };

// hidden files, dependencies and what macOS adds are not part of a module (as in readFolder)
function isSkipped(name: string): boolean {
  return name.split("/").some((part) => (part.startsWith(".") && part !== "." && part !== "..") || part === "node_modules" || part === "__MACOSX");
}

function readEntries(zip: Buffer): Entry[] {
  // the end record is at the end, followed only by a comment of exactly the length it says
  let end = zip.length - END_BYTES;
  const first = Math.max(0, end - 0xffff);
  while (end >= first && !(zip.readUInt32LE(end) === END && zip.readUInt16LE(end + 20) === zip.length - end - END_BYTES)) end -= 1;
  if (end < first) throw new Error("this is not a complete .zip file");
  const count = zip.readUInt16LE(end + 10);
  const size = zip.readUInt32LE(end + 12);
  let position = zip.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || position === 0xffffffff) throw new Error("ZIP64 files are not supported");
  if (zip.readUInt16LE(end + 4) !== 0 || zip.readUInt16LE(end + 8) !== count) throw new Error("split .zip files are not supported");
  if (count > MAX_ENTRIES) throw new Error(`the .zip file has more than ${MAX_ENTRIES} entries`);
  if (position + size > end) throw new Error("the .zip file is damaged");

  const entries: Entry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (position + CENTRAL_BYTES > end || zip.readUInt32LE(position) !== CENTRAL) throw new Error("the .zip file is damaged");
    const nameBytes = zip.readUInt16LE(position + 28);
    const next = position + CENTRAL_BYTES + nameBytes + zip.readUInt16LE(position + 30) + zip.readUInt16LE(position + 32);
    if (next > end) throw new Error("the .zip file is damaged");
    // (Windows PowerShell writes "\" between folders)
    const name = zip.toString("utf8", position + CENTRAL_BYTES, position + CENTRAL_BYTES + nameBytes).replaceAll("\\", "/");
    if (!name.endsWith("/") && !isSkipped(name)) {
      // (the upper half holds the Unix file type, where the program that packed it sets one)
      const fileType = (zip.readUInt32LE(position + 38) >>> 16) & 0xf000;
      if (fileType !== 0 && fileType !== 0x8000) throw new Error(`${name} is a link or a special file`);
      if ((zip.readUInt16LE(position + 8) & 1) !== 0) throw new Error(`${name} is encrypted`);
      entries.push({
        name,
        method: zip.readUInt16LE(position + 10),
        crc: zip.readUInt32LE(position + 16),
        packed: zip.readUInt32LE(position + 20),
        size: zip.readUInt32LE(position + 24),
        offset: zip.readUInt32LE(position + 42),
      });
    }
    position = next;
  }
  return entries;
}

function unpack(zip: Buffer, { name, method, crc, packed, size, offset }: Entry): Buffer {
  if (offset + LOCAL_BYTES > zip.length || zip.readUInt32LE(offset) !== LOCAL) throw new Error("the .zip file is damaged");
  const start = offset + LOCAL_BYTES + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
  if (start + packed > zip.length) throw new Error("the .zip file is damaged");
  const data = zip.subarray(start, start + packed);
  let content: Buffer;
  if (method === STORED) content = Buffer.from(data);
  else if (method === DEFLATED) {
    try {
      // (never unpacks more than the size that was checked)
      content = inflateRawSync(data, { maxOutputLength: Math.max(size, 1) });
    } catch {
      throw new Error(`${name} cannot be unpacked`);
    }
  } else throw new Error(`${name} is packed in an unknown way (use a normal .zip file)`);
  if (content.length !== size || crc32(content) !== crc) throw new Error(`${name} is damaged`);
  return content;
}

// the module's files; a .zip file of the folder itself (with that one folder inside) works too
export function readZip(zip: Buffer): ModuleFiles {
  if (zip.length > MAX_ZIP_BYTES) throw new Error(`the .zip file is larger than ${MAX_ZIP_BYTES} bytes`);
  if (zip.length < END_BYTES) throw new Error("this is not a complete .zip file");
  const entries = readEntries(zip);
  const manifests = entries.filter(({ name }) => name === MANIFEST_FILE || /^[^/]+\/deneb\.module\.json$/.test(name));
  const main = manifests.find(({ name }) => name === MANIFEST_FILE) ?? (manifests.length === 1 ? manifests[0] : undefined);
  if (!main) throw new Error(manifests.length === 0 ? `the .zip file has no ${MANIFEST_FILE}` : "the .zip file holds several modules: import them one by one");
  const root = main.name.slice(0, -MANIFEST_FILE.length);

  const inside = entries.filter(({ name }) => name.startsWith(root));
  if (inside.length !== entries.length) throw new Error(`the .zip file has files outside the module's folder ${root}`);
  if (inside.length > MAX_FILES) throw new Error(`more than ${MAX_FILES} files`);
  let total = 0;
  for (const { name, size } of inside) {
    total += size;
    if (size > MAX_FILE_BYTES) throw new Error(`${name} is larger than ${MAX_FILE_BYTES} bytes`);
    if (total > MAX_TOTAL_BYTES) throw new Error(`the files are larger than ${MAX_TOTAL_BYTES} bytes together`);
  }

  const files: ModuleFiles = new Map();
  for (const entry of inside) {
    const path = entry.name.slice(root.length);
    if (files.has(path)) throw new Error(`${path} is in the .zip file more than once`);
    files.set(path, normalized(path, unpack(zip, entry)));
  }
  return files;
}

// the same files always give the same .zip file
export function writeZip(files: ModuleFiles): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  const paths = [...files.keys()].sort();
  for (const path of paths) {
    const content = files.get(path)!;
    const name = Buffer.from(path, "utf8");
    const data = deflateRawSync(content, { level: 9 });
    // (both headers share this part: version 2.0, names in UTF-8, deflated, 1 January 1980, the hash and the sizes)
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(0x0800, 2);
    shared.writeUInt16LE(DEFLATED, 4);
    shared.writeUInt16LE(0x0021, 8);
    shared.writeUInt32LE(crc32(content), 10);
    shared.writeUInt32LE(data.length, 14);
    shared.writeUInt32LE(content.length, 18);
    shared.writeUInt16LE(name.length, 22);

    const local = Buffer.alloc(4);
    local.writeUInt32LE(LOCAL);
    parts.push(local, shared, name, data);

    const start = Buffer.alloc(6);
    start.writeUInt32LE(CENTRAL, 0);
    start.writeUInt16LE(20, 4);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    directory.push(start, shared, rest, name);
    offset += local.length + shared.length + name.length + data.length;
  }
  const directoryBytes = directory.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(END_BYTES);
  end.writeUInt32LE(END, 0);
  end.writeUInt16LE(paths.length, 8);
  end.writeUInt16LE(paths.length, 10);
  end.writeUInt32LE(directoryBytes, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

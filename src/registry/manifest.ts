import { isRequirement, isVersion } from "./semver.ts";

// deneb.module.json: what a module is and which files are its halves

export const MANIFEST_FILE = "deneb.module.json";
export const MODULE_API = 1; // the version of src/sdk.ts; a module made for another one is not loaded

export type Manifest = {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  api: number;
  server: string; // the server half: .ts (Node strips the types) or .js
  web?: string; // the panel half, inside web/: .ts or .js
  style?: string; // a stylesheet for the panel half, inside web/
  roblox?: string; // the folder with the Luau half (init.luau); `deneb install` copies it into the game
  dependencies: Record<string, string>; // module ID -> version requirement
  homepage?: string;
};

// also the name of the module's folder, database, routes and Luau folder
export function isModuleId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(value) && !value.includes("--");
}

const RESERVED_NAMES = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

// a relative path that is safe on every system: no "..", no hidden files, no drive letters or reserved names
export function isSafePath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 160 && path.split("/").every((segment) =>
    /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(segment) && !segment.endsWith(".") && !RESERVED_NAMES.test(segment));
}

function text(value: unknown, field: string, maximum: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`"${field}" must be a text of 1 to ${maximum} characters on one line`);
  }
  return value;
}

export function parseManifest(value: unknown): Manifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("must be a JSON object");
  const data = value as Record<string, unknown>;
  if (!isModuleId(data.id)) throw new Error('"id" must be 3 to 40 lower-case letters, digits and single "-", starting with a letter');
  if (!isVersion(data.version)) throw new Error('"version" must be MAJOR.MINOR.PATCH');
  if (data.api !== MODULE_API) throw new Error(`"api" is ${JSON.stringify(data.api)}; this Deneb supports module API ${MODULE_API}`);
  if (!isSafePath(data.server) || !/\.(?:ts|js|mjs)$/.test(data.server)) throw new Error('"server" must be the path of a .ts or .js file');

  const manifest: Manifest = {
    id: data.id,
    name: text(data.name, "name", 60),
    version: data.version,
    description: text(data.description, "description", 300),
    author: text(data.author, "author", 60),
    api: MODULE_API,
    server: data.server,
    dependencies: {},
  };
  if (data.web !== undefined) {
    if (!isSafePath(data.web) || !/^web\/.+\.(?:ts|js|mjs)$/.test(data.web)) throw new Error('"web" must be a .ts or .js file inside web/');
    manifest.web = data.web;
  }
  if (data.style !== undefined) {
    if (!isSafePath(data.style) || !/^web\/.+\.css$/.test(data.style)) throw new Error('"style" must be a .css file inside web/');
    manifest.style = data.style;
  }
  if (data.roblox !== undefined) {
    if (!isSafePath(data.roblox)) throw new Error('"roblox" must be the path of a folder');
    manifest.roblox = data.roblox;
  }
  if (data.homepage !== undefined) {
    const homepage = text(data.homepage, "homepage", 200);
    if (!homepage.startsWith("https://")) throw new Error('"homepage" must start with https://');
    manifest.homepage = homepage;
  }
  if (data.dependencies !== undefined) {
    if (typeof data.dependencies !== "object" || data.dependencies === null || Array.isArray(data.dependencies)) {
      throw new Error('"dependencies" must be an object of module IDs and versions');
    }
    for (const [id, requirement] of Object.entries(data.dependencies)) {
      if (!isModuleId(id) || id === manifest.id || !isRequirement(requirement)) {
        throw new Error(`"dependencies" has an invalid entry: ${JSON.stringify(id)}: ${JSON.stringify(requirement)}`);
      }
      manifest.dependencies[id] = requirement;
    }
  }
  return manifest;
}

export function parseManifestText(content: string): Manifest {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error(`${MANIFEST_FILE} is not valid JSON`);
  }
  try {
    return parseManifest(value);
  } catch (error) {
    throw new Error(`${MANIFEST_FILE}: ${(error as Error).message}`);
  }
}

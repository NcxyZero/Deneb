import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalized } from "../registry/files.ts";

// The files the tool carries with it, so `deneb init` works without a network and always fits the tool's version:
//   package/...           the Luau package (roblox/Deneb)
//   layouts/...           the game's starter files
//   modules/<id>/...      the built-in modules: the manifest and the Luau half
//   template/...          what `deneb module new` starts with
//   deneb.d.ts            the types for modules (src/sdk.ts)

// (scripts/build.ts puts both into the built tool; running from source reads the files themselves)
declare const DENEB_EMBEDDED_FILES: Record<string, string> | undefined;
declare const DENEB_VERSION: string | undefined;

export function readEmbeddedFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const add = (name: string, path: string): void => {
    files.set(name, normalized(path, readFileSync(path)).toString("utf8"));
  };
  const addFolder = (name: string, path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) addFolder(`${name}/${entry.name}`, join(path, entry.name));
      else add(`${name}/${entry.name}`, join(path, entry.name));
    }
  };
  addFolder("package", join(root, "roblox", "Deneb"));
  addFolder("layouts", join(root, "roblox", "layouts"));
  addFolder("template", join(root, "templates", "module"));
  for (const id of readdirSync(join(root, "modules"))) {
    add(`modules/${id}/deneb.module.json`, join(root, "modules", id, "deneb.module.json"));
    addFolder(`modules/${id}/roblox`, join(root, "modules", id, "roblox"));
  }
  add("deneb.d.ts", join(root, "src", "sdk.ts"));
  return files;
}

function sourceRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

let cached: Map<string, string> | undefined;

export function embeddedFiles(): Map<string, string> {
  cached ??= typeof DENEB_EMBEDDED_FILES === "undefined" ? readEmbeddedFiles(sourceRoot()) : new Map(Object.entries(DENEB_EMBEDDED_FILES));
  return cached;
}

// the files below a folder, by their path inside it
export function embeddedFolder(folder: string): Map<string, Buffer> {
  const prefix = `${folder}/`;
  const files = new Map<string, Buffer>();
  for (const [name, content] of embeddedFiles()) if (name.startsWith(prefix)) files.set(name.slice(prefix.length), Buffer.from(content, "utf8"));
  return files;
}

export function toolVersion(): string {
  if (typeof DENEB_VERSION !== "undefined") return DENEB_VERSION;
  return (JSON.parse(readFileSync(join(sourceRoot(), "package.json"), "utf8")) as { version: string }).version;
}

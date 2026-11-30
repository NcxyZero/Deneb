import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Offer } from "../api.ts";
import { MAIN_INDEX, downloadModule, fetchBytes, loadIndex, parseCustomIndex, type FetchBytes, type IndexSource, type LoadedIndex } from "../registry/source.ts";
import { bestVersion, compareVersions } from "../registry/semver.ts";
import type { Seen } from "../registry/trust.ts";
import { ClientError, messageOf } from "./errors.ts";
import type { Modules } from "./modules.ts";
import type { Store } from "./store.ts";

// The plugin indexes the panel installs from: the main one, and those in data/indexes.json. That file is read at the
// start and cannot be changed in the panel: whoever adds an index decides which code may run on this server.

const CACHE_MS = 60_000;

export class Indexes {
  private readonly store: Store;
  private readonly modules: Modules;
  private readonly sources: IndexSource[];
  private readonly read: FetchBytes;
  private readonly loaded = new Map<string, { at: number; index: LoadedIndex }>();

  constructor(store: Store, modules: Modules, dataDir: string, main: IndexSource = MAIN_INDEX, read: FetchBytes = fetchBytes) {
    this.store = store;
    this.modules = modules;
    this.read = read;
    this.sources = [main];
    const file = join(dataDir, "indexes.json");
    if (existsSync(file)) {
      let content: unknown;
      try {
        content = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        throw new Error(`${file} is not valid JSON`);
      }
      if (typeof content !== "object" || content === null || Array.isArray(content)) throw new Error(`${file} must be an object of index names`);
      for (const [name, value] of Object.entries(content)) this.sources.push(parseCustomIndex(name, value));
    }
  }

  private async load(name: string, fresh: boolean): Promise<LoadedIndex> {
    const source = this.sources.find((candidate) => candidate.name === name);
    if (!source) throw new ClientError(404, "unknown_index", `There is no index "${name}"`);
    const cached = this.loaded.get(name);
    if (cached && !fresh && Date.now() - cached.at < CACHE_MS) return cached.index;
    const key = `index-seen:${name}`;
    const index = await loadIndex(source, JSON.parse(this.store.setting(key) ?? '{"root":0,"serial":0}') as Seen, this.read);
    this.store.setSetting(key, JSON.stringify(index.seen));
    this.loaded.set(name, { at: Date.now(), index });
    return index;
  }

  async offers(fresh: boolean): Promise<{ offers: Offer[]; errors: { index: string; error: string }[] }> {
    const offers: Offer[] = [];
    const errors: { index: string; error: string }[] = [];
    await Promise.all(this.sources.map(async ({ name }) => {
      try {
        const index = await this.load(name, fresh);
        for (const [id, versions] of index.modules) {
          const version = bestVersion(versions.keys(), [])!;
          const { manifest } = versions.get(version)!;
          const installed = this.modules.installed(id);
          const offer: Offer = {
            index: name, id, name: manifest.name, version, description: manifest.description, author: manifest.author, action: "install",
          };
          if (manifest.homepage) offer.homepage = manifest.homepage;
          if (installed) {
            offer.installed = installed.version;
            offer.action = installed.index === name && compareVersions(version, installed.version) > 0 ? "update" : "none";
          }
          offers.push(offer);
        }
      } catch (error) {
        errors.push({ index: name, error: messageOf(error) });
      }
    }));
    offers.sort((left, right) => left.name.localeCompare(right.name) || left.index.localeCompare(right.index));
    return { offers, errors };
  }

  async install(indexName: unknown, id: unknown, version: unknown): Promise<void> {
    if (typeof indexName !== "string" || typeof id !== "string" || typeof version !== "string") {
      throw new ClientError(400, "invalid_module", "Which module?");
    }
    try {
      const index = await this.load(indexName, false);
      if (!index.modules.get(id)?.has(version)) throw new ClientError(404, "unknown_module", `The index "${indexName}" has no ${id} ${version}`);
      const { manifest, files } = await downloadModule(index, id, version, this.read);
      await this.modules.install(indexName, manifest, files);
    } catch (error) {
      if (error instanceof ClientError) throw error;
      console.error(`Installing ${id} ${version} from ${indexName} failed:`, error);
      throw new ClientError(422, "install_failed", messageOf(error));
    }
  }
}

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ModuleInfo, ModuleOrigin } from "../api.ts";
import { checkModule, contentHash, readFolder, writeFiles, type ModuleFiles } from "../registry/files.ts";
import type { Manifest } from "../registry/manifest.ts";
import { satisfies } from "../registry/semver.ts";
import type {
  DenebModule, Game, GameRequest, LiveServer, ModuleContext, ModuleInstance, PanelRequest, Route,
} from "../sdk.ts";
import { personOf, type Actor } from "./auth.ts";
import { SqliteDatabase } from "./database.ts";
import { ClientError, messageOf } from "./errors.ts";
import { MAX_BODY, Router, splitPath } from "./http.ts";
import type { LiveServers } from "./live.ts";
import type { Store } from "./store.ts";

// Finds, starts, stops and replaces modules. They all have the same form (deneb.module.json and its halves):
//
//   built in    dist/modules/<id>      configs, leaderboard; on for every game unless switched off
//   your own    data/modules/<folder>  put there by hand (private modules live here); off until a game uses them
//   installed   data/plugins/<id>      from an index or a .zip file, in the panel; off until a game uses them
//
// Modules run inside Deneb with its full rights, without a restart: every start imports a fresh copy of the files
// (data/run), because Node never forgets a file it has imported. A module that fails never stops the others.

export type InstallInfo = { index: string | null; installedAt: number }; // index null: imported from a .zip file

type Found = {
  manifest: Manifest;
  origin: ModuleOrigin;
  folder: string;
  hash: string; // changes with the files
  install?: InstallInfo;
};

type Running = {
  found: Found;
  tag: string; // unique per start; part of the address of the panel half, so browsers never mix two versions
  folder: string; // the files this start uses
  db: SqliteDatabase;
  instance: ModuleInstance;
  panel: Router<Route<PanelRequest>>;
  game: Router<Route<GameRequest>>;
  timers: Set<NodeJS.Timeout>;
  stopped: { value: boolean };
};

const INSTALL_FILE = ".deneb-install.json"; // (hidden: not part of the module's files)
const ONCE_DAYS = 7;
const ONCE_TABLE = `CREATE TABLE IF NOT EXISTS deneb_once (
    key TEXT PRIMARY KEY,
    result TEXT NOT NULL,
    at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS deneb_once_at ON deneb_once (at);`;

// a fixed one-minute window per key
class MinuteLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  allow(key: string, limit: number): boolean {
    const now = Date.now();
    const window = this.windows.get(key);
    if (!window || now - window.start >= 60_000) {
      if (this.windows.size > 20_000) {
        for (const [oldKey, old] of this.windows) if (now - old.start >= 60_000) this.windows.delete(oldKey);
      }
      this.windows.set(key, { start: now, count: 1 });
      return limit >= 1;
    }
    if (window.count >= limit) return false;
    window.count += 1;
    return true;
  }
}

export class Modules {
  private readonly store: Store;
  private readonly live: LiveServers;
  private readonly dataDir: string;
  private readonly builtInDir: string;
  private readonly localDir: string;
  private readonly pluginsDir: string;
  private readonly runDir: string;

  private found = new Map<string, Found>();
  private readonly running = new Map<string, Running>();
  private readonly errors = new Map<string, string>(); // why a found module does not run
  private folderErrors: { folder: string; error: string }[] = []; // folders that hold no valid module
  private starts = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(store: Store, live: LiveServers, dataDir: string, builtInDir: string) {
    this.store = store;
    this.live = live;
    this.dataDir = dataDir;
    this.builtInDir = builtInDir;
    this.localDir = join(dataDir, "modules");
    this.pluginsDir = join(dataDir, "plugins");
    this.runDir = join(dataDir, "run");
  }

  // one change of the set of modules at a time
  private exclusive<Result>(work: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  start(): Promise<void> {
    return this.exclusive(async () => {
      rmSync(this.runDir, { recursive: true, force: true });
      for (const folder of [this.localDir, this.pluginsDir, this.runDir]) mkdirSync(folder, { recursive: true });
      writeFileSync(join(this.runDir, "package.json"), '{ "type": "module" }\n');
      this.recoverInstalls();
      await this.refresh();
    });
  }

  // takes in what changed in the module folders
  reload(): Promise<void> {
    return this.exclusive(() => this.refresh());
  }

  stop(): Promise<void> {
    return this.exclusive(async () => {
      for (const id of [...this.running.keys()].reverse()) await this.stopModule(id);
    });
  }

  // --- finding ---

  private scan(): void {
    this.found = new Map();
    this.folderErrors = [];
    const look = (root: string, origin: ModuleOrigin): void => {
      if (!existsSync(root)) return;
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const folder = join(root, entry.name);
        try {
          const files = readFolder(folder);
          const manifest = checkModule(files);
          const other = this.found.get(manifest.id);
          if (other) throw new Error(`the ID "${manifest.id}" is already used by a module (${other.origin})`);
          const found: Found = { manifest, origin, folder, hash: contentHash(files) };
          const installFile = join(folder, INSTALL_FILE);
          if (origin === "index" && existsSync(installFile)) {
            found.install = JSON.parse(readFileSync(installFile, "utf8")) as InstallInfo;
            if (found.install.index === null) found.origin = "file";
          }
          this.found.set(manifest.id, found);
        } catch (error) {
          this.folderErrors.push({ folder: `${origin}: ${entry.name}`, error: messageOf(error) });
          console.error(`Module folder ${folder}: ${messageOf(error)}`);
        }
      }
    };
    look(this.builtInDir, "built-in");
    look(this.localDir, "local");
    look(this.pluginsDir, "index");
  }

  private async refresh(): Promise<void> {
    this.scan();
    // what changed, and (again and again) what depends on it
    const stale = new Set<string>();
    for (const [id, running] of this.running) {
      const found = this.found.get(id);
      if (!found || found.hash !== running.found.hash || found.folder !== running.found.folder) stale.add(id);
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const [id, running] of this.running) {
        if (!stale.has(id) && Object.keys(running.found.manifest.dependencies).some((dependency) => stale.has(dependency))) {
          stale.add(id);
          grew = true;
        }
      }
    }
    // (modules start after what they depend on, so the reverse order stops them first)
    for (const id of [...this.running.keys()].reverse()) if (stale.has(id)) await this.stopModule(id);

    this.errors.clear();
    const visiting = new Set<string>();
    const visit = async (id: string): Promise<void> => {
      const found = this.found.get(id);
      if (!found || this.running.has(id) || this.errors.has(id)) return;
      if (visiting.has(id)) {
        this.errors.set(id, "it depends on itself (through its dependencies)");
        return;
      }
      visiting.add(id);
      for (const [dependency, requirement] of Object.entries(found.manifest.dependencies)) {
        await visit(dependency);
        const other = this.found.get(dependency);
        if (!other) this.errors.set(id, `needs the module "${dependency}" ${requirement}, which is not installed`);
        else if (!satisfies(other.manifest.version, requirement)) {
          this.errors.set(id, `needs "${dependency}" ${requirement}, installed is ${other.manifest.version}`);
        } else if (!this.running.has(dependency)) this.errors.set(id, `needs "${dependency}", which does not run`);
      }
      visiting.delete(id);
      if (this.errors.has(id)) return;
      try {
        await this.startModule(found);
        console.log(`Module ${id} ${found.manifest.version} (${found.origin}) is running`);
      } catch (error) {
        this.errors.set(id, messageOf(error));
        console.error(`Module ${id} ${found.manifest.version} did not start:`, error);
      }
    };
    for (const id of this.found.keys()) await visit(id);
  }

  // --- starting and stopping ---

  private async startModule(found: Found): Promise<void> {
    const { manifest } = found;
    this.starts += 1;
    const tag = `${Date.now().toString(36)}${this.starts.toString(36)}`;
    let folder = found.folder;
    if (found.origin !== "built-in") {
      folder = join(this.runDir, `${manifest.id}-${tag}`);
      writeFiles(folder, readFolder(found.folder));
    }
    const imported = await import(pathToFileURL(join(folder, manifest.server)).href) as { default?: DenebModule };
    const module = imported.default;
    if (typeof module?.setup !== "function") throw new Error(`${manifest.server} has no default export with a setup function`);

    const db = new SqliteDatabase(this.databasePath(manifest.id));
    const timers = new Set<NodeJS.Timeout>();
    const stopped = { value: false };
    try {
      db.migrate(module.migrations ?? []);
      db.exec(ONCE_TABLE);
      const instance = await module.setup(this.createContext(found, db, timers, stopped));
      const panel = new Router<Route<PanelRequest>>();
      for (const route of instance.panel ?? []) panel.add(route.method, checkRoute(route).path, route);
      const game = new Router<Route<GameRequest>>();
      for (const route of instance.game ?? []) game.add(route.method, checkRoute(route).path, route);
      this.running.set(manifest.id, { found, tag, folder, db, instance, panel, game, timers, stopped });
    } catch (error) {
      stopped.value = true;
      for (const timer of timers) clearTimeout(timer);
      db.close();
      throw error;
    }
  }

  private async stopModule(id: string): Promise<void> {
    const running = this.running.get(id);
    if (!running) return;
    this.running.delete(id);
    running.stopped.value = true;
    for (const timer of running.timers) clearTimeout(timer);
    try {
      await running.instance.stop?.();
    } catch (error) {
      console.error(`Module ${id} failed while it stopped:`, error);
    }
    running.db.close();
    if (running.found.origin !== "built-in") rmSync(running.folder, { recursive: true, force: true });
  }

  private createContext(found: Found, db: SqliteDatabase, timers: Set<NodeJS.Timeout>, stopped: { value: boolean }): ModuleContext {
    const { id, version, dependencies } = found.manifest;
    const limiter = new MinuteLimiter();
    const prefix = `[${id}]`;
    return {
      id,
      version,
      db,
      players: {
        names: (gameId, userIds) => this.store.playerNames(gameId, userIds),
        search: (gameId, query, limit = 20) => this.store.searchPlayers(gameId, query, limit),
      },
      games: () => this.store.games().filter((game) => this.isEnabled(game.id, id)),
      servers: (gameId, environment) => this.live.list(gameId, environment),
      fail: (status, code, message, details) => {
        throw new ClientError(status, code, message ?? code, details);
      },
      audit: (game, person, action, details) => this.store.audit(game.id, person.label, `${id}: ${action}`, details),
      once: (request, keys, work) => runOnce(db, request, typeof keys === "string" ? [keys] : keys, work),
      allow: (key, perMinute) => limiter.allow(key, perMinute),
      every: (seconds, work) => {
        const schedule = (): void => {
          if (stopped.value) return;
          const timer = setTimeout(() => {
            timers.delete(timer);
            void (async () => {
              try {
                await work();
              } catch (error) {
                console.error(prefix, "a background job failed:", error);
              }
              schedule();
            })();
          }, Math.max(1, seconds) * 1000);
          timer.unref();
          timers.add(timer);
        };
        schedule();
      },
      use: <Api>(moduleId: string): Api => {
        if (!Object.hasOwn(dependencies, moduleId)) throw new Error(`"${moduleId}" is not listed under "dependencies" in deneb.module.json`);
        return this.running.get(moduleId)?.instance.api as Api;
      },
      log: {
        info: (...values) => console.log(prefix, ...values),
        warn: (...values) => console.warn(prefix, ...values),
        error: (...values) => console.error(prefix, ...values),
      },
    };
  }

  private databasePath(id: string): string {
    return join(this.dataDir, "db", `${id}.sqlite`);
  }

  // --- using ---

  isEnabled(gameId: string, moduleId: string): boolean {
    const found = this.found.get(moduleId);
    return found !== undefined && (this.store.moduleSwitch(gameId, moduleId) ?? found.origin === "built-in");
  }

  list(): ModuleInfo[] {
    return [...this.found.values()].map(({ manifest, origin, install }) => {
      const info: ModuleInfo = {
        id: manifest.id, name: manifest.name, version: manifest.version, description: manifest.description, author: manifest.author, origin,
      };
      const error = this.errors.get(manifest.id);
      if (install?.index) info.index = install.index;
      if (error !== undefined) info.error = error;
      return info;
    });
  }

  problems(): { folder: string; error: string }[] {
    return this.folderErrors;
  }

  // what the panel needs to show a game's modules
  panels(gameId: string): { id: string; name: string; enabled: boolean; running: boolean; web?: string; style?: string }[] {
    return [...this.found.values()].map(({ manifest }) => {
      const running = this.running.get(manifest.id);
      const base = running && `/modules/${manifest.id}/${running.tag}/`;
      return {
        id: manifest.id,
        name: manifest.name,
        enabled: this.isEnabled(gameId, manifest.id),
        running: running !== undefined,
        ...(base && manifest.web ? { web: base + manifest.web } : {}),
        ...(base && manifest.style ? { style: base + manifest.style } : {}),
      };
    });
  }

  // a file of a running module's panel half (only web/ is public)
  panelFile(id: string, tag: string, path: string): string | undefined {
    const running = this.running.get(id);
    return running?.tag === tag && path.startsWith("web/") ? join(running.folder, path) : undefined;
  }

  private usable(game: Game, id: string): Running {
    if (!this.found.has(id) || !this.isEnabled(game.id, id)) {
      throw new ClientError(404, "module_not_enabled", `The module "${id}" is not switched on for this game`);
    }
    const running = this.running.get(id);
    if (!running) throw new ClientError(503, "module_not_running", `The module "${id}" does not run`);
    return running;
  }

  // the routes AI agents may use, for a game
  aiRoutes(gameId: string): { module: string; method: string; path: string; description: string }[] {
    return [...this.running].filter(([id]) => this.isEnabled(gameId, id)).flatMap(([module, { instance }]) =>
      (instance.panel ?? []).flatMap(({ method, path, ai }) => (ai === undefined ? [] : [{ module, method, path, description: ai }])));
  }

  findPanelRoute(game: Game, id: string, method: string, path: string): MatchedRoute<PanelRequest> {
    return matched(this.usable(game, id).panel.match(method, splitPath(path) ?? []));
  }

  findGameRoute(game: Game, id: string, method: string, path: string): MatchedRoute<GameRequest> {
    return matched(this.usable(game, id).game.match(method, splitPath(path) ?? []));
  }

  // one turn of a game server's loop: every module it sent data for answers on its own
  async sync(game: Game, server: LiveServer, data: Record<string, unknown>): Promise<{ modules: Record<string, unknown>; errors: Record<string, string> }> {
    const modules: Record<string, unknown> = {};
    const errors: Record<string, string> = {};
    for (const [id, value] of Object.entries(data).slice(0, 200)) {
      try {
        const { instance } = this.usable(game, id);
        if (!instance.sync) throw new ClientError(404, "no_sync");
        modules[id] = await instance.sync({ game, server, data: value }) ?? {};
      } catch (error) {
        errors[id] = error instanceof ClientError ? error.code : "internal";
        if (!(error instanceof ClientError)) console.error(`Module ${id} failed in the loop:`, error);
      }
    }
    return { modules, errors };
  }

  // a player's data goes everywhere; returns the modules that could not do it
  deletePlayer(game: Game, actor: Actor | null, userId: number): string[] {
    const failed = this.notifyAll((instance) => instance.onPlayerDelete?.(game.id, userId));
    this.store.deletePlayer(game.id, userId);
    this.store.audit(game.id, actor ? personOf(actor).label : "game server", "player deleted", { userId, failed });
    return failed;
  }

  deleteGame(gameId: string): string[] {
    const failed = this.notifyAll((instance) => instance.onGameDelete?.(gameId));
    this.store.deleteGame(gameId);
    this.live.removeGame(gameId);
    return failed;
  }

  private notifyAll(notify: (instance: ModuleInstance) => void): string[] {
    const failed = [...this.found.keys()].filter((id) => !this.running.has(id));
    for (const [id, running] of this.running) {
      try {
        notify(running.instance);
      } catch (error) {
        failed.push(id);
        console.error(`Module ${id} failed to delete data:`, error);
      }
    }
    return failed;
  }

  // old results of context.once
  prune(): void {
    for (const { db } of this.running.values()) db.run("DELETE FROM deneb_once WHERE at < ?", Date.now() - ONCE_DAYS * 86_400_000);
  }

  // the databases of the running modules (for the backups)
  databases(): { name: string; db: SqliteDatabase }[] {
    return [...this.running].map(([id, running]) => ({ name: id, db: running.db }));
  }

  // --- installing ---

  installed(id: string): { version: string; origin: ModuleOrigin; index?: string } | undefined {
    const found = this.found.get(id);
    return found && { version: found.manifest.version, origin: found.origin, ...(found.install?.index ? { index: found.install.index } : {}) };
  }

  // Installs or updates, from an index or (null) from a .zip file. A module only ever updates from where it came from:
  // an index cannot take over the ID of another index's or an imported module. When the new version does not start, the
  // old version and its data come back
  install(index: string | null, manifest: Manifest, files: ModuleFiles): Promise<void> {
    return this.exclusive(async () => {
      const { id } = manifest;
      const known = this.found.get(id);
      if (known && known.origin !== "index" && known.origin !== "file") {
        throw new ClientError(409, "id_taken", `"${id}" is already a module (${known.origin})`);
      }
      if (known && (known.install?.index ?? null) !== index) {
        const source = known.install?.index ? `the index "${known.install.index}"` : "a file";
        throw new ClientError(409, "other_source", `"${id}" was installed from ${source}: remove it first (its data can stay)`);
      }
      const target = join(this.pluginsDir, id);
      const incoming = join(this.pluginsDir, `.new-${id}`);
      const previous = join(this.pluginsDir, `.old-${id}`);
      for (const folder of [incoming, previous]) rmSync(folder, { recursive: true, force: true });
      writeFiles(incoming, files);
      writeFileSync(join(incoming, INSTALL_FILE), `${JSON.stringify({ index, installedAt: Date.now() } satisfies InstallInfo)}\n`);

      const running = this.running.get(id);
      let backup: string | undefined;
      if (known && running) {
        backup = join(this.dataDir, "backups", `before-update-${id}-${known.manifest.version}-${Date.now()}.sqlite`);
        running.db.backupTo(backup);
      }
      if (known) renameSync(target, previous);
      renameSync(incoming, target);
      await this.refresh();

      const error = this.errors.get(id);
      if (error !== undefined && running) {
        rmSync(target, { recursive: true, force: true });
        renameSync(previous, target);
        if (backup) {
          for (const end of ["-wal", "-shm"]) rmSync(this.databasePath(id) + end, { force: true });
          copyFileSync(backup, this.databasePath(id));
        }
        await this.refresh();
        throw new ClientError(422, "update_failed", `${id} ${manifest.version} did not start, the old version is back: ${error}`);
      }
      rmSync(previous, { recursive: true, force: true });
    });
  }

  // the module's data stays unless deleteData: installed again, it goes on where it was
  remove(id: string, deleteData: boolean): Promise<void> {
    return this.exclusive(async () => {
      const found = this.found.get(id);
      if (found?.origin !== "index" && found?.origin !== "file") {
        throw new ClientError(409, "not_removable", "Only modules installed from an index or a file can be removed here");
      }
      await this.stopModule(id);
      rmSync(join(this.pluginsDir, id), { recursive: true, force: true });
      if (deleteData) for (const end of ["", "-wal", "-shm"]) rmSync(this.databasePath(id) + end, { force: true });
      await this.refresh();
    });
  }

  // an installation that was cut off (a crash, a power cut): the old version comes back
  private recoverInstalls(): void {
    for (const name of readdirSync(this.pluginsDir)) {
      const folder = join(this.pluginsDir, name);
      if (name.startsWith(".old-") && !existsSync(join(this.pluginsDir, name.slice(5)))) {
        cpSync(folder, join(this.pluginsDir, name.slice(5)), { recursive: true });
      }
      if (name.startsWith(".old-") || name.startsWith(".new-")) rmSync(folder, { recursive: true, force: true });
    }
  }
}

export type MatchedRoute<Request> = { route: Route<Request>; params: Record<string, string> };

function matched<Request>(match: ReturnType<Router<Route<Request>>["match"]>): MatchedRoute<Request> {
  if (match === "method") throw new ClientError(405, "wrong_method", "This address does not accept this method");
  if (!match) throw new ClientError(404, "not_found", "Not found");
  return { route: match.value, params: match.params };
}

function checkRoute<Request>(route: Route<Request>): Route<Request> {
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(route.method) || typeof route.path !== "string" || typeof route.handle !== "function") {
    throw new Error(`invalid route ${String(route.method)} ${String(route.path)}`);
  }
  if (route.maxBody !== undefined && !(route.maxBody > 0 && route.maxBody <= MAX_BODY)) {
    throw new Error(`the route ${route.path} may accept at most ${MAX_BODY} bytes`);
  }
  return route;
}

// context.once
function runOnce<Result>(
  db: SqliteDatabase, request: { game: Game; server: LiveServer }, keys: readonly string[], work: () => Result,
): { result: Result; replayed: boolean } {
  if (keys.length === 0 || keys.some((key) => typeof key !== "string" || key === "" || key.length > 200)) {
    throw new ClientError(400, "invalid_action_id", "An action needs an ID of 1 to 200 characters");
  }
  const fullKeys = keys.map((key) => `${request.game.id}/${request.server.environment}/${key}`);
  return db.transaction(() => {
    for (const key of fullKeys) {
      const row = db.get<{ result: string }>("SELECT result FROM deneb_once WHERE key = ?", key);
      if (row) return { result: JSON.parse(row.result) as Result, replayed: true };
    }
    const result = db.transaction(work);
    const text = JSON.stringify(result) ?? "null";
    for (const key of new Set(fullKeys)) db.run("INSERT INTO deneb_once (key, result, at) VALUES (?, ?, ?)", key, text, Date.now());
    return { result, replayed: false };
  });
}

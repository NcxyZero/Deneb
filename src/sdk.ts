// The contract between Deneb and its modules. Types only, so a module never depends on Deneb at run time:
//
//   import type { DenebModule } from "./deneb.d.ts";   // `deneb module new` puts a copy of this file there
//   export default { setup(context) { return {}; } } satisfies DenebModule;
//
// The built-in modules (modules/configs, modules/leaderboard) use exactly this contract. docs/MODULES.md explains it,
// with the patterns a clan or world module needs.

export type SqlValue = string | number | bigint | null | Uint8Array;

// A module's own SQLite database (data/db/<id>.sqlite). Everything is synchronous, and Deneb is one process: nothing
// else runs in the middle of a synchronous function, so actions need no locks, only `transaction` for "all or nothing"
export type Database = {
  exec(sql: string): void;
  // returns how many rows changed
  run(sql: string, ...values: SqlValue[]): number;
  get<Row = Record<string, unknown>>(sql: string, ...values: SqlValue[]): Row | undefined;
  all<Row = Record<string, unknown>>(sql: string, ...values: SqlValue[]): Row[];
  // all or nothing; an error thrown by `work` rolls everything back. Nested calls are savepoints. `work` must not be
  // async: it would end after the commit
  transaction<Result>(work: () => Result): Result;
};

export type Game = { id: string; name: string };

// a Roblox game server that called within the last loops
export type LiveServer = {
  jobId: string;
  environment: string; // "production", "dev", ...: the game decides by its place ID (DenebConfig.luau)
  placeId: number;
  placeVersion: number;
  // the level of the game's code (DenebConfig.apiLevel): while an update rolls out, old servers keep the old behaviour
  apiLevel: number;
  players: number;
  key: string; // the name of the server key it uses
  startedAt: number; // when it first called; Unix milliseconds
  seenAt: number;
};

// Who uses the panel routes: the owner, somebody signed in with a game's access key, or an AI agent with a key of its
// own (label: the name of the key). environment: the only environment an AI agent may change (null: every one; always
// null for people)
export type Person = { kind: "owner" | "key" | "ai"; label: string; environment: string | null };

export type PlayerName = { userId: number; name: string; displayName: string };

// the players of a game (their names come with every join); shared by all modules
export type Players = {
  // players nobody has seen yet are missing from the map
  names(gameId: string, userIds: readonly number[]): Map<number, PlayerName>;
  // by the start of the user name or display name
  search(gameId: string, query: string, limit?: number): PlayerName[];
};

export type RouteRequest = {
  game: Game;
  params: Record<string, string>; // the ":name" parts of the path
  query: URLSearchParams;
  body: unknown; // the JSON body, not validated; undefined without one
};
// from the panel: a signed-in person who may change this game
export type PanelRequest = RouteRequest & { person: Person };
// from a game server, with the game's server key
export type GameRequest = RouteRequest & { server: LiveServer };

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Route<Request> = {
  method: Method;
  path: string; // relative: "territories/:id"; ":name" is one segment
  maxBody?: number; // bytes (default 64 KB, at most 1 MB)
  // Panel routes only. With it AI agents may use this route too, and it tells them what the route does and takes;
  // without it they are refused. A route that changes something must refuse an agent that may not change that
  // environment (request.person.environment)
  ai?: string;
  // the returned value is the JSON answer (undefined: {"ok": true}); refuse with context.fail
  handle(request: Request): unknown;
};

// one turn of the game's loop: `data` is what the Luau half's Collect returned; the returned value goes to its Apply
export type SyncRequest = { game: Game; server: LiveServer; data: unknown };

export type FailStatus = 400 | 403 | 404 | 409 | 413 | 422 | 429;

export type ModuleContext = {
  readonly id: string;
  readonly version: string;
  readonly db: Database;
  readonly players: Players;
  // the games this module is switched on for
  games(): Game[];
  // the live servers of a game (of one environment, when given)
  servers(gameId: string, environment?: string): LiveServer[];
  // refuses a request: it is answered with this status and {"error": message, "code": code, ...details}. A game server
  // takes it as "not applied"; any other error is a bug (500), which it tries again
  fail(status: FailStatus, code: string, message?: string, details?: Record<string, unknown>): never;
  // an entry in the game's log (shown in the panel)
  audit(game: Game, person: Person, action: string, details?: unknown): void;
  // Runs `work` once per key, in a transaction, and keeps its result for 7 days: a retried action (its answer got
  // lost) gets the same result back and changes nothing. Keys count per game and environment. Give several keys when a
  // retry can come with a new action ID (["action:1f..", "transfer:9c.."]): one known key is enough for a replay.
  // `work` must be synchronous and return a JSON value; when it throws, nothing is kept
  once<Result>(
    request: { game: Game; server: LiveServer },
    keys: string | readonly string[],
    work: () => Result,
  ): { result: Result; replayed: boolean };
  // at most `perMinute` per key (a fixed window, in memory); false when it is over the limit
  allow(key: string, perMinute: number): boolean;
  // a background job: first after `seconds`, then again `seconds` after each run ended; it stops with the module
  every(seconds: number, work: () => unknown): void;
  // what another module offers (its `api`). That module must be listed under "dependencies" in deneb.module.json: it
  // then runs before this one starts, and this one restarts with it
  use<Api>(moduleId: string): Api;
  readonly log: {
    info(...values: unknown[]): void;
    warn(...values: unknown[]): void;
    error(...values: unknown[]): void;
  };
};

export type ModuleInstance = {
  panel?: Route<PanelRequest>[]; // /api/games/:game/m/<id>/<path>
  game?: Route<GameRequest>[]; // /v1/m/<id>/<path>
  sync?(request: SyncRequest): unknown; // POST /v1/sync, every loop
  api?: unknown; // for the modules that depend on this one (context.use)
  // a player's data must go (an erasure request, the game's reset command)
  onPlayerDelete?(gameId: string, userId: number): void;
  onGameDelete?(gameId: string): void;
  stop?(): void | Promise<void>; // (background jobs stop on their own)
};

export type DenebModule = {
  // SQL scripts: run in order, each once and in a transaction. Only ever add to the end
  migrations?: readonly string[];
  setup(context: ModuleContext): ModuleInstance | Promise<ModuleInstance>;
};

// --- the panel half (web/index.ts): export const mount: MountPanel = (root, context) => { ...; return unmount; } ---

export type PanelContext = {
  game: Game;
  owner: boolean;
  language: "pl" | "en";
  syncSeconds: number; // how often the game servers call
  // calls this module's panel routes; a refusal throws an Error with `status`, `code` and `body`
  api<Answer = unknown>(method: Method, path: string, body?: unknown): Promise<Answer>;
  toast(message: string, kind?: "good" | "bad"): void;
  // true: the panel asks before it leaves this page
  setDirty(dirty: boolean): void;
};
// Root is the DOM's HTMLElement (a parameter, so the server half needs no DOM types)
export type MountPanel<Root = unknown> = (root: Root, context: PanelContext) => () => void;

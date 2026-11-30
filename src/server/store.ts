import { join } from "node:path";
import type { Game, PlayerName } from "../sdk.ts";
import { SqliteDatabase } from "./database.ts";
import { ClientError } from "./errors.ts";
import { newId, newToken, type Secrets } from "./secrets.ts";

// Deneb's own database: games and their keys, sessions, settings, the log and the players' names

const MIGRATIONS = [
  `CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;

  CREATE TABLE games (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;

  -- digest: HMAC of the key (how a request finds it); sealed: the key itself, encrypted (shown again to the owner)
  CREATE TABLE keys (
    id TEXT PRIMARY KEY,
    game_id TEXT NOT NULL REFERENCES games (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('server', 'access')),
    label TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE,
    sealed TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER
  ) STRICT;
  CREATE INDEX keys_game ON keys (game_id, created_at);

  -- key_id NULL: the owner
  CREATE TABLE sessions (
    digest TEXT PRIMARY KEY,
    key_id TEXT REFERENCES keys (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;

  -- modules switched on or off for a game (no row: built-in modules are on, the others off)
  CREATE TABLE game_modules (
    game_id TEXT NOT NULL REFERENCES games (id) ON DELETE CASCADE,
    module_id TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    PRIMARY KEY (game_id, module_id)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    game_id TEXT,
    person TEXT NOT NULL,
    action TEXT NOT NULL,
    details TEXT
  ) STRICT;
  CREATE INDEX audit_game ON audit (game_id, id);

  CREATE TABLE players (
    game_id TEXT NOT NULL REFERENCES games (id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    name_lower TEXT NOT NULL,
    display_lower TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (game_id, user_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX players_name ON players (game_id, name_lower);
  CREATE INDEX players_display ON players (game_id, display_lower);

  CREATE TABLE certificates (
    host TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('acme', 'custom', 'self-signed')),
    certificate TEXT,
    sealed_key TEXT,
    created_at INTEGER NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    error TEXT
  ) STRICT;`,

  // environment: the only one a server key works in or an AI key may change (NULL: all; always NULL for access keys).
  // ai: a key for an AI agent (kind is 'access' then: SQLite cannot change the CHECK of a column)
  `ALTER TABLE keys ADD COLUMN environment TEXT;
  ALTER TABLE keys ADD COLUMN ai INTEGER NOT NULL DEFAULT 0 CHECK (ai IN (0, 1));`,
];

const AUDIT_DAYS = 365;
const KEY_USED_STEP = 60_000; // how exact "last used" is
const DAY = 86_400_000;

export type KeyKind = "server" | "access" | "ai";
export type KeyRow = {
  id: string;
  game_id: string;
  kind: KeyKind;
  label: string;
  environment: string | null; // the only one a server key works in or an AI key may change (null: all)
  created_at: number;
  used_at: number | null;
};
const KEY_COLUMNS = "id, game_id, CASE ai WHEN 1 THEN 'ai' ELSE kind END AS kind, label, environment, created_at, used_at";
export type AuditEntry = { id: number; at: number; person: string; action: string; details: unknown };
type PlayerRow = { user_id: number; name: string; display_name: string };

function isLine(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.trim() !== "" && Array.from(value).length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
}

// a name somebody typed: trimmed, one line
export function cleanName(value: unknown, maximum = 60): string {
  if (!isLine(value, maximum)) throw new ClientError(400, "invalid_name", `A name needs 1 to ${maximum} characters on one line`);
  return value.trim();
}

export function isUserId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value !== 0;
}

export class Store {
  readonly db: SqliteDatabase;
  readonly secrets: Secrets;

  constructor(dataDir: string, secrets: Secrets) {
    this.secrets = secrets;
    this.db = new SqliteDatabase(join(dataDir, "deneb.sqlite"));
    const { version } = this.db;
    if (version > 0 && version < MIGRATIONS.length) {
      this.db.backupTo(join(dataDir, "backups", `before-update-deneb-${version}-${Date.now()}.sqlite`));
    }
    this.db.migrate(MIGRATIONS);
    this.checkMasterKey();
  }

  // a wrong master key is found at the start, not when the first game cannot sign in
  private checkMasterKey(): void {
    const check = this.setting("master-key-check");
    if (check === undefined) {
      this.setSetting("master-key-check", this.secrets.seal("deneb", "master-key-check"));
      return;
    }
    try {
      this.secrets.open(check, "master-key-check");
    } catch {
      this.db.close();
      throw new Error("the master key does not belong to this database (data/master.key or DENEB_MASTER_KEY)");
    }
  }

  // --- settings ---

  setting(key: string): string | undefined {
    return this.db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value;
  }

  setSetting(key: string, value: string | undefined): void {
    if (value === undefined) this.db.run("DELETE FROM settings WHERE key = ?", key);
    else this.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  // --- games ---

  games(): Game[] {
    return this.db.all<Game>("SELECT id, name FROM games ORDER BY name COLLATE NOCASE, id");
  }

  game(id: string): Game | undefined {
    return this.db.get<Game>("SELECT id, name FROM games WHERE id = ?", id);
  }

  createGame(name: string): Game {
    const game = { id: newId(), name };
    this.db.run("INSERT INTO games (id, name, created_at) VALUES (?, ?, ?)", game.id, game.name, Date.now());
    return game;
  }

  renameGame(id: string, name: string): void {
    this.db.run("UPDATE games SET name = ? WHERE id = ?", name, id);
  }

  deleteGame(id: string): void {
    this.db.transaction(() => {
      this.db.run("DELETE FROM audit WHERE game_id = ?", id);
      this.db.run("DELETE FROM games WHERE id = ?", id);
    });
  }

  // --- keys ---

  keys(gameId: string): KeyRow[] {
    return this.db.all<KeyRow>(`SELECT ${KEY_COLUMNS} FROM keys WHERE game_id = ? ORDER BY created_at, id`, gameId);
  }

  key(gameId: string, keyId: string): KeyRow | undefined {
    return this.db.get<KeyRow>(`SELECT ${KEY_COLUMNS} FROM keys WHERE game_id = ? AND id = ?`, gameId, keyId);
  }

  keyById(keyId: string): KeyRow | undefined {
    return this.db.get<KeyRow>(`SELECT ${KEY_COLUMNS} FROM keys WHERE id = ?`, keyId);
  }

  // Everybody and every game has a key of their own, so that one can be taken away alone: its name says whose it is,
  // here and in the log
  createKey(gameId: string, kind: KeyKind, label: string, environment: string | null = null): { id: string; token: string } {
    const name = label.toLowerCase();
    if (name === "owner" || name === "game server" || name.startsWith("ai:")) throw new ClientError(409, "reserved_name", "This name is reserved: the log uses it");
    if (this.keys(gameId).some((key) => key.kind === kind && key.label.toLowerCase() === name)) {
      throw new ClientError(409, "name_taken", "There is already a key with this name");
    }
    const id = newId();
    const token = newToken(`dnb_${kind}_`);
    this.db.run("INSERT INTO keys (id, game_id, kind, ai, label, environment, digest, sealed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, gameId, kind === "ai" ? "access" : kind, kind === "ai" ? 1 : 0, label, environment,
      this.secrets.digest(token), this.secrets.seal(token, `key:${id}`), Date.now());
    return { id, token };
  }

  revealKey(keyId: string): string | undefined {
    const row = this.db.get<{ sealed: string }>("SELECT sealed FROM keys WHERE id = ?", keyId);
    return row && this.secrets.open(row.sealed, `key:${keyId}`);
  }

  // (its sessions go with it)
  deleteKey(keyId: string): void {
    this.db.run("DELETE FROM keys WHERE id = ?", keyId);
  }

  // the key behind a token, when it is of this kind
  findKey(token: string, kind: KeyKind): KeyRow | undefined {
    if (!token.startsWith(`dnb_${kind}_`) || token.length > 200) return undefined;
    const row = this.db.get<KeyRow>(`SELECT ${KEY_COLUMNS} FROM keys WHERE digest = ?`, this.secrets.digest(token));
    if (row?.kind !== kind) return undefined;
    this.noteKeyUse(row);
    return row;
  }

  noteKeyUse(key: KeyRow): void {
    const now = Date.now();
    if (now - (key.used_at ?? 0) >= KEY_USED_STEP) this.db.run("UPDATE keys SET used_at = ? WHERE id = ?", now, key.id);
  }

  // --- modules of a game ---

  moduleSwitches(gameId: string): Map<string, boolean> {
    const rows = this.db.all<{ module_id: string; enabled: number }>("SELECT module_id, enabled FROM game_modules WHERE game_id = ?", gameId);
    return new Map(rows.map((row) => [row.module_id, row.enabled === 1]));
  }

  moduleSwitch(gameId: string, moduleId: string): boolean | undefined {
    const row = this.db.get<{ enabled: number }>("SELECT enabled FROM game_modules WHERE game_id = ? AND module_id = ?", gameId, moduleId);
    return row && row.enabled === 1;
  }

  setModuleSwitch(gameId: string, moduleId: string, enabled: boolean): void {
    this.db.run(`INSERT INTO game_modules (game_id, module_id, enabled) VALUES (?, ?, ?)
      ON CONFLICT (game_id, module_id) DO UPDATE SET enabled = excluded.enabled`, gameId, moduleId, enabled ? 1 : 0);
  }

  // --- the log ---

  audit(gameId: string | null, person: string, action: string, details?: unknown): void {
    const text = details === undefined ? null : JSON.stringify(details).slice(0, 4_000);
    this.db.run("INSERT INTO audit (at, game_id, person, action, details) VALUES (?, ?, ?, ?, ?)", Date.now(), gameId, person, action, text);
  }

  // the newest entries first; before: the ID of the last entry already shown. gameId null: entries of no game
  auditEntries(gameId: string | null, before: number, limit: number): AuditEntry[] {
    const rows = this.db.all<{ id: number; at: number; person: string; action: string; details: string | null }>(
      "SELECT id, at, person, action, details FROM audit WHERE game_id IS ? AND id < ? ORDER BY id DESC LIMIT ?", gameId, before, limit);
    return rows.map((row) => {
      let details: unknown = null;
      try {
        details = row.details === null ? null : JSON.parse(row.details);
      } catch {
        details = row.details; // (cut off at its maximum length)
      }
      return { ...row, details };
    });
  }

  // --- players ---

  savePlayers(gameId: string, players: readonly PlayerName[]): void {
    const now = Date.now();
    this.db.transaction(() => {
      for (const player of players) {
        this.db.run(`INSERT INTO players (game_id, user_id, name, display_name, name_lower, display_lower, seen_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (game_id, user_id) DO UPDATE SET name = excluded.name, display_name = excluded.display_name,
            name_lower = excluded.name_lower, display_lower = excluded.display_lower, seen_at = excluded.seen_at`,
        gameId, player.userId, player.name, player.displayName, player.name.toLowerCase(), player.displayName.toLowerCase(), now);
      }
    });
  }

  playerNames(gameId: string, userIds: readonly number[]): Map<number, PlayerName> {
    const names = new Map<number, PlayerName>();
    for (const userId of new Set(userIds)) {
      if (!isUserId(userId)) continue;
      const row = this.db.get<PlayerRow>("SELECT user_id, name, display_name FROM players WHERE game_id = ? AND user_id = ?", gameId, userId);
      if (row) names.set(userId, { userId, name: row.name, displayName: row.display_name });
    }
    return names;
  }

  searchPlayers(gameId: string, query: string, limit: number): PlayerName[] {
    const start = query.trim().toLowerCase();
    if (start === "" || start.length > 40) return [];
    // (a range instead of LIKE: uses the index and needs no escaping)
    const end = `${start}\u{10ffff}`;
    const rows = this.db.all<PlayerRow>(`SELECT user_id, name, display_name FROM (
        SELECT user_id, name, display_name, seen_at FROM players WHERE game_id = ?1 AND name_lower >= ?2 AND name_lower < ?3
        UNION SELECT user_id, name, display_name, seen_at FROM players WHERE game_id = ?1 AND display_lower >= ?2 AND display_lower < ?3
      ) ORDER BY seen_at DESC LIMIT ?4`, gameId, start, end, Math.min(Math.max(Math.trunc(limit), 1), 100));
    return rows.map((row) => ({ userId: row.user_id, name: row.name, displayName: row.display_name }));
  }

  deletePlayer(gameId: string, userId: number): void {
    this.db.run("DELETE FROM players WHERE game_id = ? AND user_id = ?", gameId, userId);
  }

  // what is too old goes (called now and then)
  prune(): void {
    const now = Date.now();
    this.db.run("DELETE FROM sessions WHERE expires_at <= ?", now);
    this.db.run("DELETE FROM audit WHERE at < ?", now - AUDIT_DAYS * DAY);
  }
}

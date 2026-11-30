import { createHash } from "node:crypto";
import type { DenebModule, Game, GameRequest, ModuleContext, PanelRequest, SyncRequest } from "../../src/sdk.ts";
import type { Board, BoardContent, Direction, Entry, HiddenPlayer, Keep } from "./shared/api.ts";

// Leaderboards: game servers send changed scores with their loop, and get the top of the boards they show when it
// changed. A board appears with its first score. Every environment has its own boards, so tests never mix with
// production. Scores carry a revision (Unix milliseconds): an old one that arrives late changes nothing, and sending
// the same one twice is harmless.

const MIGRATIONS = [
  `CREATE TABLE boards (
    game TEXT NOT NULL,
    environment TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('desc', 'asc')),
    keep TEXT NOT NULL CHECK (keep IN ('latest', 'best')),
    PRIMARY KEY (game, environment, id)
  ) STRICT, WITHOUT ROWID;

  -- rank: the score, negative on boards where the lower score is better (so the order is the same for all boards)
  CREATE TABLE scores (
    game TEXT NOT NULL,
    environment TEXT NOT NULL,
    board TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    rank REAL NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (game, environment, board, user_id),
    FOREIGN KEY (game, environment, board) REFERENCES boards (game, environment, id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX scores_rank ON scores (game, environment, board, rank DESC, user_id);
  CREATE INDEX scores_player ON scores (game, user_id);

  -- hidden players keep their scores but appear nowhere
  CREATE TABLE hidden (
    game TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    hidden_by TEXT NOT NULL,
    hidden_at INTEGER NOT NULL,
    PRIMARY KEY (game, user_id)
  ) STRICT, WITHOUT ROWID;`,
];

const TOP_SIZE = 100;
const TOP_CACHE_MS = 5_000; // a top is worked out at most this often
const PAGE_SIZE = 100;
const MAX_BOARDS = 50; // per game and environment
const MAX_SCORES = 4_000; // in one turn of a server's loop
const MAX_REVISION_AHEAD = 10 * 60_000;

type BoardRow = { game: string; environment: string; id: string; name: string; direction: Direction; keep: Keep };
type ScoreRow = { user_id: number; rank: number; updated_at: number };
type Top = { at: number; version: string; entries: { userId: number; score: number; name?: string; displayName?: string }[] };

const VISIBLE = "NOT EXISTS (SELECT 1 FROM hidden WHERE hidden.game = scores.game AND hidden.user_id = scores.user_id)";

function isUserId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value !== 0;
}

function isBoardId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(value);
}

function setup(context: ModuleContext) {
  const { db } = context;
  const tops = new Map<string, Top>(); // game/environment/board

  const findBoard = (game: Game, environment: string, id: string): BoardRow | undefined =>
    db.get<BoardRow>("SELECT * FROM boards WHERE game = ? AND environment = ? AND id = ?", game.id, environment, id);

  const forget = (gameId: string): void => {
    for (const key of tops.keys()) if (key.startsWith(`${gameId}/`)) tops.delete(key);
  };

  // (-0 would show as "-0")
  const scoreOf = (board: BoardRow, rank: number): number => (board.direction === "asc" ? -rank : rank) + 0;

  const positionOf = (board: BoardRow, rank: number, userId: number): number => 1 + db.get<{ better: number }>(
    `SELECT count(*) AS better FROM scores WHERE game = ?1 AND environment = ?2 AND board = ?3
      AND rank >= ?4 AND NOT (rank = ?4 AND user_id >= ?5) AND ${VISIBLE}`,
    board.game, board.environment, board.id, rank, userId)!.better;

  // --- game servers ---

  const topOf = (board: BoardRow): Top => {
    const key = `${board.game}/${board.environment}/${board.id}`;
    const known = tops.get(key);
    if (known && Date.now() - known.at < TOP_CACHE_MS) return known;
    const rows = db.all<ScoreRow>(`SELECT user_id, rank, updated_at FROM scores
      WHERE game = ? AND environment = ? AND board = ? AND ${VISIBLE} ORDER BY rank DESC, user_id LIMIT ?`,
    board.game, board.environment, board.id, TOP_SIZE);
    const names = context.players.names(board.game, rows.map((row) => row.user_id));
    const entries = rows.map((row) => {
      const name = names.get(row.user_id);
      return { userId: row.user_id, score: scoreOf(board, row.rank), ...(name ? { name: name.name, displayName: name.displayName } : {}) };
    });
    const version = createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
    const top = { at: Date.now(), version, entries };
    tops.set(key, top);
    return top;
  };

  const saveScores = (game: Game, environment: string, list: readonly unknown[]): void => {
    const now = Date.now();
    const boards = new Map(db.all<BoardRow>("SELECT * FROM boards WHERE game = ? AND environment = ?", game.id, environment).map((row) => [row.id, row]));
    db.transaction(() => {
      for (const item of list.slice(0, MAX_SCORES)) {
        const { userId, board: id, score, revision } = (item ?? {}) as Record<string, unknown>;
        if (!isUserId(userId) || !isBoardId(id) || typeof score !== "number" || !Number.isFinite(score) ||
          typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0 || revision > now + MAX_REVISION_AHEAD) continue;
        let board = boards.get(id);
        if (!board) {
          if (boards.size >= MAX_BOARDS) {
            if (context.allow(`boards:${game.id}`, 1)) context.log.warn(`${game.name} has ${MAX_BOARDS} boards in ${environment}; "${id}" is not added`);
            continue;
          }
          board = { game: game.id, environment, id, name: id, direction: "desc", keep: "latest" };
          db.run("INSERT INTO boards (game, environment, id, name, direction, keep) VALUES (?, ?, ?, ?, ?, ?)",
            game.id, environment, id, board.name, board.direction, board.keep);
          boards.set(id, board);
        }
        const better = board.keep === "best" ? "excluded.rank > scores.rank" : "excluded.revision >= scores.revision AND excluded.rank <> scores.rank";
        db.run(`INSERT INTO scores (game, environment, board, user_id, rank, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (game, environment, board, user_id) DO UPDATE SET
            rank = excluded.rank, revision = excluded.revision, updated_at = excluded.updated_at
          WHERE ${better}`,
        game.id, environment, id, userId, board.direction === "asc" ? -score : score, revision, now);
      }
    });
  };

  const sync = ({ game, server, data }: SyncRequest): unknown => {
    const { scores, seen } = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
    if (Array.isArray(scores) && scores.length > 0) saveScores(game, server.environment, scores);

    // seen: the boards this server shows -> the version it has ("" for none)
    const boards: Record<string, Pick<Top, "version" | "entries">> = {};
    if (typeof seen === "object" && seen !== null && !Array.isArray(seen)) {
      for (const [id, version] of Object.entries(seen).slice(0, MAX_BOARDS)) {
        const board = isBoardId(id) ? findBoard(game, server.environment, id) : undefined;
        if (!board) continue;
        const top = topOf(board);
        if (top.version !== version) boards[id] = { version: top.version, entries: top.entries };
      }
    }
    return { boards };
  };

  const placeOf = ({ game, server, query }: GameRequest): unknown => {
    const userId = Number(query.get("userId"));
    const id = query.get("board");
    if (!isUserId(userId) || !isBoardId(id)) return context.fail(400, "invalid_request", "userId and board are needed");
    const board = findBoard(game, server.environment, id);
    const row = board && db.get<ScoreRow>(`SELECT user_id, rank, updated_at FROM scores
      WHERE game = ? AND environment = ? AND board = ? AND user_id = ? AND ${VISIBLE}`, game.id, server.environment, id, userId);
    return row ? { position: positionOf(board, row.rank, userId), score: scoreOf(board, row.rank) } : {};
  };

  // --- the panel ---

  const describe = (row: BoardRow): Board => ({
    environment: row.environment,
    id: row.id,
    name: row.name,
    direction: row.direction,
    keep: row.keep,
    players: db.get<{ players: number }>("SELECT count(*) AS players FROM scores WHERE game = ? AND environment = ? AND board = ?",
      row.game, row.environment, row.id)!.players,
  });

  const needBoard = ({ game, params }: PanelRequest): BoardRow =>
    findBoard(game, params.environment!, params.board!) ?? context.fail(404, "unknown_board", "There is no such board");

  const entriesOf = (board: BoardRow, rows: ScoreRow[], position: (row: ScoreRow, index: number) => number | null): Entry[] => {
    const names = context.players.names(board.game, rows.map((row) => row.user_id));
    return rows.map((row, index) => ({
      position: position(row, index),
      userId: row.user_id,
      score: scoreOf(board, row.rank),
      name: names.get(row.user_id)?.name ?? null,
      displayName: names.get(row.user_id)?.displayName ?? null,
      updatedAt: row.updated_at,
    }));
  };

  // a page of a board, or (q) the players found by user ID or name
  const readBoard = (request: PanelRequest): BoardContent => {
    const board = needBoard(request);
    const { game, query } = request;
    const search = (query.get("q") ?? "").trim();
    if (search !== "") {
      const ids = context.players.search(game.id, search, 50).map((player) => player.userId);
      if (isUserId(Number(search))) ids.unshift(Number(search));
      const rows: ScoreRow[] = [];
      const hidden = new Set<number>();
      for (const userId of new Set(ids)) {
        const row = db.get<ScoreRow>("SELECT user_id, rank, updated_at FROM scores WHERE game = ? AND environment = ? AND board = ? AND user_id = ?",
          game.id, board.environment, board.id, userId);
        if (!row) continue;
        rows.push(row);
        if (db.get("SELECT 1 FROM hidden WHERE game = ? AND user_id = ?", game.id, userId)) hidden.add(userId);
      }
      return {
        board: describe(board),
        entries: entriesOf(board, rows, (row) => (hidden.has(row.user_id) ? null : positionOf(board, row.rank, row.user_id))),
        more: false,
      };
    }
    const wanted = Number(query.get("offset") ?? "0");
    const offset = Number.isSafeInteger(wanted) && wanted > 0 ? Math.min(wanted, 100_000) : 0;
    const rows = db.all<ScoreRow>(`SELECT user_id, rank, updated_at FROM scores
      WHERE game = ? AND environment = ? AND board = ? AND ${VISIBLE} ORDER BY rank DESC, user_id LIMIT ? OFFSET ?`,
    game.id, board.environment, board.id, PAGE_SIZE + 1, offset);
    return {
      board: describe(board),
      entries: entriesOf(board, rows.slice(0, PAGE_SIZE), (_row, index) => offset + index + 1),
      more: rows.length > PAGE_SIZE,
    };
  };

  const changeBoard = (request: PanelRequest): Board => {
    const board = needBoard(request);
    const { name, direction, keep } = (request.body ?? {}) as Record<string, unknown>;
    if (name !== undefined && (typeof name !== "string" || name.trim() === "" || name.length > 40)) context.fail(400, "invalid_name", "A name needs 1 to 40 characters");
    if (direction !== undefined && direction !== "desc" && direction !== "asc") context.fail(400, "invalid_direction", "Unknown direction");
    if (keep !== undefined && keep !== "latest" && keep !== "best") context.fail(400, "invalid_keep", "Unknown way to keep scores");
    const next = {
      name: typeof name === "string" ? name.trim() : board.name,
      direction: (direction as Direction | undefined) ?? board.direction,
      keep: (keep as Keep | undefined) ?? board.keep,
    };
    db.transaction(() => {
      db.run("UPDATE boards SET name = ?, direction = ?, keep = ? WHERE game = ? AND environment = ? AND id = ?",
        next.name, next.direction, next.keep, board.game, board.environment, board.id);
      if (next.direction !== board.direction) {
        db.run("UPDATE scores SET rank = -rank WHERE game = ? AND environment = ? AND board = ?", board.game, board.environment, board.id);
      }
    });
    forget(request.game.id);
    context.audit(request.game, request.person, "board changed", { environment: board.environment, board: board.id, ...next });
    return describe(needBoard(request));
  };

  // the scores go, the board and its settings stay (?board=1: everything goes)
  const clearBoard = (request: PanelRequest): void => {
    const board = needBoard(request);
    const everything = request.query.get("board") === "1";
    db.run(everything ? "DELETE FROM boards WHERE game = ? AND environment = ? AND id = ?" : "DELETE FROM scores WHERE game = ? AND environment = ? AND board = ?",
      board.game, board.environment, board.id);
    forget(request.game.id);
    context.audit(request.game, request.person, everything ? "board deleted" : "board reset", { environment: board.environment, board: board.id });
  };

  const needUser = (request: PanelRequest): number => {
    const userId = Number(request.params.user);
    return isUserId(userId) ? userId : context.fail(400, "invalid_user", "Invalid user ID");
  };

  const deleteScore = (request: PanelRequest): void => {
    const board = needBoard(request);
    const userId = needUser(request);
    db.run("DELETE FROM scores WHERE game = ? AND environment = ? AND board = ? AND user_id = ?", board.game, board.environment, board.id, userId);
    forget(request.game.id);
    context.audit(request.game, request.person, "score deleted", { environment: board.environment, board: board.id, userId });
  };

  const listHidden = ({ game }: PanelRequest): { players: HiddenPlayer[] } => {
    const rows = db.all<{ user_id: number; hidden_by: string; hidden_at: number }>(
      "SELECT user_id, hidden_by, hidden_at FROM hidden WHERE game = ? ORDER BY hidden_at DESC LIMIT 1000", game.id);
    const names = context.players.names(game.id, rows.map((row) => row.user_id));
    return { players: rows.map((row) => ({ userId: row.user_id, name: names.get(row.user_id)?.name ?? null, by: row.hidden_by, at: row.hidden_at })) };
  };

  const hide = (request: PanelRequest): void => {
    const userId = needUser(request);
    db.run("INSERT INTO hidden (game, user_id, hidden_by, hidden_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      request.game.id, userId, request.person.label, Date.now());
    forget(request.game.id);
    context.audit(request.game, request.person, "player hidden", { userId });
  };

  const show = (request: PanelRequest): void => {
    const userId = needUser(request);
    db.run("DELETE FROM hidden WHERE game = ? AND user_id = ?", request.game.id, userId);
    forget(request.game.id);
    context.audit(request.game, request.person, "player shown again", { userId });
  };

  return {
    panel: [
      {
        method: "GET",
        path: "boards",
        ai: "The leaderboards of every environment, with their settings and how many players they have",
        handle: ({ game }: PanelRequest) => ({
          boards: db.all<BoardRow>("SELECT * FROM boards WHERE game = ? ORDER BY environment DESC, name COLLATE NOCASE", game.id).map(describe),
        }),
      },
      { method: "GET", path: "boards/:environment/:board", handle: readBoard },
      { method: "PATCH", path: "boards/:environment/:board", handle: changeBoard },
      { method: "DELETE", path: "boards/:environment/:board", handle: clearBoard },
      { method: "DELETE", path: "boards/:environment/:board/:user", handle: deleteScore },
      { method: "GET", path: "hidden", handle: listHidden },
      { method: "PUT", path: "hidden/:user", handle: hide },
      { method: "DELETE", path: "hidden/:user", handle: show },
    ],
    game: [{ method: "GET", path: "place", handle: placeOf }],
    sync,
    onPlayerDelete(gameId: string, userId: number): void {
      db.transaction(() => {
        db.run("DELETE FROM scores WHERE game = ? AND user_id = ?", gameId, userId);
        db.run("DELETE FROM hidden WHERE game = ? AND user_id = ?", gameId, userId);
      });
      forget(gameId);
    },
    onGameDelete(gameId: string): void {
      db.transaction(() => {
        db.run("DELETE FROM boards WHERE game = ?", gameId);
        db.run("DELETE FROM hidden WHERE game = ?", gameId);
      });
      forget(gameId);
    },
  } satisfies ReturnType<DenebModule["setup"]>;
}

export default { migrations: MIGRATIONS, setup } satisfies DenebModule;

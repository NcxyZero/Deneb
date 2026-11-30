import type { DenebModule, GameRequest, PanelRequest, SyncRequest } from "./deneb.d.ts";

// The server half. This start counts how often each player did something, in a way that survives retries. The guide
// is docs/MODULES.md in the Deneb repository.

const MIGRATIONS = [
  `CREATE TABLE counters (
    game TEXT NOT NULL,
    environment TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    PRIMARY KEY (game, environment, user_id)
  ) STRICT, WITHOUT ROWID;`,
];

export default {
  migrations: MIGRATIONS,
  setup(context) {
    const { db } = context;

    // a game server calls it with Deneb:Request("__ID__", "POST", "add", { actionId = ..., userId = ... })
    const add = (request: GameRequest) => {
      const { actionId, userId } = (request.body ?? {}) as Record<string, unknown>;
      if (typeof actionId !== "string" || typeof userId !== "number" || !Number.isSafeInteger(userId)) {
        return context.fail(400, "invalid_action");
      }
      // (a retry of the same action gets the same answer and counts nothing twice)
      const { result } = context.once(request, actionId, () => {
        db.run(`INSERT INTO counters (game, environment, user_id, amount) VALUES (?, ?, ?, 1)
          ON CONFLICT (game, environment, user_id) DO UPDATE SET amount = amount + 1`,
        request.game.id, request.server.environment, userId);
        return db.get<{ amount: number }>("SELECT amount FROM counters WHERE game = ? AND environment = ? AND user_id = ?",
          request.game.id, request.server.environment, userId)!;
      });
      return result;
    };

    return {
      game: [{ method: "POST", path: "add", handle: add }],
      panel: [{
        method: "GET",
        path: "top",
        handle: ({ game }: PanelRequest) => ({
          players: db.all("SELECT environment, user_id AS userId, amount FROM counters WHERE game = ? ORDER BY amount DESC LIMIT 20", game.id),
        }),
      }],
      // every turn of the game's loop: gets what Collect returned, and what it returns goes to Apply
      sync: ({ game, server }: SyncRequest) => ({
        total: db.get<{ total: number | null }>("SELECT sum(amount) AS total FROM counters WHERE game = ? AND environment = ?",
          game.id, server.environment)?.total ?? 0,
      }),
      onPlayerDelete: (gameId: string, userId: number) => {
        db.run("DELETE FROM counters WHERE game = ? AND user_id = ?", gameId, userId);
      },
      onGameDelete: (gameId: string) => {
        db.run("DELETE FROM counters WHERE game = ?", gameId);
      },
    };
  },
} satisfies DenebModule;

import type { DenebModule, PanelRequest, SyncRequest } from "./deneb.d.ts";

// Messages from the panel to the live servers of one environment. Every server asks with the ID of the last message it
// has; one that just started gets only that ID, so it never shows old messages.

const MIGRATIONS = [
  `CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game TEXT NOT NULL,
    environment TEXT NOT NULL,
    text TEXT NOT NULL,
    seconds INTEGER NOT NULL,
    sent_by TEXT NOT NULL,
    sent_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX messages_game ON messages (game, environment, id);`,
];

const MAX_TEXT = 300;
const MAX_SECONDS = 60;
const MAX_AGE = 60_000; // a server that could not call for this long does not show the message any more
const KEPT = 50; // per game

export default {
  migrations: MIGRATIONS,
  setup(context) {
    const { db } = context;

    const list = ({ game }: PanelRequest) => ({
      environments: [...new Set(context.servers(game.id).map((server) => server.environment))].sort(),
      messages: db.all(`SELECT id, environment, text, seconds, sent_by AS sentBy, sent_at AS sentAt
        FROM messages WHERE game = ? ORDER BY id DESC LIMIT ?`, game.id, KEPT),
    });

    const send = ({ game, person, body }: PanelRequest) => {
      const { environment, text, seconds } = (body ?? {}) as Record<string, unknown>;
      const message = typeof text === "string" ? text.trim() : "";
      if (message === "" || message.length > MAX_TEXT) return context.fail(400, "invalid_text", `A message has 1 to ${MAX_TEXT} characters`);
      if (typeof environment !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(environment)) {
        return context.fail(400, "invalid_environment", "Choose an environment");
      }
      if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS) {
        return context.fail(400, "invalid_seconds", `A message is shown for 1 to ${MAX_SECONDS} seconds`);
      }
      db.transaction(() => {
        db.run("INSERT INTO messages (game, environment, text, seconds, sent_by, sent_at) VALUES (?, ?, ?, ?, ?, ?)",
          game.id, environment, message, seconds, person.label, Date.now());
        db.run("DELETE FROM messages WHERE game = ?1 AND id NOT IN (SELECT id FROM messages WHERE game = ?1 ORDER BY id DESC LIMIT ?2)",
          game.id, KEPT);
      });
      context.audit(game, person, "sent", { environment, text: message });
      return { servers: context.servers(game.id, environment).length };
    };

    const sync = ({ game, server, data }: SyncRequest) => {
      const { last } = (data ?? {}) as { last?: unknown };
      const newest = db.get<{ id: number | null }>("SELECT max(id) AS id FROM messages WHERE game = ? AND environment = ?",
        game.id, server.environment)?.id ?? 0;
      if (typeof last !== "number") return { last: newest, messages: [] };
      return {
        last: Math.max(last, newest),
        messages: db.all("SELECT text, seconds FROM messages WHERE game = ? AND environment = ? AND id > ? AND sent_at > ? ORDER BY id",
          game.id, server.environment, last, Date.now() - MAX_AGE),
      };
    };

    return {
      panel: [
        { method: "GET", path: "messages", handle: list },
        { method: "POST", path: "messages", handle: send },
      ],
      sync,
      onGameDelete: (gameId: string) => {
        db.run("DELETE FROM messages WHERE game = ?", gameId);
      },
    };
  },
} satisfies DenebModule;

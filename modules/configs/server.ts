import type { DenebModule, Game, ModuleContext, PanelRequest, Person, SyncRequest } from "../../src/sdk.ts";
import { TAB_COLORS, type Defaults, type ReportedProblem, type Revision, type Tab, type TabColor, type TabContent } from "./shared/api.ts";
import { diffRows, sameRows } from "./shared/merge.ts";
import { MAX_ROWS_BYTES, checkRows, type Row } from "./shared/rows.ts";

// Configs: each game has tabs (dev, production, ...). Saving makes a new revision of a tab, which changes nothing in
// the game. Publishing makes one revision the live one: the next loop of every game server of that environment
// (at most a few seconds later) brings it to the running game.

const MIGRATIONS = [
  `CREATE TABLE tabs (
    game TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    position INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    live_revision INTEGER,
    -- what game servers compare: Unix milliseconds, higher with every publish (also when an old revision goes live)
    live_version INTEGER NOT NULL DEFAULT 0,
    live_at INTEGER,
    live_by TEXT,
    PRIMARY KEY (game, id)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE revisions (
    game TEXT NOT NULL,
    tab TEXT NOT NULL,
    revision INTEGER NOT NULL,
    rows TEXT NOT NULL,
    note TEXT NOT NULL,
    changes INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    published_at INTEGER,
    PRIMARY KEY (game, tab, revision),
    FOREIGN KEY (game, tab) REFERENCES tabs (game, id) ON DELETE CASCADE
  ) STRICT;`,
];

const FIRST_TABS = [
  { id: "dev", name: "config dev", color: "amber" },
  { id: "production", name: "config production", color: "green" },
] as const;
const MAX_TABS = 20;
const KEPT_REVISIONS = 200; // per tab, and always the live one
const DEFAULTS_WAIT = 2 * 60_000; // the panel waits this long for a game server to send its values
const DEFAULTS_ASK_AGAIN = 30_000;
const MAX_PROBLEMS = 20;

type TabRow = {
  game: string; id: string; name: string; color: TabColor; position: number; revision: number;
  live_revision: number | null; live_version: number; live_at: number | null; live_by: string | null;
};
type RevisionRow = {
  revision: number; rows: string; note: string; changes: number; created_by: string; created_at: number; published_at: number | null;
};
type Report = { version: number; problems: ReportedProblem[] };
type DefaultsRequest = { askedFor: number; askedAt: number; at: number | null; rows: Row[] };

function setup(context: ModuleContext) {
  const { db } = context;
  // what the game servers reported (game -> environment/job ID), and their own values (game/tab); in memory only
  const reports = new Map<string, Map<string, Report>>();
  const defaults = new Map<string, DefaultsRequest>();
  // the live rows as game servers get them (game/tab)
  const published = new Map<string, { version: number; rows: unknown[] }>();

  // --- tabs ---

  const tabRows = (game: Game): TabRow[] => db.all<TabRow>("SELECT * FROM tabs WHERE game = ? ORDER BY position, id", game.id);

  // a new game starts with a tab for development and one for production
  const ensureTabs = (game: Game): TabRow[] => {
    const rows = tabRows(game);
    if (rows.length > 0) return rows;
    FIRST_TABS.forEach(({ id, name, color }, position) => {
      db.run("INSERT INTO tabs (game, id, name, color, position, revision) VALUES (?, ?, ?, ?, ?, 0)", game.id, id, name, color, position);
    });
    return tabRows(game);
  };

  const findTab = (game: Game, id: string): TabRow => {
    const tab = ensureTabs(game).find((candidate) => candidate.id === id);
    return tab ?? context.fail(404, "unknown_tab", `There is no tab "${id}"`);
  };

  const revisionRow = (tab: TabRow, revision: number): RevisionRow | undefined =>
    db.get<RevisionRow>("SELECT * FROM revisions WHERE game = ? AND tab = ? AND revision = ?", tab.game, tab.id, revision);

  // (revision 0: nothing was saved yet)
  const rowsOf = (tab: TabRow, revision: number | null): Row[] => {
    if (revision === null || revision === 0) return [];
    const found = revisionRow(tab, revision);
    return found ? JSON.parse(found.rows) as Row[] : context.fail(404, "unknown_revision", `There is no revision ${revision}`);
  };

  const describe = (tab: TabRow): Tab => {
    const saved = revisionRow(tab, tab.revision);
    const gameReports = reports.get(tab.game);
    const servers = context.servers(tab.game, tab.id);
    const problems = new Map<string, ReportedProblem>();
    let current = 0;
    for (const { jobId } of servers) {
      const report = gameReports?.get(`${tab.id}/${jobId}`);
      if (report?.version !== tab.live_version) continue;
      current += 1;
      for (const problem of report.problems) if (problems.size < MAX_PROBLEMS) problems.set(problem.key, problem);
    }
    return {
      id: tab.id,
      name: tab.name,
      color: tab.color,
      revision: tab.revision,
      savedAt: saved?.created_at ?? null,
      savedBy: saved?.created_by ?? null,
      liveRevision: tab.live_revision,
      liveAt: tab.live_at,
      liveBy: tab.live_by,
      servers: { total: servers.length, current },
      problems: [...problems.values()],
    };
  };

  const bodyOf = (request: PanelRequest): Record<string, unknown> => {
    const { body } = request;
    if (typeof body !== "object" || body === null || Array.isArray(body)) return context.fail(400, "invalid_body", "A JSON object is needed");
    return body as Record<string, unknown>;
  };
  const nameOf = (value: unknown): string => {
    const name = typeof value === "string" ? value.trim() : "";
    if (name === "" || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) return context.fail(400, "invalid_name", "A tab name needs 1 to 40 characters");
    return name;
  };

  const createTab = (request: PanelRequest): Tab => {
    const { game, person } = request;
    const body = bodyOf(request);
    const name = nameOf(body.name);
    const { id, from } = body;
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) {
      return context.fail(400, "invalid_id", "A tab ID needs 1 to 32 lower-case letters, digits or -");
    }
    const tabs = ensureTabs(game);
    if (tabs.some((tab) => tab.id === id)) return context.fail(409, "tab_exists", `There is already a tab "${id}"`);
    if (tabs.length >= MAX_TABS) return context.fail(409, "too_many_tabs", `A game can have ${MAX_TABS} tabs`);
    return db.transaction(() => {
      const position = Math.max(-1, ...tabs.map((tab) => tab.position)) + 1;
      db.run("INSERT INTO tabs (game, id, name, color, position, revision) VALUES (?, ?, ?, 'none', ?, 0)", game.id, id, name, position);
      if (typeof from === "string") {
        const source = findTab(game, from);
        const rows = rowsOf(source, source.revision);
        if (rows.length > 0) saveRevision(findTab(game, id), rows, `Copied from ${source.name}`, person);
      }
      context.audit(game, person, "tab created", { tab: id, from });
      return describe(findTab(game, id));
    });
  };

  const changeTab = (request: PanelRequest): Tab => {
    const { game } = request;
    const body = bodyOf(request);
    const tab = findTab(game, request.params.tab!);
    db.transaction(() => {
      if (body.name !== undefined) db.run("UPDATE tabs SET name = ? WHERE game = ? AND id = ?", nameOf(body.name), game.id, tab.id);
      if (body.color !== undefined) {
        if (!TAB_COLORS.includes(body.color as TabColor)) context.fail(400, "invalid_color", "Unknown color");
        db.run("UPDATE tabs SET color = ? WHERE game = ? AND id = ?", body.color as TabColor, game.id, tab.id);
      }
      if (body.move === 1 || body.move === -1) {
        const order = tabRows(game).map((candidate) => candidate.id);
        const from = order.indexOf(tab.id);
        const to = from + body.move;
        if (to >= 0 && to < order.length) [order[from], order[to]] = [order[to]!, order[from]!];
        order.forEach((id, position) => db.run("UPDATE tabs SET position = ? WHERE game = ? AND id = ?", position, game.id, id));
      }
    });
    return describe(findTab(game, tab.id));
  };

  const deleteTab = ({ game, person, params }: PanelRequest): void => {
    const tab = findTab(game, params.tab!);
    const servers = context.servers(game.id, tab.id).length;
    if (servers > 0) context.fail(409, "tab_in_use", `${servers} live servers use this tab`);
    if (tabRows(game).length === 1) context.fail(409, "last_tab", "A game keeps at least one tab");
    db.run("DELETE FROM tabs WHERE game = ? AND id = ?", game.id, tab.id);
    published.delete(`${game.id}/${tab.id}`);
    context.audit(game, person, "tab deleted", { tab: tab.id, name: tab.name });
  };

  // --- saving and publishing ---

  // (an AI agent may be limited to one environment, which is the tab's ID)
  const checkMayChange = (person: Person, tab: string): void => {
    if (person.environment !== null && person.environment !== tab) {
      context.fail(403, "wrong_environment", `This key may only change "${person.environment}", not "${tab}"`);
    }
  };

  const saveRevision = (tab: TabRow, rows: Row[], note: string, person: Person): number => {
    const revision = tab.revision + 1;
    const changes = diffRows(rowsOf(tab, tab.revision), rows).length;
    db.run("INSERT INTO revisions (game, tab, revision, rows, note, changes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      tab.game, tab.id, revision, JSON.stringify(rows), note, changes, person.label, Date.now());
    db.run("UPDATE tabs SET revision = ? WHERE game = ? AND id = ?", revision, tab.game, tab.id);
    db.run("DELETE FROM revisions WHERE game = ? AND tab = ? AND revision <= ? AND revision IS NOT ?",
      tab.game, tab.id, revision - KEPT_REVISIONS, tab.live_revision);
    return revision;
  };

  const publish = (game: Game, tab: TabRow, revision: number, person: Person): void => {
    if (!revisionRow(tab, revision)) context.fail(404, "unknown_revision", `There is no revision ${revision}`);
    const now = Date.now();
    db.run("UPDATE tabs SET live_revision = ?, live_version = max(?, live_version + 1), live_at = ?, live_by = ? WHERE game = ? AND id = ?",
      revision, now, now, person.label, game.id, tab.id);
    db.run("UPDATE revisions SET published_at = ? WHERE game = ? AND tab = ? AND revision = ?", now, game.id, tab.id, revision);
    context.audit(game, person, "published", { tab: tab.id, revision, before: tab.live_revision });
  };

  const save = (request: PanelRequest): TabContent => {
    const { game, person } = request;
    checkMayChange(person, request.params.tab!);
    const body = bodyOf(request);
    const checked = checkRows(body.rows);
    if ("problem" in checked) return context.fail(422, "invalid_rows", `Invalid rows: ${checked.problem}`, { problem: checked.problem, key: checked.key });
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) : "";
    db.transaction(() => {
      const tab = findTab(game, request.params.tab!);
      if (body.base !== tab.revision) {
        // (somebody saved in between; the panel joins both changes and tries again)
        const base = typeof body.base === "number" && (body.base === 0 || revisionRow(tab, body.base)) ? body.base : 0;
        context.fail(409, "conflict", "Somebody else saved this tab in the meantime", {
          tab: describe(tab), baseRows: rowsOf(tab, base), rows: rowsOf(tab, tab.revision),
        });
      }
      let revision = tab.revision;
      if (revision === 0 || !sameRows(rowsOf(tab, revision), checked.rows)) {
        revision = saveRevision(tab, checked.rows, note, person);
        context.audit(game, person, "saved", { tab: tab.id, revision, note });
      }
      if (body.publish === true) publish(game, findTab(game, tab.id), revision, person);
    });
    return contentOf(game, request.params.tab!);
  };

  const publishRevision = (request: PanelRequest): TabContent => {
    checkMayChange(request.person, request.params.tab!);
    const { revision } = bodyOf(request);
    const tab = findTab(request.game, request.params.tab!);
    if (typeof revision !== "number") context.fail(400, "invalid_revision", "Which revision?");
    db.transaction(() => publish(request.game, tab, revision as number, request.person));
    return contentOf(request.game, tab.id);
  };

  const contentOf = (game: Game, id: string): TabContent => {
    const tab = findTab(game, id);
    return { tab: describe(tab), rows: rowsOf(tab, tab.revision), liveRows: rowsOf(tab, tab.live_revision) };
  };

  const listRevisions = ({ game, params }: PanelRequest): { revisions: Revision[] } => {
    const tab = findTab(game, params.tab!);
    const rows = db.all<Omit<RevisionRow, "rows">>(`SELECT revision, note, changes, created_by, created_at, published_at
      FROM revisions WHERE game = ? AND tab = ? ORDER BY revision DESC LIMIT ?`, game.id, tab.id, KEPT_REVISIONS + 1);
    return {
      revisions: rows.map((row) => ({
        revision: row.revision, at: row.created_at, by: row.created_by, note: row.note, changes: row.changes, publishedAt: row.published_at,
      })),
    };
  };

  // --- the values in the game's code (to fill a tab from a running game) ---

  const defaultsOf = (game: Game, tab: string): Defaults => {
    const entry = defaults.get(`${game.id}/${tab}`);
    if (!entry) return { waiting: false, at: null, rows: [] };
    return { waiting: entry.at === null && Date.now() - entry.askedFor < DEFAULTS_WAIT, at: entry.at, rows: entry.rows };
  };

  const askForDefaults = ({ game, params }: PanelRequest): Defaults => {
    const tab = findTab(game, params.tab!);
    if (context.servers(game.id, tab.id).length === 0) context.fail(409, "no_servers", "No live game server uses this tab right now");
    defaults.set(`${game.id}/${tab.id}`, { askedFor: Date.now(), askedAt: 0, at: null, rows: [] });
    return defaultsOf(game, tab.id);
  };

  // --- the loop ---

  const readProblems = (value: unknown): ReportedProblem[] => {
    if (!Array.isArray(value)) return [];
    return value.slice(0, MAX_PROBLEMS).flatMap((item: unknown) => {
      const { key, message } = (item ?? {}) as Record<string, unknown>;
      return typeof key === "string" && typeof message === "string" ? [{ key: key.slice(0, 200), message: message.slice(0, 300) }] : [];
    });
  };

  const liveRowsFor = (tab: TabRow): unknown[] => {
    const cacheKey = `${tab.game}/${tab.id}`;
    let entry = published.get(cacheKey);
    if (entry?.version !== tab.live_version) {
      // (comments stay here)
      entry = { version: tab.live_version, rows: rowsOf(tab, tab.live_revision).map(({ key, type, value, client }) => ({ key, type, value, client })) };
      published.set(cacheKey, entry);
    }
    return entry.rows;
  };

  const sync = ({ game, server, data }: SyncRequest): unknown => {
    const sent = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
    const tab = ensureTabs(game).find((candidate) => candidate.id === server.environment);
    if (!tab) return { missing: true };

    const version = typeof sent.version === "number" ? sent.version : 0;
    let gameReports = reports.get(game.id);
    if (!gameReports) reports.set(game.id, gameReports = new Map());
    gameReports.set(`${server.environment}/${server.jobId}`, { version, problems: readProblems(sent.problems) });

    const answer: Record<string, unknown> = { version: tab.live_version };
    if (tab.live_version !== 0 && version !== tab.live_version) answer.rows = liveRowsFor(tab);

    const request = defaults.get(`${game.id}/${tab.id}`);
    if (request && request.at === null) {
      const now = Date.now();
      if (sent.defaults !== undefined) {
        // (Luau's empty table arrives as an object)
        const list = Array.isArray(sent.defaults) ? sent.defaults.map((row: unknown) => ({ client: false, comment: "", ...(row as object) })) : [];
        const checked = checkRows(list);
        if ("rows" in checked) {
          request.rows = checked.rows;
          request.at = now;
        } else context.log.warn(`${game.name}: the game's values cannot be used (${checked.problem}${checked.key ? `: ${checked.key}` : ""})`);
      } else if (now - request.askedFor < DEFAULTS_WAIT && now - request.askedAt >= DEFAULTS_ASK_AGAIN) {
        // one server at a time: the values can be large
        request.askedAt = now;
        answer.wantDefaults = true;
      }
    }
    return answer;
  };

  // servers that are gone
  context.every(60, () => {
    for (const [gameId, gameReports] of reports) {
      const alive = new Set(context.servers(gameId).map((server) => `${server.environment}/${server.jobId}`));
      for (const name of gameReports.keys()) if (!alive.has(name)) gameReports.delete(name);
      if (gameReports.size === 0) reports.delete(gameId);
    }
    for (const [key, request] of defaults) if (Date.now() - request.askedFor > 3_600_000) defaults.delete(key);
  });

  return {
    panel: [
      {
        method: "GET",
        path: "tabs",
        ai: "The config tabs: saved and live revisions, live servers, and rows the game could not use",
        handle: ({ game }: PanelRequest) => ({ tabs: ensureTabs(game).map(describe) }),
      },
      { method: "POST", path: "tabs", handle: createTab },
      {
        method: "GET",
        path: "tabs/:tab",
        ai: "One tab with its saved rows and its live rows",
        handle: ({ game, params }: PanelRequest) => contentOf(game, params.tab!),
      },
      { method: "PATCH", path: "tabs/:tab", handle: changeTab },
      { method: "DELETE", path: "tabs/:tab", handle: deleteTab },
      {
        method: "PUT",
        path: "tabs/:tab",
        maxBody: MAX_ROWS_BYTES + 100_000,
        ai: "Saves all rows of a tab as a new revision. Use the config_change tool instead: it only touches the rows you name",
        handle: save,
      },
      {
        method: "POST",
        path: "tabs/:tab/publish",
        ai: "Publishes a saved revision. Use the config_publish tool instead",
        handle: publishRevision,
      },
      { method: "GET", path: "tabs/:tab/revisions", ai: "The saved revisions of a tab: who saved what and when", handle: listRevisions },
      {
        method: "GET",
        path: "tabs/:tab/revisions/:revision",
        ai: "The rows of one saved revision",
        handle: ({ game, params }: PanelRequest) => ({ rows: rowsOf(findTab(game, params.tab!), Number(params.revision)) }),
      },
      { method: "GET", path: "tabs/:tab/defaults", handle: ({ game, params }: PanelRequest) => defaultsOf(game, findTab(game, params.tab!).id) },
      { method: "POST", path: "tabs/:tab/defaults", handle: askForDefaults },
    ],
    sync,
    onGameDelete(gameId: string): void {
      db.run("DELETE FROM tabs WHERE game = ?", gameId);
      reports.delete(gameId);
      for (const map of [published, defaults]) for (const key of map.keys()) if (key.startsWith(`${gameId}/`)) map.delete(key);
    },
  } satisfies ReturnType<DenebModule["setup"]>;
}

export default { migrations: MIGRATIONS, setup } satisfies DenebModule;

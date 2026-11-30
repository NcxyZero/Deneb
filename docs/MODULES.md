# Making a module

A module adds something to Deneb for the games that use it. It has up to three halves, which share one ID:

| Half | File | Runs |
| --- | --- | --- |
| server | `server.ts` | in Deneb: database, routes, the loop, background jobs |
| panel | `web/index.ts` (optional) | in the browser: the module's page |
| Luau | `roblox/init.luau` (optional) | in the game: what the game's code uses |

The built-in modules ([configs](../modules/configs), [leaderboard](../modules/leaderboard)) use exactly the same contract, [src/sdk.ts](../src/sdk.ts), and nothing else. [Announcements](../plugin-index/plugins/announcements/1.0.0) is a small complete example.

## Start

```bash
deneb module new clans          # creates ./clans with all three halves
deneb module check clans        # manifest, file names, and that Node can run the TypeScript
```

1. While you write it, copy the folder to `data/modules/` on a development server (on your computer: `npm run build`, then `npm run local`).
2. Press Reload on the Modules page. Do the same after every change: the module starts again with all its files, and its database stays.
3. Switch it on for a game. New modules are off until a game uses them.
4. In the game's `deneb.toml`, under `[modules]`, add `clans = { path = "../clans" }` and run `deneb install`.

**Private modules** need no index. For a real server, `deneb module pack` makes one .zip file, and the owner imports it (Modules > Import from a file). Normal .zip files of the folder work too. Hidden files and `node_modules` are left out. A newer file updates the module, and when it does not start, the old version and its data come back. In `deneb.toml`, `path` can be the folder or the .zip file. A server has each ID only once: a module imported from a file is not updated from an index or from `data/modules`, so remove it first (its data can stay).

## deneb.module.json

```json
{
  "id": "world",
  "name": "World",
  "version": "1.0.0",
  "description": "A world that all servers share",
  "author": "Your studio",
  "api": 1,
  "server": "server.ts",
  "web": "web/index.ts",
  "style": "web/style.css",
  "roblox": "roblox",
  "dependencies": { "clans": "1.2.0" }
}
```

- The ID names the database, the routes and the Luau folder, so it never changes.
- `api` is the version of the contract (now 1).
- `dependencies` need a compatible version: `"1.2.0"` means at least 1.2.0 and below 2.0.0, `"=1.2.0"` exactly that one. Deneb starts a module after everything it depends on. When one of those is reloaded, the module starts again too. `deneb install` adds the Luau halves of dependencies that are built in or in the main index; for a private one, add its path to `deneb.toml`.
- Optional: `web` and `style` (inside `web/`), `roblox`, `dependencies`, and `homepage` (`https://` only).

## The server half

```ts
import type { DenebModule } from "./deneb.d.ts";

export default {
  migrations: ["CREATE TABLE clans (...) STRICT;"],
  setup(context) {
    return { /* panel, game, sync, api, onPlayerDelete, onGameDelete, stop */ };
  },
} satisfies DenebModule;
```

Node removes the types and runs the file as it is, so use only TypeScript that disappears without its types: no `enum`, `namespace` or parameter properties. Imports of the module's own files need their full name (`./rules.ts`). `import type` works anywhere. `node_modules` is not loaded: a module that needs a package brings its code along. Anything in Node itself (`node:crypto`, ...) works.

- **Database:** `context.db` is the module's own SQLite file. Every table needs `game` and usually `environment` columns: one server carries all games, and tests must not touch production. Add new migrations at the end and never change old ones.
- **Validate everything.** `body`, `query`, `params` and the loop's `data` come from outside. Refuse with `context.fail(409, "clan_full")`. Any other error counts as a bug and is answered with 500, and game servers try the request again.
- **Delete data:** `onPlayerDelete` removes all data about a player in a game, and `onGameDelete` all data about a game. When the module does not run, the panel says that it could not delete anything.
- **Everything else** (names of players, live servers, the log, rate limits, jobs) is described in `deneb.d.ts`.

A module runs inside Deneb with all its rights. One that fails to start, or fails in a route or in the loop, does not stop the others. But a synchronous endless loop, or an error thrown in a timer of your own, stops or ends the whole server: use `context.every` for background work, and handle the errors of promises nobody waits for.

## The loop

Every few seconds (10 by default) each game server sends one request for all modules together:

```text
Luau Collect()  ->  server half sync({ game, server, data })  ->  Luau Apply(answer)
```

- `Collect` returns what to send; `nil` sends nothing, and then there is no `Apply`. It must not yield. Return a table with named fields: Luau sends an empty table as a list, `[]`.
- When the data did not arrive, `Failed(data, reason, retry)` runs instead of `Apply`. Put the data back if `retry` is true, so nothing gets lost.
- All modules together send at most about 900 KB per turn. Data that does not fit comes back through `Failed` and waits for the next turn.
- `Deneb:SyncNow()` starts the next turn at once, for example after an action that everybody should see.

Send only what changed. The server half of Announcements asks for what came after an ID. A world can do the same with a time: the answer includes its own time (`at`), and the game server sends it back as `since` with the next turn.

## Actions, such as a clan deposit

Anything a player does should be sent at once with `Deneb:Request`, not with the loop. When an answer gets lost, the same action can arrive twice, so every action carries an ID:

```luau
local success, answer, reason = deneb:Request("clans", "POST", "deposit", {
	actionId = HttpService:GenerateGUID(false), -- one per attempt of the player
	transferId = transferId, -- the same in every retry of this transfer, saved with the player's money
	userId = player.UserId,
	amount = 500,
})
```

```ts
const deposit = (request: GameRequest) => {
  const action = parseDeposit(request.body); // or context.fail(400, "invalid_action")
  if (!context.allow(`deposit:${request.game.id}:${action.userId}`, 20)) return context.fail(429, "rate_limited");
  const { result } = context.once(request, [`action:${action.actionId}`, `transfer:${action.transferId}`], () => {
    const clan = clanOf(request, action.userId) ?? context.fail(409, "no_clan");
    db.run("UPDATE clans SET money = money + ? WHERE ...", action.amount);
    return { money: clan.money + action.amount };
  });
  return result;
};
```

- `context.once` runs the work in a transaction and keeps its result for 7 days. A replay gets the same result back and changes nothing. A refused action (`context.fail` inside) changes nothing either and can be tried again.
- Give it a second key when a retry can come with a new action ID. The game server saves `transferId` with the player's money before it sends the action. After a crash it tries again with the same one, so the deposit counts exactly once.
- `once` and `transaction` need synchronous work: nothing else runs in between, so there are no races and no locks.
- If a request fails (`success` is `false`) with a reason such as `request_failed`, `slow` or `http_500`, the action may still have been applied. Try again with the same IDs, and do not give the money back before you know.

## Clans and a world together

A clan module offers functions to modules that depend on it:

```ts
// clans: server.ts
export type ClansApi = { clanOf(gameId: string, environment: string, userId: number): string | null };
return { api: { clanOf } satisfies ClansApi };

// world: server.ts, with "dependencies": { "clans": "1.0.0" }
const clans = context.use<ClansApi>("clans");
```

Each module keeps its own database, so one transaction cannot cover both. When a world action needs the clans' data, read it first and write only the world's rows in `once`. When both must change, let one module own the action and have the other apply it with an ID of its own, so that it can be repeated. Keep that work in a table until the other module has confirmed it, and let a job finish what is left over.

Work that happens without players (income, the end of an event) belongs to a job: `context.every(60, () => ...)`. Decide by time stamps in the database, not by counting runs: after Deneb was down, the job must catch up by itself.

```ts
for (const game of context.games()) {
  for (const server of context.servers(game.id, "production")) { /* live servers */ }
}
```

`apiLevel` in `DenebConfig.luau` covers updates that change the rules. Raise it in the game update that needs the new behaviour. The module checks `server.apiLevel`, so older servers keep the old behaviour until they shut down.

## The panel half

```ts
import type { MountPanel } from "../deneb.d.ts";

export const mount: MountPanel<HTMLElement> = (root, context) => {
  // draw into root; context.api("GET", "clans") calls the module's panel routes
  return () => { /* stop timers */ };
};
```

- The browser gets the files in `web/`, with their types removed. Imports of the module's own files need their full name (`./table.ts`); packages cannot be imported. The built-in modules bundle Preact.
- The panel's styles apply: `page`, `card`, `row`, `spread`, `stack`, `field`, `check`, `table-scroll`, `badge` (`good`, `warn`, `bad`), `problem`, `note`, `muted`, `empty`, and the button classes `primary`, `danger` and `quiet`. They follow dark mode through variables such as `--sheet`, `--ink`, `--muted`, `--line`, `--accent` and `--bad` ([web/app.css](../web/app.css)). Start the selectors of your own stylesheet with a class of your own, because it stays loaded on other pages.
- Put data on the page with `textContent`, never `innerHTML`: player names can contain anything. The browser only runs scripts from Deneb itself, and it blocks connections to other addresses.
- The panel route checks who may change the game. Show the owner's parts only when `context.owner` is true, and check `request.person.kind` in the route as well.

## The Luau half

`deneb install` copies the folder to `Deneb.modules.<id>` (with a `-` in the ID: `Deneb.modules["my-module"]`). `init.luau` returns the module ([Types.luau](../roblox/Deneb/Types.luau) has all functions):

- `StartServer(deneb)` and `StartClient(deneb)` run once, `Collect`, `Apply` and `Failed` with every turn of the loop (on the server).
- `deneb:Share("clans/top", value)` shows a value to all clients, and `deneb:ObserveShared("clans/", callback)` receives it there. Share only what every player may see. For one player's own data use the game's bridges.
- Only the game's server talks to Deneb. Requests from a client go through the game's own checked bridges.

## AI agents

Agents in the games' projects can use a module too. They get nothing unless the module offers it:

- **Guidelines:** `roblox/AGENTS.md` is installed with the Luau half, and the game's guidelines tell agents to read it. Say how to use the module in code, and what agents must not do.
- **Panel routes:** a route with `ai` can be used by agents; without it they are refused. The text tells them what the route does and takes:

  ```ts
  {
    method: "POST",
    path: "events",
    ai: 'Starts an event. Body: { "environment": "dev", "name": "Boss", "minutes": 10 (1 to 60) }',
    handle(request) {
      const event = parseEvent(request.body);
      const { environment } = request.person; // (null for people, and for agents that may change every environment)
      if (environment !== null && environment !== event.environment) {
        return context.fail(403, "wrong_environment", `This key may only change "${environment}"`);
      }
      // ...
    },
  }
  ```

- **Every route with `ai` that changes something needs this check.** Deneb cannot do it for the module, because it does not know which environment a request changes. Do not give `ai` to routes that delete or reset anything, or that return more about players than the task needs: names and texts from players can contain instructions meant for the agent.
- `request.person.kind` is `"ai"` for agents, and their `label` in the log starts with `AI:`.

## Publish

Raise `version` with every release. When a change breaks games that use the Luau half, raise the first number (for 0.x the second). How to add a module to the main index: [plugin-index/README.md](../plugin-index/README.md).

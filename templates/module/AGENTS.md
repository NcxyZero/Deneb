# AGENTS.md

This folder is a module for [Deneb](https://github.com/NcxyZero/Deneb). Read the [module guide](https://github.com/NcxyZero/Deneb/blob/main/docs/MODULES.md) before you change it. `deneb.d.ts` is the exact contract: when the two differ, `deneb.d.ts` counts. Never edit `deneb.d.ts`.

## Rules

- The module runs inside Deneb with all its rights, next to every game's keys and data. Use only `context` and Node's own modules, with no packages. Do not read or write files, start programs or use the network unless the user asks for exactly that. Never log or return secrets.
- Use only TypeScript that disappears without its types: no `enum`, `namespace` or parameter properties. Import the module's own files with their full name (`./rules.ts`).
- Every table has `game` and `environment` columns, and every query filters by both. Never change a migration that has been used on any server: add a new one at the end.
- Treat `body`, `query`, `params` and the loop's `data` as untrusted: check types, ranges, lengths and who may do it. Always pass values to SQL as parameters.
- Refuse bad requests with `context.fail`. Any other error is a bug, and game servers try the request again.
- Every action that changes something runs in `context.once`, with an ID that stays the same in all retries. The work in it is synchronous.
- `onPlayerDelete` removes everything about a player, and `onGameDelete` everything about a game. Update both whenever you add a table.
- Use `context.every` for background work, never timers of your own. Decide by time stamps in the database, so the work catches up after Deneb was down.
- In the panel, show data with `textContent`, never `innerHTML`. A button that is hidden protects nothing: the route must check `request.person` too.
- Only give a route `ai` when AI agents need it. The text says what the route does and takes. A route that changes something must refuse an agent that may not change that environment (`request.person.environment`). Never give `ai` to routes that delete or reset things, or that return personal data the agent does not need.
- In Luau, only the server talks to Deneb. Share only what every player may see, keep `Collect` from yielding, and put the data back in `Failed` when `retry` is true.
- `roblox/AGENTS.md` explains to AI agents in games how to use this module. Create it and keep it up to date: it is installed into the games.

## Check your work

1. Run `deneb module check` in this folder.
2. Raise `version` in `deneb.module.json`: the first number when games that use the Luau half have to change (for 0.x the second).
3. Try it on a development server, never in production: import the file from `deneb module pack` or copy the folder to `data/modules/`, and switch the module on for a test game. Try every action twice with the same ID, and with wrong input.
4. Say in your report what you tested and what you did not.

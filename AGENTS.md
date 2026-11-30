# AGENTS.md

Guidelines for AI agents that work **on Deneb itself** (this repository). Games that use Deneb get other ones: [roblox/Deneb/AGENTS.md](roblox/Deneb/AGENTS.md), installed by `deneb init`. Follow this file from the first message. If something is unclear, ask. If you cannot ask, do the clear part and list the open questions in your report.

Deneb is a self-hosted live backend for Roblox games: a Node.js server with a panel, modules, a Luau package and the `deneb` tool. [README.md](README.md) has the overview and the map of the folders.

## Before you start

1. Run `git status --short` and keep all changes that are not yours.
2. **`data/` is the user's real data** (keys, configs, the master key), and their Deneb may be running on it. Never read, change, copy or delete it, and never stop a Deneb you did not start. Start your own with `DENEB_DATA` in a temporary folder and another port. The tests do that by themselves.
3. `npm run build` replaces files of a Deneb that runs from this checkout. If one is running, build and try things in a copy outside the repository. Then tell the user to stop Deneb, build and start it again.
4. Never commit, push, tag, release, deploy, or connect to a real Deneb unless the user asks for it.
5. Never create test or debug files in the repository, other than tests in `test/`. Never print or store keys, passwords or setup codes.

## Rules

- Everything is TypeScript with strict types, and Node runs the sources without building them. So use only syntax that disappears without its types (no `enum`, `namespace` or parameter properties), and import files with their `.ts` ending. Never turn off a type check to get rid of an error.
- The server has **no run-time dependencies**: use Node's own modules. Ask before you add a package, also for development.
- Code, comments, logs, commit messages and documentation are in English. The panel shows every text in both languages: `t("po polsku", "in English")`. Talk to people in their language.
- Comments explain why, not what the code already says. Match the style around your change: two spaces in TypeScript, tabs in Luau.
- Change only what the task needs, and update the documentation and tests in the same change.

## What must stay true

Security:

- Modules and indexes are trusted with everything, so their checks stay strict: hashes of all files, safe paths, the signatures of custom indexes, and the owner's password for an import from a file. Adding an index stays impossible in the panel. Custom indexes stay demanding on purpose ([docs/CUSTOM_INDEX.md](docs/CUSTOM_INDEX.md)); private modules stay easy (a folder or a .zip file).
- Keys are stored only encrypted and as digests. They never appear in logs, addresses, errors or command line arguments. Every person, game, developer and AI agent has a key of their own. Deleting a key ends all its access at once: check permissions **again after reading a request's body**.
- Deny by default. An access key opens one game, and everything about keys, modules and the server is for the owner. A server key only works on `/v1`, and only in its environment. AI agents reach only `/api/agent` and panel routes with `ai`, and routes that change something check `person.environment`.
- Everything that decides by a path uses the decoded parts from `splitPath`, as the router does, and never the raw text of the address.
- Keys and passwords only travel over HTTPS (or on this computer). Requests that change something in the panel need the header `X-Deneb-Panel`. The IP list covers everything except `/health` and `/v1`, and a mistake in it must stop the start.
- Nothing from a request, a game server or a file counts as valid before it is checked. SQL gets values only as parameters, and pages show them as text.

Data:

- Migrations in `src/server/store.ts` and in the modules run on real data: only ever add to the end, and never change one that has run anywhere. SQLite checks foreign keys while a migration runs, so dropping a table that others refer to also deletes their rows. Test every migration on a database of the version before it.
- Saving a config changes nothing in the game; only publishing does. Nothing overwrites somebody else's change without asking. Every publish gets a higher version, also when it goes back to an older revision.
- A failing module never stops the others. A failed update brings back the old version and its data.
- A failed certificate renewal keeps the current certificate. Port 80 may belong to another program: with `DENEB_HTTP_ALWAYS=0` it is open only during a check.
- Game servers must keep working while Deneb is down or restarts, and games with an older package must keep working with a newer server.

Compatibility:

- `src/sdk.ts` is the contract with modules that other people wrote. Add optional things only; anything else needs a new `MODULE_API`.
- Published versions in `plugin-index/` never change. After adding one, run `npm run index:build`.
- Every game replaces its package with `deneb install`. Files that belong to the game's developers (`DenebConfig.luau`, the controllers, and other people's parts of `AGENTS.md` and `.mcp.json`) are never overwritten.
- Raise a built-in module's version whenever its Luau half changes after a release.

## Check your work

```bash
npm run check        # types of the server, tool, tests and panel
npm test             # starts real servers; needs openssl, and Lune for the Luau test (rokit install)
npm run index:check
stylua --check roblox modules templates plugin-index test/luau
```

- Run `selene <file>` for each Luau file you changed.
- For the panel, also build a copy (see above) and use the changed parts in a real browser, in both languages. Types and API tests miss many of its mistakes: the panel and every module are separate bundles, for example, so `instanceof` does not work between them.
- For changes of security, data or the contract, add a test that fails without your change.
- Read the whole output. Report what you ran, what failed, and what you could not test (Roblox Studio, Linux, Docker, the real Let's Encrypt, GitHub Actions). Never claim more than you checked.

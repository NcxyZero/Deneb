# Deneb

A self-hosted, modular live backend for Roblox games. Change a config in a spreadsheet in your browser, publish it, and the running servers have it with their next loop, without a restart. Leaderboards are built in, and your own modules (clans, a world, events, ...) plug into the same server, panel and Luau package.

The guide: [docs/GUIDE.md](docs/GUIDE.md)

- **Configs**: tabs at the bottom as in Google Sheets (config dev, config production, ...). *Save* keeps a version and changes nothing in the game. *Publish* sends it with the next loop. Merge or overwrite tabs, go back to any version, and work with others: simultaneous changes are joined, real conflicts are asked about.
- **Leaderboards** for any number, per environment, with hiding and resetting.
- **Modules** with their own database, panel page, routes and Luau half, loaded without a restart. Private ones are imported from a .zip file or put into a folder; others come from the [plugin index](plugin-index/README.md).
- **A key for everybody**: every person, game, developer and AI agent has a long key (512 random bits) of its own, stored encrypted (AES-256-GCM), that can be revoked alone and at once. A person's key opens exactly one game. A sync key can be limited to one environment, so a developer's key for Studio does nothing in production.
- **AI agents**: `deneb init` adds an MCP server and guidelines. An agent's own key changes only dev by default, and an agent never overwrites or publishes other people's changes along with its own.
- **Access only from chosen IP addresses**, if you want, for the panel and AI agents.
- **HTTPS by itself**: a Let's Encrypt certificate for the server's IP address (about 6 days, renewed automatically), for your domain, or your own certificate, all without a restart.
- **`deneb init`**: like Wally, adds the Luau package to a game's project. It knows Altair and Vega projects.

Deneb needs Node.js 22.18 or newer and nothing else: no database server, and no packages at run time. It uses Node's built-in SQLite, which Node still marks as experimental (it prints a warning when Deneb starts).

## Start the server

On a Linux server with systemd (the first run creates the settings, the second installs Deneb):

```bash
git clone https://github.com/NcxyZero/Deneb.git && cd Deneb
sudo bash deploy/install.sh
sudo nano /etc/deneb/deneb.env    # set DENEB_ADDRESSES to the server's public IP address
sudo bash deploy/install.sh
sudo journalctl -u deneb          # shows the setup code
```

Let's Encrypt checks the address on port 80, so ports 80 and 8443 (HTTPS) must be reachable from the internet. Deneb takes port 80 only during a check, so it can share it with programs such as acme.sh. With Docker, use `docker compose up -d --build` ([compose.yaml](compose.yaml)). Behind Caddy or another proxy, see [deploy/Caddyfile.example](deploy/Caddyfile.example). On your own computer:

```bash
npm ci && npm run build
npm run local        # http://127.0.0.1:8080, only for this computer (also for tests in Roblox Studio)
```

Open the panel, enter the setup code, choose a password, and add a game.

## Add it to a game

Install the tool with [Rokit](https://github.com/rojo-rbx/rokit) (`rokit add NcxyZero/Deneb deneb`), or build it yourself with `npm run build:exe` (`dist/bin/deneb.exe`). In the game's project:

```bash
deneb init
```

This creates `deneb.toml` and `deneb.lock`, installs the Luau package with the configs and leaderboard modules, and adds starter files that start it (Altair and Vega; in other projects you start it yourself). For AI agents it adds `deneb` to `.mcp.json` and a section to `AGENTS.md`, and keeps everything else in those files (`--no-ai` leaves this out). To connect an agent, create an AI key in the panel and run `deneb login <address>` in the project. Then set the address and your place IDs in `DenebConfig.luau`, add the server key as the experience secret `deneb_key`, and allow HTTP requests.

```luau
local Configs = require(ReplicatedStorage.util.Deneb.modules.configs)
local Leaderboard = require(ReplicatedStorage.util.Deneb.modules.leaderboard)

-- rows such as "GameConfig.game.maxPile" change this table in place, in running servers
Configs:Bind("GameConfig", require(ReplicatedStorage.shared.config.GameConfig))
Configs:Observe("event.multiplier", 1, function(multiplier: number): () end)

Leaderboard:Set(player, "cash", 1200)
Leaderboard:ObserveTop("cash", function(entries): () end)
```

Rows marked for clients reach every player's client; all others stay on the servers. A row of the wrong type is never given to the game's code: it is reported in the panel. A copy in a DataStore covers servers that start while Deneb is down.

## Documentation

- [docs/GUIDE.md](docs/GUIDE.md): the guide: server, certificates, keys, configs, games, backups
- [docs/MODULES.md](docs/MODULES.md): how to make a module, with the patterns of a clan or world module
- [plugin-index/README.md](plugin-index/README.md): the main index and how to publish a module
- [docs/CUSTOM_INDEX.md](docs/CUSTOM_INDEX.md): an index of your own (signatures, key holders, expiry dates)
- For AI agents: [AGENTS.md](AGENTS.md) (work on Deneb), [roblox/Deneb/AGENTS.md](roblox/Deneb/AGENTS.md) (in games), [templates/module/AGENTS.md](templates/module/AGENTS.md) (in modules)

## Work on Deneb

```bash
npm ci
npm run check     # types
npm test          # starts real servers; the Luau test needs Lune (rokit install)
npm run dev       # build and start
npm run deneb -- help
```

| Path | What it is |
| --- | --- |
| `src/sdk.ts` | the contract between Deneb and modules |
| `src/server/` | the server: keys and sessions, the loop, modules, certificates (`tls/`) |
| `src/registry/` | module manifests, versions, and the plugin indexes with their signatures |
| `src/cli/` | the `deneb` tool |
| `web/` | the panel; the modules' pages are in `modules/*/web/` |
| `modules/` | the built-in modules, in the same form as any other |
| `roblox/` | the Luau package and the starter files of `deneb init` |
| `templates/module/` | what `deneb module new` starts with |
| `plugin-index/` | the main plugin index, ready to become its own repository |
| `deploy/`, `Dockerfile`, `compose.yaml` | running it on a server |

To release, set the version in `package.json` and push a tag such as `v0.1.0`: the release workflow builds the tool for Windows, Linux and macOS. Raise a built-in module's version when its Luau half changes.

[MIT License](LICENSE)

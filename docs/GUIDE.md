# Deneb guide

- [How it works](#how-it-works)
- [Server](#server)
- [Address and certificate](#address-and-certificate)
- [Keys and access](#keys-and-access)
- [Access only from chosen IP addresses](#access-only-from-chosen-ip-addresses)
- [Connect a game](#connect-a-game)
- [Test in Roblox Studio](#test-in-roblox-studio)
- [AI](#ai)
- [Configs](#configs)
- [Leaderboard](#leaderboard)
- [Modules](#modules)
- [Backups and failures](#backups-and-failures)

## How it works

Every 10 seconds, each game server sends Deneb one request (`POST /v1/sync`): the loop. Every module adds its data to it and gets an answer, such as the rankings or a new version of the config. So a published config reaches the running servers with their next loop at the latest, without restarting the game.

Deneb is one Node.js process. It keeps its data in SQLite files and needs no separate database.

## Server

You need Linux with systemd, and Node.js 22.18 or newer.

```bash
git clone https://github.com/NcxyZero/Deneb.git && cd Deneb
sudo bash deploy/install.sh          # the first run only creates /etc/deneb/deneb.env
sudo nano /etc/deneb/deneb.env       # put the public IP address in DENEB_ADDRESSES (remove the # at the start of the line)
sudo bash deploy/install.sh          # builds and starts Deneb
sudo ufw allow 8443/tcp && sudo ufw allow 80/tcp
sudo journalctl -u deneb             # shows the setup code
```

Open `https://<IP>:8443`, enter the setup code and set the owner's password. Until there is an owner, the code changes with every start.

- **Update:** `git pull`, then `sudo bash deploy/install.sh`. If the new version does not start, the previous one comes back. Data and settings stay.
- **Settings:** all of them are described in [.env.example](../.env.example). After a change: `sudo systemctl restart deneb`.
- **Forgotten owner's password** (keys, games and configs stay; the next start prints a new setup code):

  ```bash
  sudo systemctl stop deneb
  sudo -u deneb env DENEB_DATA=/var/lib/deneb node /opt/deneb/current/server/main.js reset-owner
  sudo systemctl start deneb && sudo journalctl -u deneb -n 20
  ```

  If the master key is in `DENEB_MASTER_KEY`, add it to `env` in this command.

### On your own computer (Windows, PowerShell)

For tests and for writing modules. The panel runs at `http://127.0.0.1:8080`, and the setup code appears in the console:

```powershell
npm ci
npm run build
npm run local
```

Use `npm run local` here, not `npm start`. `npm start` is for a server: it turns on HTTPS, and Studio refuses the stand-in (self-signed) certificate.

If the browser shows `SSL_ERROR_RX_RECORD_TOO_LONG` or `ERR_SSL_PROTOCOL_ERROR`, it opened the address with `https://`. Type the whole address, `http://127.0.0.1:8080`, including `http://`. For the name `localhost`, a browser may switch to `https://` by itself, for example because of another program that was used on this computer.

After getting a new version, stop Deneb (Ctrl+C), run `npm ci` and then `npm run build`, and start it again (`npm run local`). Deneb updates the database of the previous version by itself, after copying it to `data/backups`.

A game in Studio on the same computer can use `host = "http://localhost:8080"`. This only works in Studio, because a published game only accepts HTTPS.

### On the same server as another program

The default settings of `install.sh` stay out of the way of other programs:

- Deneb uses port 8443, not 443, which a web server such as Caddy usually takes.
- It opens port 80 only for a few seconds, while Let's Encrypt checks the address (`DENEB_HTTP_ALWAYS=0`). So `acme.sh` in standalone mode can keep renewing its own certificate. If both need the port at the same moment, one of them tries again later.
- If port 80 is **always** taken, Deneb cannot get a certificate and says so in the panel. In that case, run it behind a proxy ([deploy/Caddyfile.example](../deploy/Caddyfile.example)).

Do not use `compose.yaml` there: Docker holds port 80 all the time.

## Address and certificate

Panel → **Addresses and certificates**.

| Kind | Valid for | Renewal |
| --- | --- | --- |
| IP address | about 6 days; Let's Encrypt issues no longer ones for IP addresses | automatic, after half of that time |
| domain | as long as Let's Encrypt allows (now about 90 days) | automatic, after two thirds of that time |
| your own certificate | as the file says | paste a new one into the panel |

A new certificate works at once, without a restart. If a renewal fails, Deneb keeps the old certificate and tries again (after 5 min, 30 min, 1 h, 3 h, then every 6 h). The panel shows the reason. Until there is a certificate, Deneb uses a stand-in (self-signed) one: browsers warn about it, and Roblox refuses it.

**From an IP address to a domain without downtime:**

1. Point the domain's A (or AAAA) record at this server.
2. Add the domain in the panel and wait until it is "active". The IP address keeps working, because Deneb can have several addresses at once.
3. Change `host` in `DenebConfig.luau` to the domain, add a secret for the new domain (see [Connect a game](#connect-a-game)) and publish the game.
4. When the panel (**Game and connection**) no longer shows servers with the old version of the game, remove the IP address.

## Keys and access

**Every person, game and AI agent has a key of its own.** So you can take one away while the others keep working. It is all in the panel: choose the game → **Game and connection**. Only the owner manages keys.

| Key | For | What it opens |
| --- | --- | --- |
| `dnb_access_…` | a person | the panel, **for this one game only** |
| `dnb_ai_…` | an AI agent | reads this game's configs and changes them only in the chosen environment (`dev` by default); no panel |
| `dnb_server_…` (sync) | a game server or Studio | the connection between the game and Deneb, in every environment or in only one |

### Give somebody access to one game

1. **Add a person** → enter their name → **Create the key**.
2. Send them the panel's address and the key (privately, not in a shared channel).
3. They paste the key when they log in, and see only this game. They have no access to other games, keys, the server's modules or certificates. Somebody who needs several games gets a separate key for each of them.

The log shows the key's name next to every change, so each name can be used only once.

### Take access away

Click **Take access away** (or **Revoke**) next to the key. It works at once:

- the key stops working, and the person is logged out on every device,
- even a request that was still being sent is refused,
- all other keys keep working, and the changes this person saved stay.

When somebody leaves the team, revoke **all** of their keys in every game: the panel, sync (Studio) and AI keys. Anybody with access to the Creator Dashboard or the server may also have seen the published game's sync key, so replace that one too.

### Sync keys

- **The published game** has its key in the secret `deneb_key`. Do not give it to anybody for tests.
- **Every developer** gets a sync key of their own for Studio, set to **dev only**. Deneb refuses it in every other environment, so it can neither read production's configs nor change its rankings. It cannot delete players' data either. Only the list of players' names is shared by the whole game.
- The panel shows how many servers use each key now, and which key each server uses.
- **Replace a key without downtime:** create a new key, put it into the game's secret, wait until the old key shows 0 servers, and revoke the old one.

If your game still has a shared **Team** key (the first version created it), add a key for every person, and then revoke Team.

### How keys are protected

A key is 512 random bits. The database holds it encrypted (AES-256-GCM), and the master key is in a separate file, `master.key` (on a server: `/var/lib/deneb/master.key`). The owner can show a key again by entering their password. The log records who did that, and when.

## Access only from chosen IP addresses

In `.env` (on a server: `/etc/deneb/deneb.env`):

```ini
DENEB_ONLY_ALLOWED_IPS=1
DENEB_ALLOWED_IPS=203.0.113.10, 198.51.100.0/24
```

`1` turns the list on, and `0` turns it off (the list itself can stay). Restart Deneb after a change. The panel's **Account** page shows your IP address and whether the list is on.

- The list is for **the panel and AI agents**. Game servers always work, because Roblox connects from many changing addresses. Their keys protect them.
- **Be careful with changing IP addresses.** If your home address changes, you lose access to the panel until you correct the list on the server (over SSH). A fixed IP address or a VPN is the easiest.
- An empty or wrong list stops Deneb from starting, so a mistake never lets everybody in without you noticing.
- `127.0.0.1` is not allowed by default. Add it if you open the panel through an SSH tunnel or on the same computer. **Do not add it behind a proxy that does not send `X-Forwarded-For`**: that would let everybody in (Caddy sends it).
- With Docker, you may see an internal Docker address instead of the users' addresses. Do not add it, because it stands for everybody.

## Connect a game

1. Install the tool with Rokit (`rokit add NcxyZero/Deneb deneb`), or build it in the Deneb repository with `npm ci && npm run build:exe` (this creates `dist/bin/deneb.exe`).
2. Run `deneb init` in the game's folder. It recognizes Altair and Vega projects and creates:
   - `deneb.toml` with the game's modules, and `deneb.lock` with their exact versions (commit both),
   - the Luau package (`src/util/Deneb` or `src/shared/modules/Deneb`). `deneb install` replaces its files, so keep your own code somewhere else,
   - `DenebConfig.luau`, `DenebController.luau` and `DenebClient.luau`. These files are yours, and later installs leave them alone,
   - an entry in `.mcp.json` and a section in `AGENTS.md` for AI agents (to leave them out: `deneb init --no-ai`). Everything else in these files stays as it is.
3. In `DenebConfig.luau`, set `host` (such as `"https://1.2.3.4:8443"`) and your place IDs. A place that is not listed uses the `dev` environment, so only the places you enter there use production's data.
4. Creator Dashboard → Secrets: add `deneb_key` with the game's sync key. As the domain, enter the address from `host` without `https://` and the port. For tests in Studio, every developer uses a key of **their own** (see below).
5. Turn on Allow HTTP Requests (Studio: File → Experience Settings → Security).

After changing `deneb.toml`, run `deneb install`. `deneb update` takes newer compatible versions, and `deneb search` looks for modules in the index. Package files that were changed by hand stop the installation and are kept, unless you add `--force`.

## Test in Roblox Studio

1. In the panel, create a sync key for **dev only**, for example "John, Studio".
2. In `DenebConfig.luau`, set `host` to `"http://localhost:8080"` (Deneb on this computer, started with `npm run local`) or to the server's `https://` address. A place that is not listed uses `dev`.
3. Open the game in Studio through Rojo. A test place saved to Roblox (File → Save to Roblox) is best, because Studio then has its settings.
4. **File → Experience Settings → Security**: turn on **Allow HTTP Requests**, and under **Local Secrets** add `deneb_key` with your own key. If Studio asks for a domain, enter the one from `host` (such as `localhost`), without the port. If Studio does not accept it, you can enter `*` (any domain) on your own computer, but never in the published game's secret.
5. Click **Play**. After a few seconds, the panel (**Game and connection**) shows a `dev` server with the name of your key.
6. Change a value in **config dev** **in the panel** (not in the game's files), confirm it and publish it. With the next loop at the latest (10 s by default), the game has the new value without a restart, and the panel shows **on servers: 1/1**.

| Message in the Output | What to do |
| --- | --- |
| `the secret "deneb_key" is missing` | add the Local Secret. Roblox's documentation does not say in which test modes Studio can read it, so try Team Test too |
| `HTTP requests are off` | turn on Allow HTTP Requests |
| `"host" in DenebConfig…` | enter the address. `http://` only works in Studio, with `localhost` or `127.0.0.1` |
| `https_required` | Deneb runs in HTTPS mode. For tests on this computer, stop it and start it with `npm run local` |
| `POST /v1/sync failed` or `request_failed` | Deneb is not running, the address is wrong, or the certificate is not trusted. Check that the address opens in a browser without a warning |
| `wrong_key` | the key is wrong or has been revoked |
| `wrong_environment` | the key only works in another environment, such as a dev key in a production place |
| `there is no config tab` | no tab has the same ID as `environment` |

## AI

`deneb init` prepares the project for AI agents (Claude Code, Cursor, Codex and others). In a project that already has Deneb, run `deneb install` and then `deneb ai setup`. This adds:

- **an MCP server** in `.mcp.json` (and in `.cursor/mcp.json`, if the project has a `.cursor` folder),
- **a section in `AGENTS.md`** (and in `CLAUDE.md`, if that file exists and does not point to `AGENTS.md`). `deneb install` keeps it up to date, but does not add it again if you delete it,
- **guidelines for AI agents** in the package: `AGENTS.md`, and one more for each module. Private modules can have their own in `roblox/AGENTS.md`.

### Connect an AI agent to a game

Everybody does this once for each game folder. `deneb` has to be in PATH (Rokit takes care of that):

1. Panel → Game and connection → **New AI key**, for example "John's Claude". Keep **dev only**.
2. In the game's folder, run the command from the panel in your **own** terminal, for example `deneb login https://1.2.3.4:8443`, and paste the key (it stays hidden).
3. Restart the AI tool and ask it, for example: "check Deneb's status and set event.multiplier to 2 in dev".

**Do not paste the key into a chat with an AI or into the game's files.** `deneb login` saves it in `~/.deneb`, outside the project. An agent that can use a terminal could still read that file. That is why it gets a limited key of its own, not yours. `deneb logout` removes the connection from this computer. To stop the key from working anywhere, revoke it in the panel.

Without MCP, an agent uses the terminal: `deneb ai` lists the tools, and `deneb ai status` runs one of them.

### What an AI agent can do

- It **reads** this game's configs in every tab, and the list of leaderboards. It cannot see keys, other games, the log or players' scores.
- It **changes and publishes** only in its key's environment. A person moves changes from dev to production in the panel. An AI key for every environment can publish in production too, so dev only is the better choice.
- It **never overwrites somebody else's change** to the same row. It also never publishes other people's unpublished changes along with its own. Those need a separate command with the exact version number, and the guidelines tell the agent to show the differences and get your approval first.
- The log shows it as **"AI: the key's name"**.

What the guidelines forbid is only an instruction, and an AI may not follow it. The real protection is what the key allows, because the server enforces that.

## Configs

### Tables from the game

```luau
-- in DenebController and DenebClient, before Deneb:Start
Configs:Bind("GameConfig", require(ReplicatedStorage.shared.config.GameConfig))
```

The row `GameConfig.game.maxPile` then changes `GameConfig.game.maxPile` **in that same table**, so code that reads from it sees the new value. When the row is deleted, the value from the code comes back. If your config module chooses between several tables, bind the one that `require` returns.

- **Copied values do not change**, such as `local MAX = GameConfig.game.maxPile` at the top of a file. Read the value where you use it, or use `Configs:Observe`.
- **Tables frozen with `table.freeze` cannot be changed.** The panel shows this as an error.
- **A value of the wrong type never reaches the game.** If the code has a number and the panel has a text, the game keeps its own value, and the row gets a red exclamation mark.
- **New entries work**, such as `LevelConfig.6.price`. A part of a key made only of digits is a number in Luau, unless the table has that key as a text.

Read values that belong to no table with `Configs:Get("event.multiplier", 1)`.

**You do not have to copy your configs by hand:** while at least one game server is running, click **Get from the game…**. You can also paste rows from Google Sheets: the key, the value and, if you want, a comment.

### The sheet

It works like Google Sheets: arrow keys, Shift and Ctrl to select, typing or Enter to edit, copy and paste between sheets, and Ctrl+Z. The bar at the top shows the whole value, which helps with lists and tables. The right-click menu inserts, duplicates and deletes rows.

Types: number, text, yes/no, color (`#ff8800`), Vector3 (`0, 5, 1.5`), Enum (`Enum.KeyCode.F`) and list/table (JSON). In a new row, Deneb recognizes the type by itself.

**The "Client" column:** checked rows are also sent to clients, so every player can see them. Do not check secrets, or chances that players should not know. Ordinary code in `ReplicatedStorage` is visible to every player anyway. Rows that are not checked stay on the game servers.

### Saving and publishing

The top of the page shows where a change is: **Unsaved → Saved → In the game**. Next to it, you see how many servers already have the published version (for example 3/4).

1. **Confirm changes** (Ctrl+S) shows what will change.
2. **Save** creates a new version. Nothing changes in the game.
3. **Save and publish** (or **Publish version N** later) sends it to the servers with their next loop.

**History** compares any of the last 200 versions, loads one into the sheet, or publishes it directly to go back to it.

If somebody else saves the same tab in the meantime, Deneb joins your changes. It only asks about rows that you both changed.

### Tabs

The tabs are at the bottom: **+** adds one (empty or as a copy), and the ▾ menu of the open tab has the other options. A tab's ID is the `environment` in `DenebConfig.luau`: `production` servers use the `production` tab.

**Merge or overwrite…** brings changes from another tab into the open one, for example from dev into production (open config production first):

- **Merge:** you choose single changes. Rows that only the open tab has stay, unless you choose to delete them.
- **Overwrite:** the open tab becomes the same as the other one.

The result is an unsaved change that you have to confirm, so merging alone changes nothing in the game. Deneb uses the saved version of the other tab.

## Leaderboard

```luau
Leaderboard:Set(player, "cash", cash) -- call it as often as you like: the newest score is sent, once per loop
Leaderboard:Watch("cash")             -- server: gets the top 100 and shows it to clients
Leaderboard:ObserveTop("cash", function(entries) end) -- server (after Watch) and client
local ok, place = Leaderboard:GetPlace(player.UserId, "cash") -- server, yields
```

A leaderboard appears with its first score. In the panel, you set whether higher or lower scores are better, and whether the newest or the best score counts. You can also hide a player, delete a score or reset the leaderboard. Every environment has its own leaderboards, so tests never reach production.

**Deleting a player's data** (for example, when Roblox asks for it): panel → Game and connection → **A player's data**, or `Deneb:DeletePlayer(userId)` on a game server. This deletes the data in all modules and shows which of them failed to delete it. It does not cover the game's own DataStores. Backups keep this data for another 14 days, and the player's ID stays in the log for a year.

## Modules

- **Private, from a file (such as clans or a world):** pack the module's folder into a .zip file (in Windows, or with `deneb module pack`), then use Modules → **Import from a file**. Deneb shows what is in the file and its SHA-256, and the owner's password confirms the import. A newer file updates the module. If it does not start, the previous version comes back with its data. Finally, turn the module on in the game's settings.
- **Private, from a folder:** put the folder into `data/modules` (on a server: `/var/lib/deneb/modules`), make sure that the user `deneb` can read it, and click **Reload**. This is handy while you write a module.
- **The Luau half of a private module** goes into `deneb.toml`: `clans = { path = "../deneb-clans" }` or `{ path = "../clans-1.0.0.zip" }`. Then run `deneb install`. Deneb never publishes private modules anywhere.
- **From the main index:** Modules → **Install**. Deneb checks the hash of every file. If an update does not start, the module's previous version and data come back.
- **Publishing in the main index:** with a pull request, as described in [plugin-index/README.md](../plugin-index/README.md).
- **An index of your own** is possible, but demanding on purpose. It needs several people with keys, and a signature at least every 14 days: [CUSTOM_INDEX.md](CUSTOM_INDEX.md). A private module needs no index: a .zip file or a folder is enough.

**A module runs with all of Deneb's rights and can read the keys and data of every game.** Only install modules you trust.

How to write a module: [MODULES.md](MODULES.md). To start: `deneb module new clans`.

## Backups and failures

- Once a day, Deneb copies all databases to `/var/lib/deneb/backups/<date>` and keeps the last 14 days. Before it updates a module from the index, it also copies that module's database. These copies (`before-update-…`) are not deleted automatically.
- **Copy `/var/lib/deneb/master.key` to a safe place outside the server, separate from the database backups.** Without it, the games' keys and the certificates cannot be recovered from a backup. Anybody who has both a database backup and this file can read every key.
- **Restoring:** stop Deneb and replace the files: `deneb.sqlite` in `/var/lib/deneb`, and the modules' databases in `/var/lib/deneb/db`. Delete those databases' `-wal` and `-shm` files next to them, make sure that the user `deneb` owns the files, and start Deneb.
- **While Deneb is down,** the game keeps its last config, and scores wait to be sent for as long as the game server runs. A new server takes the last published config from a copy in a DataStore (or the values from the code, if there is no copy). The copy is made within 20 s of publishing.
- **Logs:** `journalctl -u deneb -f`. They contain no keys or passwords, except for the setup code. In the game, look for messages that start with `[Deneb]`.

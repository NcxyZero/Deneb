# \_\_ID\_\_

A module for [Deneb](https://github.com/NcxyZero/Deneb).

- `server.ts`: the server half (routes, database, the game's loop)
- `web/index.ts`: its page in the panel
- `roblox/init.luau`: its Luau half; `deneb install` copies it into the game
- `deneb.d.ts`: Deneb's types, only for your editor

## Try it

1. Copy this folder to `data/modules/` on the Deneb server and press Reload on the Modules page.
2. Switch the module on for a game (the game's page, "Modules of this game").
3. In the game's `deneb.toml`, under `[modules]`: `__ID__ = { path = "<path to this folder>" }`, then run `deneb install`.

Check the folder with `deneb module check`. Every published change needs a new `version` in `deneb.module.json`.

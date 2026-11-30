# Configs: guidelines for AI agents

Read [the package's guidelines](../../AGENTS.md) first. They say how to connect, what you may change, and when you may publish. The top of `init.luau` describes all functions.

## Rows

- A key is a path with dots: `GameConfig.game.maxPile`. Its first part is the section, the name given to `Configs:Bind`. Some rows belong to no table and are read with `Configs:Get`.
- A part made only of digits is a number in Luau (`LevelConfig.1.price` is `LevelConfig[1].price`), unless the table has that key as a text.
- A row cannot be inside another one: `economy` and `economy.price` cannot both be rows.
- Types: `number`, `string`, `boolean`, `color` (`"#ff8800"`), `vector3` (`[0, 5, 1.5]`), `enum` (`"Enum.KeyCode.F"`) and `json` (a list or a table without Roblox types). Other Roblox types stay in the code.
- The type must match the value in the game's code. Otherwise the game keeps its own value, and `status` and the panel name the row.
- **A row that is missing means "the value in the game's code"**. Remove a row to go back to that value; do not copy the same number into a row.
- `client: true` sends the row to every player's client, so every player can see it. Use it only for values the client needs, and never for secrets, hidden chances, admin lists or anything else players must not know. A default in a module under `ReplicatedStorage` is visible to every player anyway.

## Code

- `Configs:Bind("GameConfig", GameConfig)` changes the same table, so code sees new values without a restart. Bind it before `Deneb:Start`; on the client too when its rows have `client: true`.
- Do not keep a live value in a local at the top of a file. Read it where it is used, or use `Configs:Observe` when something has to happen on a change.
- A bound table cannot be frozen (`table.freeze`), and neither can the tables inside it.
- New values begin in the code: add the default to the config table, with its type and a comment that says what it does and in which unit, as the game's rules ask for. Add a row only when the live value should be different.
- Code must work with every value of the right type. Check limits where the value is used (a multiplier of 0, a huge price, an empty list), because somebody can publish it at any time.
- Removing or renaming a key in the code leaves its row without a use: tell the user which rows can go. Rename the row in the same task as the key, in `dev`.
- `Configs:WaitUntilReady()` waits for the first published values. Use it only where code must not start without them, in its own thread: Vega's `Init` must never yield.

## Filling a tab from the code

Do not copy whole config files into rows. The panel can take the values of bound tables from a running server (Get from the game). Tell the user about it instead of adding hundreds of rows yourself.

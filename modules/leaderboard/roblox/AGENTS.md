# Leaderboard: guidelines for AI agents

Read [the package's guidelines](../../AGENTS.md) first. The top of `init.luau` describes all functions.

- `Leaderboard:Set` (server) keeps only the newest score per player and board, and sends it once with the next turn of the loop. You can call it whenever a value changes, also when the player leaves. Do not write your own timer or queue around it.
- Set only values the server worked out itself. Never pass a number that came from a client.
- Board names (`cash`, `fastest_lap`) have 1 to 40 letters, digits, `_` or `-`. A new name makes a new, empty board, so renaming one loses its scores: ask the user first. Each environment can have 50 boards. Do not create a board per player, per day or per map.
- Whether the higher or the lower score is better, and whether the latest or the best one counts, is set in the panel, not in code. Tell the user what a new board needs.
- `Leaderboard:Watch` (server) keeps the top 100 and shows it to clients. Read it with `GetTop` or `ObserveTop`, on the server or the client. Do not request it yourself.
- `GetPlace` (server) asks Deneb, yields and can fail. Call it when a player needs it (a screen opens), not in a loop, and handle `false`.
- Names can be missing (`name == nil`): show something else then. Use them only as text to show: never put them into RichText without escaping them, and never use them as keys.
- Agents can list the boards, but cannot change scores, reset boards or hide players. A person does that in the panel.

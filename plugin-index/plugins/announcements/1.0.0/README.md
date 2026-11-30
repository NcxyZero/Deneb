# Announcements

Send a message from the panel to every live server of an environment. It arrives with the next turn of the game's loop.

1. Install the module on the Modules page and switch it on for the game.
2. In the game's `deneb.toml`, under `[modules]`, add `announcements = "1.0.0"` and run `deneb install`.
3. Show the messages, for example on the client:

   ```luau
   local Announcements = require(ReplicatedStorage.util.Deneb.modules.announcements)

   Announcements:Observe(function(text: string, seconds: number): ()
     -- your game's own banner
   end)
   ```

A server shows several messages one after another. A server that starts later does not show old ones.

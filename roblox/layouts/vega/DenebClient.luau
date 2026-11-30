local ReplicatedStorage = game:GetService("ReplicatedStorage")

local Deneb = require(ReplicatedStorage.shared.modules.Deneb)

-- Starts Deneb on the client: rows marked for clients and the watched leaderboards arrive here. `deneb init` made this
-- file; it is yours. Bind the same shared config tables as on the server (clients have their own copy of them):
--   local Configs = require(ReplicatedStorage.shared.modules.Deneb.modules.configs)
--   Configs:Bind("GameConfig", require(ReplicatedStorage.shared.config.GameConfig))
export type DenebClient = {
	Init: (self: DenebClient) -> (),
	priority: number,
}

local DenebClient: DenebClient = {
	priority = 1_000, -- before the other controllers of the game
} :: any

function DenebClient:Init(): ()
	Deneb:Start()
end

return DenebClient

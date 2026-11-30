local ReplicatedStorage = game:GetService("ReplicatedStorage")

local Deneb = require(ReplicatedStorage.util.Deneb)

-- Starts Deneb on the client: rows marked for clients and the watched leaderboards arrive here. `deneb init` made this
-- file; it is yours. Bind the same shared config tables as on the server (clients have their own copy of them):
--   local Configs = require(ReplicatedStorage.util.Deneb.modules.configs)
--   Configs:Bind("GameConfig", require(ReplicatedStorage.shared.config.GameConfig))
export type DenebClient = {
	index: number,
	type: string,
	Init: (self: DenebClient) -> (),
}

local DenebClient: DenebClient = {} :: DenebClient
DenebClient.index = -1 -- before every other controller
DenebClient.type = "controller"

function DenebClient:Init(): ()
	Deneb:Start()
end

return DenebClient

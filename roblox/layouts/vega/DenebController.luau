local ReplicatedStorage = game:GetService("ReplicatedStorage")
local ServerScriptService = game:GetService("ServerScriptService")

local Deneb = require(ReplicatedStorage.shared.modules.Deneb)
local DenebConfig = require(ServerScriptService.server.modules.DenebConfig)

-- Starts Deneb on the server. `deneb init` made this file; it is yours. Bind config tables here, for example:
--   local Configs = require(ReplicatedStorage.shared.modules.Deneb.modules.configs)
--   Configs:Bind("GameConfig", require(ReplicatedStorage.shared.config.GameConfig))
-- The published values arrive a moment after the start. Code that must not begin without them waits with
-- Configs:WaitUntilReady() (in Start, never in Init).
export type DenebController = {
	Init: (self: DenebController) -> (),
	priority: number,
}

local DenebController: DenebController = {
	priority = 1_000, -- before the other controllers of the game
} :: any

function DenebController:Init(): ()
	Deneb:Start(DenebConfig)
end

return DenebController

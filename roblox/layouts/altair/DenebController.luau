local ReplicatedStorage = game:GetService("ReplicatedStorage")
local ServerScriptService = game:GetService("ServerScriptService")

local Deneb = require(ReplicatedStorage.util.Deneb)
local DenebConfig = require(ServerScriptService.server.serverConfig.DenebConfig)

-- Starts Deneb on the server. `deneb init` made this file; it is yours. Bind config tables here, for example:
--   local Configs = require(ReplicatedStorage.util.Deneb.modules.configs)
--   Configs:Bind("GameConfig", require(ReplicatedStorage.shared.config.GameConfig))
-- The published values arrive a moment after the start. Code that must not begin without them waits with
-- Configs:WaitUntilReady() (in its own thread).
export type DenebController = {
	index: number,
	type: string,
	Init: (self: DenebController) -> (),
}

local DenebController: DenebController = {} :: DenebController
DenebController.index = -1 -- before every other controller
DenebController.type = "controller"

function DenebController:Init(): ()
	Deneb:Start(DenebConfig)
end

return DenebController

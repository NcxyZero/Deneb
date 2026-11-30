local ReplicatedStorage = game:GetService("ReplicatedStorage")

local Deneb = require(ReplicatedStorage.__PACKAGE__)

-- How this game reaches Deneb (docs/GUIDE.md in the Deneb repository). `deneb init` made this file; it is yours.
-- Keep it on the server side: clients can read everything under ReplicatedStorage.

-- Place ID -> environment, which is also the ID of the config tab in the panel. A place that is not listed uses "dev",
-- so only the places named here ever touch production data
local ENVIRONMENTS: { [number]: string } = {
	-- [1234567890] = "production",
}

local DenebConfig: Deneb.Options = {
	apiLevel = 1, -- raise it when an update of the game needs new behaviour of a module; old servers keep the old one
	environment = ENVIRONMENTS[game.PlaceId] or "dev",
	host = "https://TO_CHANGE", -- the address of Deneb, such as "https://1.2.3.4:8443" or "https://deneb.example.com"
	keepConfigCopy = true, -- a copy of the published configs in a DataStore, for servers that start while Deneb is down
	-- the experience secret (Creator Dashboard) with the game's sync key; in Studio a Local Secret with your own sync key
	secretName = "deneb_key",
}

return DenebConfig

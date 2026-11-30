--!strict
local HttpService = game:GetService("HttpService")

local Types = require(script.Parent.Parent.Types)

-- The Luau half. `deneb install` copies it into the game as Deneb.modules["__ID__"]:
--   local Module = require(ReplicatedStorage.util.Deneb.modules["__ID__"])
--   local success, amount = Module:Add(player.UserId)

export type Module = Types.Module & {
	Add: (self: Module, userId: number) -> (boolean, number?),
	GetTotal: (self: Module) -> number,
}

local Module: Module = {
	id = "__ID__",
} :: any

local deneb: Types.Deneb? = nil
local total: number = 0

-- counts one more for the player; yields, false when Deneb did not answer
function Module:Add(userId: number): (boolean, number?)
	if not deneb then
		return false, nil
	end

	-- (one ID per action: Request may send the same action twice)
	local success: boolean, answer: any = deneb:Request(self.id, "POST", "add", {
		actionId = HttpService:GenerateGUID(false),
		userId = userId,
	})

	return success, if success then answer.amount else nil
end

function Module:GetTotal(): number
	return total
end

function Module:StartServer(newDeneb: Types.Deneb): ()
	deneb = newDeneb
end

-- what to send with the next turn of the loop (nil: nothing, and then Apply is not called)
function Module:Collect(): any
	return {}
end

function Module:Apply(answer: any): ()
	total = answer.total
end

return Module

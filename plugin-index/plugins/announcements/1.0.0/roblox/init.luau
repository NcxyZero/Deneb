--!strict
local Types = require(script.Parent.Parent.Types)

-- Messages from the panel. They arrive with the next turn of the loop; show them however your game does:
--   local Announcements = require(ReplicatedStorage.util.Deneb.modules.announcements)
--   Announcements:Observe(function(text, seconds) ... end)  (on the client, or on the server)

export type Callback = (text: string, seconds: number) -> ()
export type Announcements = Types.Module & {
	Observe: (self: Announcements, callback: Callback) -> () -> (), -- returns its end
}

type Message = { seconds: number, text: string }

local SHARED_NAME: string = "announcements/current"

local Announcements: Announcements = {
	id = "announcements",
} :: any

local deneb: Types.Deneb? = nil
local last: number? = nil -- the ID of the last message this server knows
local queue: { Message } = {}
local showing: boolean = false
local callbacks: { [Callback]: boolean } = {}

local function call(message: Message): ()
	for callback: Callback in table.clone(callbacks) do
		task.spawn(callback, message.text, message.seconds)
	end
end

-- one after another: each is shared for as long as it is shown
local function showQueue(): ()
	if showing then
		return
	end

	showing = true
	while queue[1] do
		local message: Message = table.remove(queue, 1) :: Message
		if deneb then
			deneb:Share(SHARED_NAME, message)
		end
		call(message)
		task.wait(message.seconds)
		if deneb then
			deneb:Share(SHARED_NAME, nil)
		end
		task.wait(0.5)
	end
	showing = false
end

function Announcements:Observe(callback: Callback): () -> ()
	callbacks[callback] = true

	return function(): ()
		callbacks[callback] = nil
	end
end

function Announcements:StartServer(newDeneb: Types.Deneb): ()
	deneb = newDeneb
end

function Announcements:StartClient(newDeneb: Types.Deneb): ()
	newDeneb:ObserveShared(SHARED_NAME, function(_name: string, message: any): ()
		if message then
			call(message)
		end
	end)
end

function Announcements:Collect(): any
	-- ("started" keeps the data an object while there is no last message yet)
	return {
		last = last,
		started = last ~= nil,
	}
end

function Announcements:Apply(answer: any): ()
	last = answer.last
	for _index: number, message: Message in answer.messages do
		table.insert(queue, message)
	end
	task.spawn(showQueue)
end

return Announcements

--!strict
local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")

local Http = require(script.Http)
local Types = require(script.Types)

-- The Deneb package: one loop per game server (POST /v1/sync) that all modules share. Each module's Luau half collects
-- what it wants to send, its server half on Deneb answers, and the Luau half applies the answer. A published config
-- arrives with the next turn of this loop.
--
-- `deneb install` writes this folder and replaces its files: keep your own code outside it.
--
-- Types.luau describes every function; the modules (require(Deneb.modules.configs), ...) are in modules/.

export type Deneb = Types.Deneb
export type Module = Types.Module
export type Options = Types.Options

local DEFAULT_INTERVAL: number = 10 -- seconds between two turns, until Deneb says how many
local MIN_INTERVAL: number = 2
local MAX_INTERVAL: number = 120
local MAX_FAILED_INTERVAL: number = 60 -- the turns get rarer while Deneb is down, but never rarer than this
local MAX_DATA_BYTES: number = 900_000 -- all modules together in one turn (Roblox sends at most 1 MB)
local MAX_SHARED_BYTES: number = 190_000 -- one shared value (a StringValue holds 200,000 characters)
local CLOSE_SECONDS: number = 8 -- for the last turn while the server shuts down
local SHARED_FOLDER: string = "DenebShared"

local Deneb: Types.Deneb = {
	options = nil,
} :: any

local started: boolean = false
local online: boolean = false
local wake: boolean = false -- the next turn comes at once
local syncing: boolean = false
local interval: number = DEFAULT_INTERVAL
local modules: { Types.Module } = {}
local firstModule: number = 0 -- which module is asked first changes every turn, so a full request is fair
local joined: { [number]: { displayName: string, name: string, userId: number } } = {} -- players Deneb does not know yet
local refused: { [string]: string } = {} -- the last reason Deneb refused a module (warned about once)
local sharedFolder: Folder? = nil

local function runModule(module: Types.Module, name: string, ...: any): (boolean, any)
	local callback: any = (module :: any)[name]
	if not callback then
		return true, nil
	end

	local results: { any } = { pcall(callback, module, ...) }
	if not results[1] then
		warn(`[Deneb] the module "{module.id}" failed in {name}: {results[2]}`)
	end

	return results[1], results[2]
end

local function loadModules(): ()
	local folder: Instance? = script:FindFirstChild("modules")
	if not folder then
		return
	end

	for _index: number, child: Instance in folder:GetChildren() do
		if not child:IsA("ModuleScript") then
			continue
		end

		local success: boolean, module: any = pcall(require, child)
		if not success or type(module) ~= "table" or type(module.id) ~= "string" then
			warn(
				`[Deneb] the module in {child:GetFullName()} cannot be loaded: {if success
					then "it has no id"
					else module}`
			)

			continue
		end

		table.insert(modules, module)
	end

	table.sort(modules, function(left: Types.Module, right: Types.Module): boolean
		return left.id < right.id
	end)
end

-- what every module wants to send, as far as it fits into one request
local function collect(): { [string]: any }
	local data: { [string]: any } = {}
	local size: number = 0
	local count: number = #modules
	firstModule = if count > 0 then firstModule % count + 1 else 0
	for offset: number = 0, count - 1 do
		local module: Types.Module = modules[(firstModule - 1 + offset) % count + 1]
		local success: boolean, value: any = runModule(module, "Collect")
		if not success or value == nil then
			continue
		end

		local encodable: boolean, encoded: any = pcall(function(): string
			return HttpService:JSONEncode(value)
		end)
		if not encodable then
			warn(`[Deneb] the data of the module "{module.id}" cannot be sent: {encoded}`)
			runModule(module, "Failed", value, "invalid_request", false)
		elseif #encoded > MAX_DATA_BYTES then
			warn(`[Deneb] the data of the module "{module.id}" is too large ({#encoded} bytes)`)
			runModule(module, "Failed", value, "too_large", false)
		elseif size + #encoded > MAX_DATA_BYTES then
			runModule(module, "Failed", value, "no_room", true) -- (next turn)
			wake = true
		else
			data[module.id] = value
			size += #encoded
		end
	end

	return data
end

-- one turn; true when Deneb answered
local function sync(closing: boolean): boolean
	syncing = true
	local data: { [string]: any } = collect()
	local names: { any } = {}
	for userId: number, player in joined do
		if #names < 200 then
			table.insert(names, player)
			joined[userId] = nil
		end
	end

	local success: boolean, answer: any, reason: string?, retry: boolean = Http.Request("POST", "/v1/sync", {
		closing = closing,
		joined = if #names > 0 then names else nil,
		modules = if next(data) ~= nil then data else nil,
		players = #Players:GetPlayers(),
	}, true)
	syncing = false
	online = success

	if not success then
		for _index: number, player: any in names do
			joined[player.userId] = joined[player.userId] or player
		end
	elseif type(answer.interval) == "number" then
		interval = math.clamp(answer.interval, MIN_INTERVAL, MAX_INTERVAL)
	end

	for _index: number, module: Types.Module in modules do
		local id: string = module.id
		local sent: any = data[id]
		if sent == nil then
			continue
		end

		local moduleAnswer: any = success and type(answer.modules) == "table" and answer.modules[id]
		if moduleAnswer then
			refused[id] = nil
			runModule(module, "Apply", moduleAnswer)
		elseif success then
			local code: any = type(answer.errors) == "table" and answer.errors[id]
			local moduleReason: string = if type(code) == "string" then code else "no_answer"
			if refused[id] ~= moduleReason then
				refused[id] = moduleReason
				warn(`[Deneb] the module "{id}" was refused: {moduleReason}`)
			end
			runModule(
				module,
				"Failed",
				sent,
				moduleReason,
				moduleReason == "internal" or moduleReason == "module_not_running"
			)
		else
			runModule(module, "Failed", sent, reason or "failed", retry)
		end
	end

	return success
end

local function runLoop(): ()
	local failed: number = 0
	while true do
		wake = false
		local success: boolean, result: any = pcall(sync, false)
		if not success then
			syncing = false
			warn(`[Deneb] the loop failed: {result}`)
		end
		failed = if success and result then 0 else failed + 1

		local seconds: number = interval
		if failed > 0 then
			seconds = math.max(interval, math.min(interval * 2 ^ (failed - 1), MAX_FAILED_INTERVAL))
		end
		-- (SyncNow ends the wait, but never faster than once a second, nor while Deneb is down)
		local waitedFrom: number = os.clock()
		repeat
			task.wait(0.25)
			local waited: number = os.clock() - waitedFrom
		until waited >= seconds or (wake and failed == 0 and waited >= 1)
	end
end

local function startServer(options: Types.Options): ()
	if not options.environment:match("^[a-z0-9][a-z0-9%-]*$") or #options.environment > 32 then
		error(`[Deneb] "environment" must be 1 to 32 lower-case letters, digits or -, it is "{options.environment}"`, 3)
	end
	if not HttpService.HttpEnabled then
		warn("[Deneb] HTTP requests are off (Experience Settings > Security > Allow HTTP Requests)")
	end

	Deneb.options = options
	Http.Configure(options)

	local folder: Folder = Instance.new("Folder")
	folder.Name = SHARED_FOLDER
	folder.Parent = ReplicatedStorage
	sharedFolder = folder

	local function onPlayerAdded(player: Player): ()
		joined[player.UserId] = {
			displayName = player.DisplayName,
			name = player.Name,
			userId = player.UserId,
		}
	end
	Players.PlayerAdded:Connect(onPlayerAdded)
	for _index: number, player: Player in Players:GetPlayers() do
		onPlayerAdded(player)
	end

	for _index: number, module: Types.Module in modules do
		runModule(module, "StartServer", Deneb)
	end
	task.spawn(runLoop)

	-- the last turn takes what is still waiting (scores, ...) and says that this server is gone
	game:BindToClose(function(): ()
		local finished: boolean = false
		local deadline: number = os.clock() + CLOSE_SECONDS
		task.spawn(function(): ()
			while syncing and os.clock() < deadline do
				task.wait()
			end
			pcall(sync, true)
			finished = true
		end)
		while not finished and os.clock() < deadline do
			task.wait()
		end
	end)
end

function Deneb:Start(options: Types.Options?): ()
	if started then
		return
	end
	started = true

	loadModules()
	if not RunService:IsServer() then
		for _index: number, module: Types.Module in modules do
			runModule(module, "StartClient", Deneb)
		end
	elseif options then
		startServer(options)
	else
		error("[Deneb] Start needs the options from DenebConfig on the server", 2)
	end
end

function Deneb:IsOnline(): boolean
	return online
end

function Deneb:SyncNow(): ()
	wake = true
end

function Deneb:Request(moduleId: string, method: string, path: string, body: any?): (boolean, any, string?)
	local success: boolean, answer: any, reason: string? =
		Http.Request(method, `/v1/m/{HttpService:UrlEncode(moduleId)}/{path}`, body)

	return success, answer, reason
end

function Deneb:DeletePlayer(userId: number): (boolean, string?)
	joined[userId] = nil
	local success: boolean, answer: any, reason: string? = Http.Request("DELETE", `/v1/players/{userId}`)
	if success and type(answer.failed) == "table" and #answer.failed > 0 then
		return false, `failed in: {table.concat(answer.failed, ", ")}`
	end

	return success, reason
end

function Deneb:Share(name: string, value: any): boolean
	local folder: Folder? = sharedFolder
	if not folder then
		error("[Deneb] Share works on the server, after Start", 2)
	end

	local holder: Instance? = folder:FindFirstChild(name)
	if value == nil then
		if holder then
			holder:Destroy()
		end

		return true
	end

	local success: boolean, encoded: any = pcall(function(): string
		return HttpService:JSONEncode(value)
	end)
	if not success or #encoded > MAX_SHARED_BYTES then
		warn(
			`[Deneb] "{name}" cannot be shared with clients: {if success
				then `it is too large ({#encoded} bytes)`
				else encoded}`
		)

		return false
	end

	if holder then
		(holder :: StringValue).Value = encoded
	else
		local created: StringValue = Instance.new("StringValue")
		created.Name = name
		created.Value = encoded
		created.Parent = folder
	end

	return true
end

function Deneb:ObserveShared(prefix: string, callback: (name: string, value: any) -> ()): ()
	task.spawn(function(): ()
		local folder: Instance = ReplicatedStorage:WaitForChild(SHARED_FOLDER, math.huge) :: Instance

		local function read(holder: StringValue): ()
			local success: boolean, value: any = pcall(function(): any
				return HttpService:JSONDecode(holder.Value)
			end)
			if success then
				callback(holder.Name, value)
			end
		end

		local function onChildAdded(child: Instance): ()
			if not child:IsA("StringValue") or child.Name:sub(1, #prefix) ~= prefix then
				return
			end

			child:GetPropertyChangedSignal("Value"):Connect(function(): ()
				read(child)
			end)
			read(child)
		end

		folder.ChildAdded:Connect(onChildAdded)
		folder.ChildRemoved:Connect(function(child: Instance): ()
			if child:IsA("StringValue") and child.Name:sub(1, #prefix) == prefix then
				callback(child.Name, nil)
			end
		end)
		for _index: number, child: Instance in folder:GetChildren() do
			onChildAdded(child)
		end
	end)
end

return Deneb

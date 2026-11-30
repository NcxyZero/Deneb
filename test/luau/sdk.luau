-- The real Luau package (as `deneb init` installs it) against a real Deneb, run by test/luau.test.ts with Lune. Only
-- Roblox's services are stand-ins. This script plays the game servers, the clients and the person in the panel.
-- Arguments: package folder, address, game ID, server key, session cookie, an address where nothing answers, a server key
-- that only works in dev, the HTTP port of a Deneb in HTTPS mode

local fs = require("@lune/fs")
local luau = require("@lune/luau")
local net = require("@lune/net")
local process = require("@lune/process")
local roblox = require("@lune/roblox")
local serde = require("@lune/serde")
local task = require("@lune/task")

local PACKAGE, HOST, GAME_ID, SERVER_KEY, COOKIE, DEAD_HOST, DEV_KEY, HTTPS_ONLY_HOST = table.unpack(process.args)

local checks = 0
local function check(condition: any, what: string): ()
	if not condition then
		print(`FAILED: {what}`)
		process.exit(1)
	end
	checks += 1
end

local function waitFor(condition: () -> any, what: string, seconds: number?): ()
	local deadline = os.clock() + (seconds or 8)
	while not condition() do
		check(os.clock() < deadline, `in time: {what}`)
		task.wait(0.05)
	end
end

-- --- stand-ins for Roblox ---

local function newSignal()
	local callbacks = {}
	return {
		Connect = function(_self, callback)
			table.insert(callbacks, callback)
			return { Disconnect = function() end }
		end,
		Fire = function(_self, ...)
			for _, callback in table.clone(callbacks) do
				task.spawn(callback, ...)
			end
		end,
	}
end

-- an instance: properties, children and the three signals the package listens to
local function newInstance(className: string): any
	local children = {}
	local properties: any = { ClassName = className, Name = className }
	local signals = { ChildAdded = newSignal(), ChildRemoved = newSignal() }
	local valueChanged = newSignal()
	local methods = {}
	local instance = setmetatable({}, {
		__index = function(_self, key)
			return methods[key] or signals[key] or properties[key] or methods.FindFirstChild(nil, key)
		end,
		__newindex = function(self, key, value)
			local old = properties[key]
			properties[key] = value
			if key == "Parent" and old ~= value then
				if old then
					old:_remove(self)
				end
				if value then
					value:_add(self)
				end
			elseif key == "Value" and old ~= value then
				if #value > 200_000 then
					error("a StringValue holds at most 200000 characters")
				end
				valueChanged:Fire()
			end
		end,
	})
	function methods._add(_self, child)
		table.insert(children, child)
		signals.ChildAdded:Fire(child)
	end
	function methods._remove(_self, child)
		table.remove(children, table.find(children, child) :: number)
		signals.ChildRemoved:Fire(child)
	end
	function methods.Destroy(self)
		self.Parent = nil
	end
	function methods.FindFirstChild(_self, name)
		for _, child in children do
			if child.Name == name then
				return child
			end
		end
		return nil
	end
	function methods.WaitForChild(self, name)
		while not self:FindFirstChild(name) do
			task.wait()
		end
		return self:FindFirstChild(name)
	end
	function methods.GetChildren()
		return table.clone(children)
	end
	function methods.IsA(_self, name)
		return name == className
	end
	function methods.GetFullName()
		return properties.Name
	end
	function methods.GetPropertyChangedSignal(_self, name)
		check(name == "Value", "only Value is listened to")
		return valueChanged
	end
	return instance
end

local dataStore = {} -- what the DataStore holds, for all servers
local requests = {} -- every request of the game servers

-- loads the package as one game server, or as a client of one (then `replicated` is what the server shares)
local function loadPackage(side: "server" | "client", replicated: any, job: string, key: string?)
	local warnings = {}
	local closing = {}
	local players = {}
	local services = {
		HttpService = {
			HttpEnabled = true,
			GenerateGUID = function()
				return job
			end,
			GetSecret = function(_self, name)
				check(name == "deneb_key", "the secret's name")
				return key or SERVER_KEY
			end,
			JSONDecode = function(_self, text)
				return serde.decode("json", text)
			end,
			JSONEncode = function(_self, value)
				return serde.encode("json", value)
			end,
			RequestAsync = function(_self, options)
				check(side == "server", "clients never call Deneb")
				table.insert(requests, options)
				local response = net.request({
					body = options.Body,
					headers = options.Headers,
					method = options.Method,
					url = options.Url,
				})
				return { Body = response.body, StatusCode = response.statusCode, Success = response.ok }
			end,
			UrlEncode = function(_self, text)
				return net.urlEncode(text)
			end,
		},
		DataStoreService = {
			GetDataStore = function()
				return {
					GetAsync = function(_self, key)
						return dataStore[key] and serde.decode("json", dataStore[key])
					end,
					UpdateAsync = function(_self, key, transform)
						local value = transform(dataStore[key] and serde.decode("json", dataStore[key]))
						if value ~= nil then
							dataStore[key] = serde.encode("json", value)
						end
					end,
				}
			end,
		},
		Players = {
			PlayerAdded = newSignal(),
			PlayerRemoving = newSignal(),
			GetPlayerByUserId = function(_self, userId)
				for _, player in players do
					if player.UserId == userId then
						return player
					end
				end
				return nil
			end,
			GetPlayers = function()
				return table.clone(players)
			end,
		},
		ReplicatedStorage = replicated,
		RunService = {
			IsServer = function()
				return side == "server"
			end,
			IsStudio = function()
				return true
			end,
		},
	}
	local game = {
		JobId = job,
		PlaceId = 5,
		PlaceVersion = 2,
		BindToClose = function(_self, callback)
			table.insert(closing, callback)
		end,
		GetService = function(_self, name)
			return (services :: any)[name] or error(`no service {name}`)
		end,
	}

	local sources = {}
	local loaded = {}
	local function build(path: string, name: string): any
		local isFolder = fs.isDir(path)
		local file = if isFolder then `{path}/init.luau` else path
		local instance = newInstance(if fs.isFile(file) then "ModuleScript" else "Folder")
		instance.Name = (name:gsub("%.luau$", ""))
		sources[instance] = file
		if isFolder then
			for _, child in fs.readDir(path) do
				if child ~= "init.luau" then
					build(`{path}/{child}`, child).Parent = instance
				end
			end
		end
		return instance
	end
	local function requireInstance(instance: any): any
		if loaded[instance] == nil then
			loaded[instance] = luau.load(fs.readFile(sources[instance]), {
				debugName = sources[instance],
				environment = {
					Color3 = roblox.Color3,
					DateTime = {
						now = function()
							return { UnixTimestampMillis = os.time() * 1000 }
						end,
					},
					Enum = roblox.Enum,
					Instance = { new = newInstance },
					Vector3 = roblox.Vector3,
					game = game,
					require = requireInstance,
					script = instance,
					task = task,
					warn = function(message)
						table.insert(warnings, message)
					end,
				},
			})()
		end
		return loaded[instance]
	end

	local package = build(PACKAGE, "Deneb")
	return {
		Configs = requireInstance((package :: any).modules.configs),
		Deneb = requireInstance(package),
		Leaderboard = requireInstance((package :: any).modules.leaderboard),
		close = function()
			for _, callback in closing do
				callback()
			end
		end,
		join = function(userId: number, name: string)
			local player = { DisplayName = name:upper(), Name = name, UserId = userId }
			table.insert(players, player)
			services.Players.PlayerAdded:Fire(player)
			return player
		end,
		warned = function(text: string): boolean
			for _, warning in warnings do
				if warning:find(text, 1, true) then
					return true
				end
			end
			return false
		end,
	}
end

-- --- the person in the panel ---

local function panel(method: string, path: string, body: any?): any
	local response = net.request({
		body = if body then serde.encode("json", body) else nil,
		headers = { cookie = COOKIE, ["x-deneb-panel"] = "1" },
		method = method,
		url = `{HOST}/api/games/{GAME_ID}/{path}`,
	})
	check(response.ok, `{method} {path}: {response.body}`)
	return serde.decode("json", response.body)
end

local revision = 0
local function publish(rows: { any }): ()
	for _, row in rows do
		row.client = row.client == true
		row.comment = ""
	end
	-- (an empty table is written as {} by Lune)
	local body = serde.encode("json", { base = revision, note = "", publish = true, rows = rows })
	body = body:gsub('"rows":{}', '"rows":[]')
	local response = net.request({
		body = body,
		headers = { cookie = COOKIE, ["x-deneb-panel"] = "1" },
		method = "PUT",
		url = `{HOST}/api/games/{GAME_ID}/m/configs/tabs/dev`,
	})
	check(response.ok, `publish: {response.body}`)
	revision = serde.decode("json", response.body).tab.revision
end

-- --- the game ---

local options = { environment = "dev", host = HOST, secretName = "deneb_key" }
local replicated = newInstance("ReplicatedStorage")
local server = loadPackage("server", replicated, "job-1")

local function newGameConfig(): any
	return {
		action = function() end,
		color = roblox.Color3.fromRGB(255, 0, 0),
		game = { enabled = true, list = { 1, 2, 3 }, maxPile = 10, name = "pile" },
		key = roblox.Enum.KeyCode.F,
		offset = roblox.Vector3.new(0, 5, 1.5),
		levels = { { price = 100 }, { price = 250 } },
	}
end

local GameConfig = newGameConfig()
local gameTable, levelsTable, action = GameConfig.game, GameConfig.levels, GameConfig.action
local Frozen = table.freeze({ value = 1 })
check(server.Configs:Bind("GameConfig", GameConfig) == GameConfig, "Bind returns the table")
server.Configs:Bind("Frozen", Frozen)

local observed = {}
local stopObserving = server.Configs:Observe("event.multiplier", 1, function(value)
	table.insert(observed, value)
end)

server.Deneb:Start(options)
local jan = server.join(1, "jan")
check(server.Configs:WaitUntilReady(5), "ready after the first turn")
check(server.Deneb:IsOnline() and server.Configs:GetVersion() == 0, "online, nothing published")
check(GameConfig.game.maxPile == 10, "the game's own values before the first publish")

-- a publish arrives in the running server, inside the same tables, with Roblox's types
publish({
	{ key = "GameConfig.game.maxPile", type = "number", value = 25, client = true },
	{ key = "GameConfig.game.list", type = "json", value = { 7, 8 } },
	{ key = "GameConfig.color", type = "color", value = "#00ff00", client = true },
	{ key = "GameConfig.offset", type = "vector3", value = { 1, 2, 3 } },
	{ key = "GameConfig.key", type = "enum", value = "Enum.KeyCode.G" },
	{ key = "GameConfig.levels.1.price", type = "number", value = 1 },
	{ key = "GameConfig.levels.3.price", type = "number", value = 99 },
	{ key = "GameConfig.game.name", type = "number", value = 5 },
	{ key = "Frozen.value", type = "number", value = 2 },
	{ key = "event.multiplier", type = "number", value = 2, client = true },
	{ key = "event.secret", type = "string", value = "only for servers" },
	{ key = "event.badEnum", type = "enum", value = "Enum.KeyCode.DoesNotExist" },
})
waitFor(function()
	return GameConfig.game.maxPile == 25
end, "the published value")
check(GameConfig.game == gameTable and GameConfig.levels == levelsTable, "the tables stay the same")
check(#GameConfig.game.list == 2 and GameConfig.game.list[1] == 7, "lists")
check(GameConfig.color == roblox.Color3.fromRGB(0, 255, 0), "Color3")
check(GameConfig.offset == roblox.Vector3.new(1, 2, 3), "Vector3")
check(GameConfig.key == roblox.Enum.KeyCode.G, "Enum")
check(GameConfig.levels[1].price == 1 and GameConfig.levels[2].price == 250, "a number as a key")
check(#GameConfig.levels == 3 and GameConfig.levels[3].price == 99, "a new entry")
check(GameConfig.game.name == "pile", "a value of the wrong type is not used")
check(Frozen.value == 1, "a frozen table is left alone")
check(GameConfig.action == action and GameConfig.game.enabled == true, "everything else stays")
check(server.Configs:Get("event.multiplier", 1) == 2 and server.Configs:Get("nothing", "default") == "default", "Get")
check(server.Configs:GetTable("event").secret == "only for servers", "GetTable")
waitFor(function()
	return #observed == 2
end, "the observer")
check(observed[1] == 1 and observed[2] == 2, "the observer gets the values in order")

-- the panel knows that the server has it, and what was wrong
waitFor(function()
	return panel("GET", "m/configs/tabs/dev").tab.servers.current == 1
end, "the panel sees the server")
local problems = {}
for _, problem in panel("GET", "m/configs/tabs/dev").tab.problems do
	problems[problem.key] = problem.message
end
check(problems["GameConfig.game.name"]:find("expects a string", 1, true), "the wrong type is reported")
check(problems["Frozen"]:find("frozen", 1, true), "the frozen table is reported")
check(problems["event.badEnum"]:find("not a valid enum", 1, true), "the unknown enum is reported")

-- clients get the rows for clients, and no others
local client = loadPackage("client", replicated, "client")
local ClientConfig = newGameConfig()
client.Configs:Bind("GameConfig", ClientConfig)
client.Deneb:Start()
waitFor(function()
	return ClientConfig.game.maxPile == 25 and client.Configs:Get("event.multiplier", 1) == 2
end, "the client's values")
check(ClientConfig.color == roblox.Color3.fromRGB(0, 255, 0) and ClientConfig.levels[1].price == 100, "only its rows")
check(client.Configs:Get("event.secret", nil) == nil, "no row that is not for clients")
for _, shared in (replicated:FindFirstChild("DenebShared") :: any):GetChildren() do
	check(not shared.Value:find("only for servers", 1, true), "nothing secret is shared")
end

-- the game's own values can fill the tab
panel("POST", "m/configs/tabs/dev/defaults")
local defaults
waitFor(function()
	defaults = panel("GET", "m/configs/tabs/dev/defaults")
	return not defaults.waiting
end, "the game's values")
local rows = {}
for _, row in defaults.rows do
	rows[row.key] = row
end
check(rows["GameConfig.game.maxPile"].value == 10, "the value in the code, not the live one")
check(
	rows["GameConfig.color"].value == "#ff0000" and rows["GameConfig.key"].value == "Enum.KeyCode.F",
	"Roblox's types"
)
check(rows["GameConfig.offset"].value[3] == 1.5 and #rows["GameConfig.game.list"].value == 3, "vectors and lists")
check(rows["GameConfig.levels.2.price"].value == 250, "lists of tables")
check(rows["GameConfig.action"] == nil and server.warned("cannot be rows"), "functions stay in the code")

-- rows that are gone give the game's own values back, also on clients
stopObserving()
publish({ { key = "event.multiplier", type = "number", value = 3 } })
waitFor(function()
	return GameConfig.game.maxPile == 10 and ClientConfig.game.maxPile == 10
end, "the game's own values again")
check(GameConfig.game == gameTable and #GameConfig.game.list == 3 and GameConfig.levels[3] == nil, "nothing is left")
check(
	GameConfig.color == roblox.Color3.fromRGB(255, 0, 0) and GameConfig.key == roblox.Enum.KeyCode.F,
	"Roblox's types again"
)
check(server.Configs:Get("event.multiplier", 1) == 3 and #observed == 2, "a stopped observer stays quiet")
waitFor(function()
	return client.Configs:Get("event.multiplier", 1) == 1
end, "a row that is no longer for clients")

-- scores and tops
local top
server.Leaderboard:Watch("cash")
client.Leaderboard:ObserveTop("cash", function(entries)
	top = entries
end)
server.Leaderboard:Set(jan, "cash", 50)
server.Leaderboard:Set(2, "cash", 70)
server.Leaderboard:Set(jan, "cash", 60)
waitFor(function()
	return #server.Leaderboard:GetTop("cash") == 2 and top and #top == 2
end, "the top on the server and the client", 15)
check(top[1].userId == 2 and top[2].score == 60 and top[2].displayName == "JAN", "scores and names")
local success, place = server.Leaderboard:GetPlace(1, "cash")
check(success and place.position == 2 and place.score == 60, "a place")
success, place = server.Leaderboard:GetPlace(3, "cash")
check(success and place == nil, "no place")
check(not pcall(server.Leaderboard.Set, server.Leaderboard, 1, "bad name", 1), "bad board names")
check(not pcall(server.Leaderboard.Set, server.Leaderboard, 1, "cash", 0 / 0), "bad scores")

-- what Deneb is sent: nothing is sent twice, and the last score goes out while the server closes
local scores = 0
for _, request in requests do
	for _ in (request.Body or ""):gmatch('"board":"cash"') do
		scores += 1
	end
end
check(scores == 2, `every player's newest score is sent once, not {scores} times`)
server.Leaderboard:Set(jan, "cash", 500)
server.close()
check(panel("GET", "m/leaderboard/boards/dev/cash").entries[1].score == 500, "the last score")

-- a server that starts while Deneb is down takes the last copy (it is written up to 20 seconds after a publish)
-- (an older version may have been written first)
waitFor(function()
	return dataStore.dev ~= nil and serde.decode("json", dataStore.dev).version == server.Configs:GetVersion()
end, "the copy of the newest version in the DataStore", 25)
local late = loadPackage("server", newInstance("ReplicatedStorage"), "job-2")
late.Deneb:Start({ environment = "dev", host = DEAD_HOST, secretName = "deneb_key" })
check(late.Configs:WaitUntilReady(10), "ready from the copy")
check(late.Configs:Get("event.multiplier", 1) == 3 and not late.Deneb:IsOnline(), "the value of the copy")
local answered, _, reason = late.Deneb:Request("leaderboard", "GET", "place")
check(not answered and (reason == "request_failed" or reason == "down"), "requests fail with a reason")

-- a key for dev only says why it does not work in production, and keeps the scores for later
local limited = loadPackage("server", newInstance("ReplicatedStorage"), "job-4", DEV_KEY)
limited.Deneb:Start({ environment = "production", host = HOST, keepConfigCopy = false, secretName = "deneb_key" })
limited.Leaderboard:Set(1, "cash", 1)
waitFor(function()
	return limited.warned("wrong_environment")
end, "a warning about the key's environment")
check(
	not limited.Deneb:IsOnline() and limited.Leaderboard:Collect().scores[1].score == 1,
	"refused, and nothing is lost"
)

-- a Deneb that only takes HTTPS, and a wrong key: the output says what to do, and nothing is lost
for text, package in
	{
		["npm run local"] = { host = HTTPS_ONLY_HOST, key = SERVER_KEY },
		["wrong or revoked key"] = { host = HOST, key = "dnb_server_wrong" },
	}
do
	local refused = loadPackage("server", newInstance("ReplicatedStorage"), "job-5", package.key)
	refused.Deneb:Start({ environment = "dev", host = package.host, keepConfigCopy = false, secretName = "deneb_key" })
	refused.Leaderboard:Set(1, "cash", 1)
	waitFor(function()
		return refused.warned(text)
	end, `a warning with "{text}"`)
	check(refused.Leaderboard:Collect().scores[1].score == 1, "the score waits")
end

-- mistakes in the configuration are explained, and keys never travel unencrypted
for _, host in { "https://TO_CHANGE", "http://example.com:8443", "https://example.com/path" } do
	local wrong = loadPackage("server", newInstance("ReplicatedStorage"), "job-3")
	local before = #requests
	wrong.Deneb:Start({ environment = "dev", host = host, keepConfigCopy = false, secretName = "deneb_key" })
	waitFor(function()
		return wrong.warned('"host" in DenebConfig')
	end, `a warning about {host}`)
	for index = before + 1, #requests do
		check(requests[index].Url:sub(1, #host) ~= host, `nothing is sent to {host}`)
	end
end

print(`{checks} checks passed`)
process.exit(0)

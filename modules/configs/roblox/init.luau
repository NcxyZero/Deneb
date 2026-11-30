--!strict
local DataStoreService = game:GetService("DataStoreService")
local RunService = game:GetService("RunService")

local Types = require(script.Parent.Parent.Types)
local Values = require(script.Values)

-- Live configs: the published rows of this environment's tab, on the server and (rows marked for clients) on clients.
-- A publish in the panel arrives with the next turn of the loop, without a restart.
--
--   Configs:Bind("GameConfig", GameConfig)  lays the rows "GameConfig.<path>" over a config table of the game, in the
--                                           same table: code that reads GameConfig.game.maxPile gets the new value.
--                                           A row that is gone gives the game's own value back. Bind on the server and,
--                                           for rows marked for clients, on the client
--   Configs:Get("event.multiplier", 1)      one value, or the default while there is no such row
--   Configs:Observe("event.multiplier", 1, function(value) ... end)
--                                           now, and whenever it changes
--
-- A value that code has copied (local maxPile = GameConfig.game.maxPile at the top of a file) cannot follow: read it
-- where it is used, or use Observe. Frozen tables (table.freeze) cannot be bound.
--
-- The server keeps a copy of the published rows in a DataStore, so a server that starts while Deneb is down still
-- gets them.

export type Binding = { defaults: { [any]: any }, target: { [any]: any } }
export type Observer = { callback: (value: any) -> (), default: any, key: string, value: any }
export type Configs = Types.Module & {
	Bind: <T>(self: Configs, section: string, target: T) -> T,
	Get: (self: Configs, key: string, default: any) -> any,
	GetTable: (self: Configs, key: string) -> { [any]: any }, -- every row below this key as tables (a new copy)
	GetVersion: (self: Configs) -> number, -- server: when the rows in use were published (Unix milliseconds; 0: never)
	IsReady: (self: Configs) -> boolean, -- the first rows are here (or it is known that there are none)
	Observe: (self: Configs, key: string, default: any, callback: (value: any) -> ()) -> () -> (), -- returns its end
	WaitUntilReady: (self: Configs, timeout: number?) -> boolean, -- waits at most `timeout` seconds (default 10)
}

local COPY_STORE: string = "DenebConfigs"
local COPY_DELAY: number = 20 -- a new version is copied after up to this many seconds (the servers take turns)
local MAX_PROBLEMS: number = 20
local SHARED_PREFIX: string = "configs/"

local Configs: Configs = {
	id = "configs",
} :: any

local deneb: Types.Deneb? = nil
local version: number = 0
local ready: boolean = false
local wantDefaults: boolean = false
local copyRead: boolean = false
local missingWarned: boolean = false
local rows: { Values.Row } = {}
local values: { [string]: any } = {} -- key -> the Luau value
local sections: { [string]: { Values.Row } } = {} -- client: the shared rows of each section
local sharedSections: { [string]: { Values.Row } } = {} -- server: what clients have
local bindings: { [string]: Binding } = {}
local observers: { [Observer]: boolean } = {}
local rowProblems: { [string]: string } = {} -- key -> what is wrong with its value
local bindingProblems: { [string]: { [string]: string } } = {} -- section -> key -> what is wrong

local function applyBinding(section: string, binding: Binding): ()
	local problems: { [string]: string } = {}
	local wanted: { [any]: any } = Values.Copy(binding.defaults)
	local prefix: string = `{section}.`
	for _index: number, row: Values.Row in rows do
		if row.key:sub(1, #prefix) == prefix and values[row.key] ~= nil then
			local problem: string? =
				Values.SetPath(wanted, row.key:sub(#prefix + 1):split("."), Values.Copy(values[row.key]))
			if problem then
				problems[row.key] = problem
			end
		end
	end
	if not Values.Reconcile(binding.target, wanted) then
		problems[section] = "a frozen table (table.freeze) cannot be changed, so some rows have no effect"
	end

	for key: string, problem: string in problems do
		if not bindingProblems[section] or bindingProblems[section][key] ~= problem then
			warn(`[Deneb] config {key}: {problem}`)
		end
	end
	bindingProblems[section] = problems
end

local function useRows(newRows: { Values.Row }): ()
	local newValues: { [string]: any } = {}
	table.clear(rowProblems)
	for _index: number, row: Values.Row in newRows do
		local value: any = Values.Decode(row)
		if value == nil then
			rowProblems[row.key] = `"{tostring(row.value)}" is not a valid {row.type}`
			warn(`[Deneb] config {row.key}: {rowProblems[row.key]}`)
		else
			newValues[row.key] = value
		end
	end
	rows = newRows
	values = newValues
	ready = true

	-- the tables first: an observer may read them
	for section: string, binding: Binding in bindings do
		applyBinding(section, binding)
	end
	for observer: Observer in table.clone(observers) do
		local value: any = Configs:Get(observer.key, observer.default)
		if observers[observer] and not Values.Equal(value, observer.value) then
			observer.value = value
			task.spawn(observer.callback, value)
		end
	end
end

function Configs:Bind<T>(section: string, target: T): T
	if section == "" or section:find(".", 1, true) then
		error(`[Deneb] a section name has no dots, this one is "{section}"`, 2)
	end
	if type(target) ~= "table" then
		error(`[Deneb] Bind needs the table of the section "{section}"`, 2)
	end
	if bindings[section] then
		error(`[Deneb] the section "{section}" is already bound`, 2)
	end

	local binding: Binding = {
		defaults = Values.Copy(target),
		target = target :: any,
	}
	bindings[section] = binding
	applyBinding(section, binding)

	return target
end

function Configs:Get(key: string, default: any): any
	local value: any = values[key]

	return if value == nil then default else Values.Copy(value)
end

function Configs:GetTable(key: string): { [any]: any }
	local result: { [any]: any } = {}
	local prefix: string = `{key}.`
	for _index: number, row: Values.Row in rows do
		if row.key:sub(1, #prefix) == prefix and values[row.key] ~= nil then
			Values.SetPath(result, row.key:sub(#prefix + 1):split("."), Values.Copy(values[row.key]))
		end
	end

	return result
end

function Configs:GetVersion(): number
	return version
end

function Configs:IsReady(): boolean
	return ready
end

function Configs:Observe(key: string, default: any, callback: (value: any) -> ()): () -> ()
	local observer: Observer = {
		callback = callback,
		default = default,
		key = key,
		value = self:Get(key, default),
	}
	observers[observer] = true
	task.spawn(callback, observer.value)

	return function(): ()
		observers[observer] = nil
	end
end

function Configs:WaitUntilReady(timeout: number?): boolean
	local deadline: number = os.clock() + (timeout or 10)
	while not ready and os.clock() < deadline do
		task.wait()
	end

	return ready
end

-- --- server ---

-- clients get the rows marked for them, one shared value per section (only what changed is sent again)
local function shareRows(): ()
	local current: Types.Deneb? = deneb
	if not current or not RunService:IsServer() then
		return
	end

	local shared: { [string]: { Values.Row } } = {}
	for _index: number, row: Values.Row in rows do
		if row.client then
			local section: string = row.key:split(".")[1]
			shared[section] = shared[section] or {}
			table.insert(shared[section], {
				key = row.key,
				type = row.type,
				value = row.value,
			})
		end
	end

	for section: string in sharedSections do
		if not shared[section] then
			current:Share(SHARED_PREFIX .. section, nil)
		end
	end
	for section: string, list: { Values.Row } in shared do
		if not Values.Equal(list, sharedSections[section]) then
			current:Share(SHARED_PREFIX .. section, list)
		end
	end
	sharedSections = shared
end

local function copyEnabled(): boolean
	local options: Types.Options? = if deneb then deneb.options else nil

	return options ~= nil and options.keepConfigCopy ~= false
end

local function copyKey(): string
	return (deneb :: any).options.environment
end

-- the newest version wins, whichever server writes it
local function writeCopy(newVersion: number, newRows: { Values.Row }): ()
	task.delay(math.random() * COPY_DELAY, function(): ()
		if version ~= newVersion then
			return
		end

		local success: boolean, message: any = pcall(function(): ()
			DataStoreService:GetDataStore(COPY_STORE):UpdateAsync(copyKey(), function(old: any): any
				if type(old) == "table" and type(old.version) == "number" and old.version >= newVersion then
					return nil
				end

				return {
					rows = newRows,
					version = newVersion,
				}
			end)
		end)
		if not success and not RunService:IsStudio() then
			warn(`[Deneb] the copy of the configs could not be saved: {message}`)
		end
	end)
end

local function readCopy(): ()
	local success: boolean, copy: any = pcall(function(): any
		return DataStoreService:GetDataStore(COPY_STORE):GetAsync(copyKey())
	end)
	-- (Deneb may have answered meanwhile)
	if not success or version ~= 0 or ready then
		return
	end

	if type(copy) == "table" and type(copy.version) == "number" and type(copy.rows) == "table" then
		version = copy.version
		useRows(copy.rows)
		shareRows()
		warn("[Deneb] Deneb does not answer: the configs come from their last copy")
	end
end

function Configs:StartServer(newDeneb: Types.Deneb): ()
	deneb = newDeneb
end

function Configs:Collect(): any
	local problems: { { key: string, message: string } } = {}
	local function add(list: { [string]: string }): ()
		for key: string, message: string in list do
			if #problems < MAX_PROBLEMS then
				table.insert(problems, {
					key = key,
					message = message,
				})
			end
		end
	end
	add(rowProblems)
	for _section: string, list: { [string]: string } in bindingProblems do
		add(list)
	end

	local defaults: { Values.Row }? = nil
	if wantDefaults then
		wantDefaults = false
		local tables: { [string]: { [any]: any } } = {}
		for section: string, binding: Binding in bindings do
			tables[section] = binding.defaults
		end
		local flattened: { Values.Row }, skipped: number = Values.Flatten(tables)
		defaults = flattened
		if skipped > 0 then
			warn(`[Deneb] {skipped} config values cannot be rows (functions, instances, ...) and stay in the code only`)
		end
	end

	return {
		defaults = defaults,
		problems = problems,
		version = version,
	}
end

function Configs:Apply(answer: any): ()
	if answer.missing then
		if not missingWarned then
			missingWarned = true
			warn(`[Deneb] there is no config tab "{copyKey()}": the game uses its own values`)
		end
		ready = true

		return
	end

	missingWarned = false
	if type(answer.rows) == "table" and type(answer.version) == "number" then
		version = answer.version
		useRows(answer.rows)
		shareRows()
		if copyEnabled() then
			writeCopy(version, rows)
		end
		if deneb then
			deneb:SyncNow() -- (the panel sees at once that this server has it)
		end
	end
	ready = true

	if answer.wantDefaults then
		wantDefaults = true
		if deneb then
			deneb:SyncNow()
		end
	end
end

function Configs:Failed(data: any, _reason: string, retry: boolean): ()
	if data.defaults and retry then
		wantDefaults = true
	end
	if not ready and not copyRead and copyEnabled() then
		copyRead = true
		task.spawn(readCopy)
	end
end

-- --- client ---

function Configs:StartClient(newDeneb: Types.Deneb): ()
	deneb = newDeneb
	newDeneb:ObserveShared(SHARED_PREFIX, function(name: string, list: any): ()
		sections[name:sub(#SHARED_PREFIX + 1)] = list
		local all: { Values.Row } = {}
		for _section: string, sectionRows: { Values.Row } in sections do
			table.move(sectionRows, 1, #sectionRows, #all + 1, all)
		end
		useRows(all)
	end)
end

return Configs

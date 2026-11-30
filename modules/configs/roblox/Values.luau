--!strict
local HttpService = game:GetService("HttpService")

-- Between the rows of a config tab (JSON) and Luau values, and laying rows over a table of the game.

export type Row = {
	client: boolean?, -- players' clients get it too
	key: string, -- "economy.sellMultiplier", "levels.1.price"
	type: string, -- number, string, boolean, color, vector3, enum or json
	value: any, -- as JSON
}

local MAX_ROWS: number = 5_000 -- the limits of a tab (modules/configs/shared/rows.ts)
local MAX_VALUE: number = 50_000
local MAX_BYTES: number = 750_000

local Values = {}

local function isPlainTable(value: any): boolean
	return type(value) == "table" and getmetatable(value) == nil
end

-- a copy of the plain tables inside; everything else (instances, functions, tables with a metatable) stays the same
function Values.Copy(value: any): any
	if not isPlainTable(value) then
		return value
	end

	local copy: { [any]: any } = {}
	for key: any, child: any in value do
		copy[key] = Values.Copy(child)
	end

	return copy
end

function Values.Equal(left: any, right: any): boolean
	if left == right then
		return true
	end
	if not isPlainTable(left) or not isPlainTable(right) then
		return false
	end

	for key: any, value: any in left do
		if not Values.Equal(value, right[key]) then
			return false
		end
	end
	for key: any in right do
		if left[key] == nil then
			return false
		end
	end

	return true
end

-- a row's value for Luau; nil when it is not valid
function Values.Decode(row: Row): any
	local value: any = row.value
	if row.type == "color" then
		local success: boolean, color: any = pcall(Color3.fromHex, value)

		return if success then color else nil
	elseif row.type == "vector3" then
		return if type(value) == "table" then Vector3.new(value[1], value[2], value[3]) else nil
	elseif row.type == "enum" then
		local success: boolean, item: any = pcall(function(): any
			local parts: { string } = value:split(".")

			return (Enum :: any)[parts[2]][parts[3]]
		end)

		return if success then item else nil
	elseif row.type == "json" then
		return if type(value) == "table" then Values.Copy(value) else nil
	end

	return if type(value) == row.type then value else nil
end

-- which key of the table a part of a path means: "1" is the number 1 unless the table has it as a text
function Values.ResolveKey(parent: { [any]: any }, part: string): any
	if parent[part] ~= nil then
		return part
	end

	local number: number? = tonumber(part)

	return if number and tostring(number) == part and part:match("^%d+$") then number else part
end

-- Sets one value inside a table, making the tables on the way. Returns what is wrong, if anything: the table keeps its
-- own value then, so a mistake in the panel never hands the game's code a value of a type it does not expect
function Values.SetPath(root: { [any]: any }, path: { string }, value: any): string?
	local parent: { [any]: any } = root
	for index: number = 1, #path - 1 do
		local key: any = Values.ResolveKey(parent, path[index])
		local child: any = parent[key]
		if child == nil then
			child = {}
			parent[key] = child
		elseif not isPlainTable(child) then
			return `"{path[index]}" is a {typeof(child)} in the game's code, not a table`
		end
		parent = child
	end

	local key: any = Values.ResolveKey(parent, path[#path])
	local current: any = parent[key]
	if current ~= nil and typeof(current) ~= typeof(value) then
		return `the game's code expects a {typeof(current)} here, this is a {typeof(value)}`
	end
	if typeof(current) == "EnumItem" and current.EnumType ~= value.EnumType then
		return `the game's code expects a {current.EnumType} here, this is a {value.EnumType}`
	end
	parent[key] = value

	return nil
end

-- Makes `target` the same as `wanted`, inside the same tables (code that keeps a reference to them sees the new
-- values). Returns false when something had to change inside a frozen table
function Values.Reconcile(target: { [any]: any }, wanted: { [any]: any }): boolean
	local complete: boolean = true
	local frozen: boolean = table.isfrozen(target)
	for key: any, value: any in wanted do
		local current: any = target[key]
		if isPlainTable(current) and isPlainTable(value) then
			complete = Values.Reconcile(current, value) and complete
		elseif current ~= value then
			if frozen then
				complete = false
			else
				target[key] = value
			end
		end
	end

	local extra: { any } = {}
	for key: any in target do
		if wanted[key] == nil then
			table.insert(extra, key)
		end
	end
	if frozen and #extra > 0 then
		return false
	end
	for _index: number, key: any in extra do
		target[key] = nil
	end

	return complete
end

local function isList(value: { [any]: any }): boolean
	local count: number = 0
	for _key: any in value do
		count += 1
	end

	return count == #value
end

local function isListOfSimpleValues(value: { [any]: any }): boolean
	if not isList(value) then
		return false
	end

	for _index: number, item: any in value do
		if type(item) ~= "number" and type(item) ~= "string" and type(item) ~= "boolean" then
			return false
		end
	end

	return true
end

-- a Luau value as the type and the value of a row; nil when a row cannot hold it (it stays in the game's code)
local function encode(value: any): (string?, any)
	local kind: string = typeof(value)
	if kind == "number" then
		local number: number = value
		if number == number and math.abs(number) ~= math.huge then
			return "number", number
		end
	elseif kind == "string" then
		if #value <= MAX_VALUE and utf8.len(value) then
			return "string", value
		end
	elseif kind == "boolean" then
		return "boolean", value
	elseif kind == "Color3" then
		return "color", `#{value:ToHex():lower()}`
	elseif kind == "Vector3" then
		return "vector3", { value.X, value.Y, value.Z }
	elseif kind == "EnumItem" then
		return "enum", tostring(value)
	elseif kind == "table" and isPlainTable(value) and isListOfSimpleValues(value) then
		return "json", value
	end

	return nil, nil
end

-- A table of the game as rows. Lists of simple values are one row, other tables are walked through. Returns also how
-- many values were left out (functions, instances, names with a dot, ... or no room)
function Values.Flatten(tables: { [string]: { [any]: any } }): ({ Row }, number)
	local rows: { Row } = {}
	local skipped: number = 0
	local bytes: number = 2

	local function visit(path: string, value: any): ()
		local kind: string?, encoded: any = encode(value)
		if kind then
			local row: Row = {
				key = path,
				type = kind,
				value = encoded,
			}
			local success: boolean, text: any = pcall(function(): string
				return HttpService:JSONEncode(row)
			end)
			-- (the panel adds two more fields to every row)
			if
				success
				and #text <= MAX_VALUE
				and #rows < MAX_ROWS
				and #path <= 200
				and bytes + #text + 40 <= MAX_BYTES
			then
				table.insert(rows, row)
				bytes += #text + 40
			else
				skipped += 1
			end

			return
		elseif not isPlainTable(value) then
			skipped += 1

			return
		end

		local keys: { any } = {}
		for key: any in value do
			local isName: boolean = type(key) == "string"
				and key ~= ""
				and key:match("^%s") == nil
				and key:match("%s$") == nil
				and key:match("[%.%c]") == nil
			if isName or (type(key) == "number" and key >= 0 and key % 1 == 0) then
				table.insert(keys, key)
			else
				skipped += 1
			end
		end
		table.sort(keys, function(left: any, right: any): boolean
			if type(left) ~= type(right) then
				return type(left) == "number"
			end

			return left < right
		end)
		for _index: number, key: any in keys do
			visit(`{path}.{if type(key) == "number" then string.format("%d", key) else key}`, value[key])
		end
	end

	local names: { string } = {}
	for name: string in tables do
		table.insert(names, name)
	end
	table.sort(names)
	for _index: number, name: string in names do
		visit(name, tables[name])
	end

	return rows, skipped
end

return Values

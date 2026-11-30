--!strict
local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")

local Types = require(script.Parent.Types)

-- Requests to Deneb. A dead host makes every request wait for Roblox's own timeout, so once requests keep failing
-- (FAILS_TO_DOWN within FAILS_WINDOW seconds) Deneb counts as down for DOWN_SECONDS: requests fail at once, without
-- being sent, and every caller can go on. The loop is always sent (force), so it finds Deneb again. One failure (a
-- dropped connection, a 5xx) is only tried again.

local READ_PATIENCE: number = 10 -- seconds a GET may take (a write waits for its answer)
local DOWN_SECONDS: number = 30
local FAILS_TO_DOWN: number = 3
local FAILS_WINDOW: number = 15
local RETRY_SECONDS: { number } = { 0.5, 1.5 } -- the waits before the next tries
-- refusals that come from the setup, not from the request: what to do about them
local SETUP_HINTS: { [string]: string } = {
	https_required = 'Deneb only takes requests over HTTPS. To test on this computer, start Deneb with "npm run local"; '
		.. 'everywhere else "host" in DenebConfig must be its https:// address',
	wrong_environment = "the sync key in the secret only works in another environment than the one in DenebConfig",
	wrong_key = "the secret holds a wrong or revoked key; it needs a sync key (dnb_server_...) from the panel",
}
-- Studio has no job ID; every Studio server counts on its own
local JOB_ID: string = if game.JobId ~= "" then game.JobId else `studio-{HttpService:GenerateGUID(false)}`

local Http = {}

local options: Types.Options? = nil
local downUntil: number = 0
local failures: { number } = {} -- when the last requests failed
local warned: { [string]: boolean } = {}

local function warnOnce(message: string): ()
	if not warned[message] then
		warned[message] = true
		warn(`[Deneb] {message}`)
	end
end

local function noteFailure(): ()
	local now: number = os.clock()
	table.insert(failures, now)
	while failures[1] and now - failures[1] > FAILS_WINDOW do
		table.remove(failures, 1)
	end

	if #failures >= FAILS_TO_DOWN then
		table.clear(failures)
		downUntil = now + DOWN_SECONDS
	end
end

-- sends one request: "ok" or "status" with the response, "failed" (no answer), "slow" (a read past its patience)
local function send(method: string, url: string, headers: { [string]: any }, body: string?): (string, any)
	local finished: boolean, success: boolean, response: any = false, false, nil
	task.spawn(function(): ()
		success, response = pcall(function(): any
			return HttpService:RequestAsync({
				Body = body,
				Headers = headers,
				Method = method,
				Url = url,
			} :: any)
		end)
		finished = true
	end)

	local startedAt: number = os.clock()
	while not finished do
		if method == "GET" and os.clock() - startedAt >= READ_PATIENCE then
			return "slow", nil
		end
		task.wait()
	end

	if not success then
		return "failed", response
	end

	return if response.Success then "ok" else "status", response
end

-- the parts of the configuration every request needs; nil and the reason when something is missing
local function prepare(current: Types.Options): ({ [string]: any }?, string?)
	-- (the key must never travel unencrypted; only a Deneb on this computer may use http://)
	local isLocal: boolean = current.host:match("^http://localhost:%d+$") ~= nil
		or current.host:match("^http://127%.0%.0%.1:%d+$") ~= nil
	if current.host:find("TO_CHANGE", 1, true) then
		warnOnce('"host" in DenebConfig is not set yet')

		return nil, "not_configured"
	end
	if not current.host:match("^https://[^/]+$") and not (RunService:IsStudio() and isLocal) then
		warnOnce(`"host" in DenebConfig must be "https://<address>" without a path, it is "{current.host}"`)

		return nil, "not_configured"
	end

	local success: boolean, secret: any = pcall(function(): any
		return HttpService:GetSecret(current.secretName)
	end)
	if not success then
		warnOnce(
			`the secret "{current.secretName}" is missing (Creator Dashboard > Secrets; in Studio: Game Settings > Security > Local Secrets)`
		)

		return nil, "secret_missing"
	end

	return {
		["Content-Type"] = "application/json",
		["X-Deneb-Api-Level"] = tostring(current.apiLevel or 1),
		["X-Deneb-Environment"] = current.environment,
		["X-Deneb-Job"] = JOB_ID,
		["X-Deneb-Key"] = secret,
		["X-Deneb-Place"] = tostring(game.PlaceId),
		["X-Deneb-Place-Version"] = tostring(game.PlaceVersion),
	},
		nil
end

local function decode(text: string): any
	local success: boolean, value: any = pcall(function(): any
		return HttpService:JSONDecode(text)
	end)

	return if success then value else nil
end

function Http.Configure(newOptions: Types.Options): ()
	options = newOptions
end

-- Returns true and the answer, or false, the details and the reason; the last value tells whether the same request may
-- work later (nothing was refused). force: also while Deneb counts as down
function Http.Request(method: string, path: string, body: any?, force: boolean?): (boolean, any, string?, boolean)
	local current: Types.Options? = options
	if not current then
		return false, nil, "not_started", true
	end

	local headers: { [string]: any }?, problem: string? = prepare(current)
	if not headers then
		return false, nil, problem, true
	end

	local encoded: string? = nil
	if body ~= nil then
		local success: boolean, value: any = pcall(function(): string
			return HttpService:JSONEncode(body)
		end)
		if not success then
			warn(`[Deneb] {method} {path}: the body cannot be sent ({value})`)

			return false, nil, "invalid_request", false
		end

		encoded = value
	end

	if not force and os.clock() < downUntil then
		return false, nil, "down", true
	end

	local url: string = current.host .. path
	local outcome: string, response: any = send(method, url, headers, encoded)
	for _index: number, seconds: number in RETRY_SECONDS do
		if not (outcome == "failed" or (outcome == "status" and response.StatusCode >= 500)) then
			break
		end
		task.wait(seconds)
		outcome, response = send(method, url, headers, encoded)
	end

	if outcome == "slow" then
		noteFailure()
		warn(`[Deneb] {method} {path} took too long`)

		return false, nil, "slow", true
	end

	if outcome == "failed" then
		noteFailure()
		warn(`[Deneb] {method} {path} failed: {response}`)

		return false, nil, "request_failed", true
	end

	local value: any = decode(response.Body)
	if outcome == "ok" then
		if value == nil then
			return false, nil, "invalid_answer", true
		end
		downUntil = 0

		return true, value, nil, false
	end

	local status: number = response.StatusCode
	local code: any = type(value) == "table" and value.code
	local reason: string = if type(code) == "string" then code else `http_{status}`
	if status >= 500 then
		noteFailure()
	end
	-- (somebody fixes a wrong setup, so what was sent may work later)
	local hint: string? = SETUP_HINTS[reason]
	local mayWorkLater: boolean = status >= 500 or status == 401 or status == 429 or hint ~= nil
	if force and not mayWorkLater then
		-- the loop itself is only refused when the setup is wrong (another program at this address, a proxy, ...) or its
		-- data is: that would be refused again
		mayWorkLater = status ~= 400 and status ~= 413 and status ~= 422
	end
	-- (a refused action is normal, its caller handles it; everything else must never fail silently)
	if force or status >= 500 or status == 401 or hint then
		warn(`[Deneb] {method} {path} was refused: HTTP {status} ({reason}){if hint then `: {hint}` else ""}`)
	end

	return false, value, reason, mayWorkLater
end

return Http

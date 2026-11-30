--!strict
local Players = game:GetService("Players")
local RunService = game:GetService("RunService")

local Types = require(script.Parent.Parent.Types)

-- Global leaderboards. Scores wait here for the next turn of the loop (only the newest one per player and board), and
-- the tops this server watches come back with it. Every environment has boards of its own.
--
-- Server:
--   Leaderboard:Set(player, "cash", 1200)       as often as you like; unchanged scores are not sent
--   Leaderboard:Watch("cash")                   keeps the top 100 here and shows it to this server's clients
--   Leaderboard:GetPlace(userId, "cash")        this player's place and score (asks Deneb, yields)
-- Server (a watched board) and client (a board its server watches):
--   Leaderboard:GetTop("cash")                  the top 100, best first
--   Leaderboard:ObserveTop("cash", function(entries) ... end)
--
-- A board appears in the panel with its first score. There you choose whether the higher or the lower score is better,
-- and whether the latest or the best score counts.

export type Entry = {
	displayName: string?, -- nil: this player has not joined since Deneb keeps the names
	name: string?,
	score: number,
	userId: number,
}
export type Place = { position: number, score: number }
export type Leaderboard = Types.Module & {
	GetPlace: (self: Leaderboard, userId: number, board: string) -> (boolean, Place?), -- false: Deneb did not answer
	GetTop: (self: Leaderboard, board: string) -> { Entry },
	ObserveTop: (self: Leaderboard, board: string, callback: (entries: { Entry }) -> ()) -> () -> (), -- returns its end
	Set: (self: Leaderboard, player: Player | number, board: string, score: number) -> (),
	Watch: (self: Leaderboard, board: string) -> (),
}

type Callback = (entries: { Entry }) -> ()
type Score = { board: string, revision: number, score: number, userId: number }

local MAX_SCORES: number = 4_000 -- in one turn (the limit of the server half)
local SHARED_PREFIX: string = "leaderboard/"

local Leaderboard: Leaderboard = {
	id = "leaderboard",
} :: any

local deneb: Types.Deneb? = nil
local lastRevision: number = 0
local waiting: { [string]: Score } = {} -- "<user ID>/<board>" -> the score to send
local known: { [number]: { [string]: number } } = {} -- user ID -> board -> the last score set
local watched: { [string]: string } = {} -- board -> the version of its top here
local tops: { [string]: { Entry } } = {}
local observers: { [string]: { [Callback]: boolean } } = {}

local function checkBoard(board: string): ()
	if #board > 40 or not board:match("^[%w_%-]+$") then
		error(`[Deneb] a board name has 1 to 40 letters, digits, _ or -, this one is "{board}"`, 3)
	end
end

local function setTop(board: string, entries: { Entry }): ()
	tops[board] = entries
	local callbacks: { [Callback]: boolean } = observers[board] or {}
	for callback: Callback in table.clone(callbacks) do
		if callbacks[callback] then
			task.spawn(callback, entries)
		end
	end
end

function Leaderboard:GetTop(board: string): { Entry }
	return tops[board] or {}
end

function Leaderboard:ObserveTop(board: string, callback: (entries: { Entry }) -> ()): () -> ()
	checkBoard(board)
	observers[board] = observers[board] or {}
	observers[board][callback] = true
	if tops[board] then
		task.spawn(callback, tops[board])
	end

	return function(): ()
		observers[board][callback] = nil
	end
end

-- --- server ---

function Leaderboard:Set(player: Player | number, board: string, score: number): ()
	checkBoard(board)
	if score ~= score or math.abs(score) == math.huge then
		error(`[Deneb] {score} cannot be a score`, 2)
	end

	local userId: number = if type(player) == "number" then player else player.UserId
	local scores: { [string]: number } = known[userId] or {}
	known[userId] = scores
	if scores[board] == score then
		return
	end
	scores[board] = score

	-- (Unix milliseconds, always growing: an older score that arrives late never replaces a newer one)
	lastRevision = math.max(DateTime.now().UnixTimestampMillis, lastRevision + 1)
	waiting[`{userId}/{board}`] = {
		board = board,
		revision = lastRevision,
		score = score,
		userId = userId,
	}
end

function Leaderboard:Watch(board: string): ()
	checkBoard(board)
	if RunService:IsServer() then
		watched[board] = watched[board] or ""
	end
end

function Leaderboard:GetPlace(userId: number, board: string): (boolean, Place?)
	checkBoard(board)
	if not deneb then
		return false, nil
	end

	local success: boolean, answer: any = deneb:Request("leaderboard", "GET", `place?userId={userId}&board={board}`)
	if not success then
		return false, nil
	end

	return true, if type(answer.position) == "number" then answer else nil
end

function Leaderboard:StartServer(newDeneb: Types.Deneb): ()
	deneb = newDeneb
	Players.PlayerRemoving:Connect(function(player: Player): ()
		-- (a moment later: the game may still set the last scores)
		task.delay(60, function(): ()
			if not Players:GetPlayerByUserId(player.UserId) then
				known[player.UserId] = nil
			end
		end)
	end)
end

function Leaderboard:Collect(): any
	local scores: { Score } = {}
	for key: string, score: Score in waiting do
		if #scores >= MAX_SCORES then
			break
		end
		table.insert(scores, score)
		waiting[key] = nil
	end
	if #scores == 0 and next(watched) == nil then
		return nil
	end

	return {
		scores = scores,
		seen = table.clone(watched),
	}
end

function Leaderboard:Apply(answer: any): ()
	if type(answer.boards) ~= "table" then
		return
	end

	for board: string, top: any in answer.boards do
		if watched[board] and type(top.entries) == "table" then
			watched[board] = top.version
			setTop(board, top.entries)
			if deneb then
				deneb:Share(SHARED_PREFIX .. board, top.entries)
			end
		end
	end
end

function Leaderboard:Failed(data: any, _reason: string, retry: boolean): ()
	for _index: number, score: Score in data.scores do
		local key: string = `{score.userId}/{score.board}`
		if retry then
			-- (a newer one may already wait)
			waiting[key] = waiting[key] or score
		elseif not waiting[key] and known[score.userId] then
			known[score.userId][score.board] = nil -- (the next Set sends it again)
		end
	end
end

-- --- client ---

function Leaderboard:StartClient(newDeneb: Types.Deneb): ()
	deneb = newDeneb
	newDeneb:ObserveShared(SHARED_PREFIX, function(name: string, entries: any): ()
		setTop(name:sub(#SHARED_PREFIX + 1), entries or {})
	end)
end

return Leaderboard

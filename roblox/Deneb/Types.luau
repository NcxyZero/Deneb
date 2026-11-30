--!strict
-- The types of the Deneb package, for the game and for the Luau halves of modules.

-- DenebConfig.luau (a server-only file of the game) returns this
export type Options = {
	apiLevel: number?, -- the level of the game's code (default 1); modules may treat older servers differently
	environment: string, -- "production", "dev", ...: the config tab and the data this place uses
	host: string, -- the address of Deneb: "https://1.2.3.4:8443" or "https://deneb.example.com"
	keepConfigCopy: boolean?, -- false: no copy of the published configs in a DataStore for when Deneb is down
	secretName: string, -- the name of the experience secret with the game's server key
}

-- The Luau half of a module: modules/<id>/init.luau returns one. Everything but `id` is optional
export type Module = {
	id: string,
	-- once, when Deneb starts on this side
	StartServer: ((self: any, deneb: Deneb) -> ())?,
	StartClient: ((self: any, deneb: Deneb) -> ())?,
	-- Server, every turn of the loop. Collect returns what to send (nil: nothing, and then Apply is not called) and
	-- must not yield
	Collect: ((self: any) -> any)?,
	-- the answer of the module's server half
	Apply: ((self: any, answer: any) -> ())?,
	-- what Collect returned did not arrive. retry: it may work later (Deneb is down), so put it back; false: Deneb
	-- refused it
	Failed: ((self: any, data: any, reason: string, retry: boolean) -> ())?,
}

export type Deneb = {
	-- server: Start(DenebConfig); client: Start(). Call it once on each side
	Start: (self: Deneb, options: Options?) -> (),

	-- server only:
	options: Options?,
	-- whether the last turn of the loop reached Deneb
	IsOnline: (self: Deneb) -> boolean,
	-- the next turn comes at once
	SyncNow: (self: Deneb) -> (),
	-- Calls a game route of a module, at once, and yields. Returns true and the answer, or false, the answer's details
	-- (if any) and the reason: the code the module gave, or what went wrong ("down", "request_failed", "http_500", ...).
	-- A request is tried again after a failure, so give every action an ID that the module can recognise (context.once)
	Request: (self: Deneb, moduleId: string, method: string, path: string, body: any?) -> (boolean, any, string?),
	-- Deletes a player's data in every module (a reset command, an erasure request); yields
	DeletePlayer: (self: Deneb, userId: number) -> (boolean, string?),
	-- Shows a value (anything JSON can hold; nil removes it) to every client under a name. Only put there what every
	-- player may see
	Share: (self: Deneb, name: string, value: any) -> boolean,

	-- client only: calls back with every shared value whose name starts with the prefix, now and when it changes (nil:
	-- it was removed)
	ObserveShared: (self: Deneb, prefix: string, callback: (name: string, value: any) -> ()) -> (),
}

return {}

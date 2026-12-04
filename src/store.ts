// The one Durable Object's work: it keeps every reporting server and every card, answers pass
// lookups, and is the only thing that edits cards and renames channels (in alarm()).
//
// It is written against a small storage interface instead of the Durable Object itself, so the
// tests run it on Node's SQLite. src/index.ts wraps it in the real Durable Object.
import {
	channelName,
	channelStatus,
	flipsAt,
	hashCard,
	network,
	renderCard,
	serverKey,
	stateOf,
	ENDING_WINDOW,
	ONLINE_WINDOW,
	type Beat,
	type State,
	type Status,
} from './card.js';
import { channelNameOf, DiscordError, editMessage, renameChannel } from './discord.js';

export const LIMITS = {
	/** Servers kept at once. Past it, only a server that is silent and has no card makes room. */
	servers: 20_000,
	/** Servers kept per network (an IPv4 address, or an IPv6 /64). */
	serversPerNet: 16,
	cards: 50_000,
	cardsPerGuild: 25,
	cardsPerServer: 2,
	/** Servers silent this long are deleted when no card follows them... */
	retention: 7 * 86_400_000,
	/** ...and this long even when cards do; those cards stop updating, red. */
	cardedRetention: 30 * 86_400_000,
	/** A lookup offers servers heard from within this long, the most recent first. */
	listedFor: 86_400_000,
	listed: 100,
	/** One rename per channel per 5 minutes: Discord allows 2 per 10 minutes. */
	renameEvery: 300_000,
	/** The least time between two edits of one card. The game never beats faster than 10 s. */
	editGap: 10_000,
	/**
	 * Cards handled per alarm, and how many at once. Each needs up to three Discord calls and
	 * alarms come at most once a second, which keeps the bot under Discord's 50 calls a second.
	 */
	batch: 12,
	parallel: 4,
	/** After a failure Discord may recover from. */
	retry: 30_000,
	/** A card the bot cannot reach is tried this often, and forgotten after a day of it. */
	unreachableRetry: 15 * 60_000,
	forgetAfter: 86_400_000,
	/** How often a full Discord server or game server may have its cards checked for deletions. */
	confirmEvery: 60_000,
	pruneEvery: 3_600_000,
};

/** As much of a Durable Object's SQL storage as this uses. */
export interface Sql {
	exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}
export interface Storage {
	sql: Sql;
	getAlarm(): Promise<number | null>;
	setAlarm(at: number): Promise<void>;
}

export interface BeatRecord {
	ip: string;
	beat: Beat;
	passHash: string;
	ending: boolean;
	/** When the Worker received it. */
	at: number;
}
export interface Listed {
	key: string;
	beat: Beat;
	beatAt: number;
	ending: boolean;
}
/** Whether a card may go in a channel, or which limit stops it. */
export type Room = 'ok' | 'guild' | 'server' | 'full';
export interface CardCommit {
	channelId: string;
	guildId: string;
	messageId: string;
	serverKey: string;
	shown: string;
	state: State;
	want: Status;
	/** Whether the bot may rename the channel (Manage Channel there), from Discord's interaction. */
	renames: boolean;
}
/** `gone`: the server stopped being listed between the lookup and the card being stored. */
export type CommitResult =
	{ ok: true; previous: string | null } | { ok: false; room: Exclude<Room, 'ok'> | 'gone' };

/** What the Worker calls, over Durable Object RPC. */
export interface TrackerApi {
	recordBeat(r: BeatRecord): Promise<'stored' | 'stale' | 'full'>;
	lookup(q: { passHash: string; key?: string; now: number }): Promise<Listed[]>;
	room(guildId: string, channelId: string, serverKey: string): Promise<Room>;
	confirm(limit: { serverKey: string } | { guildId: string }, channelId: string): Promise<void>;
	commitCard(c: CardCommit): Promise<CommitResult>;
}

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS servers (
		key TEXT PRIMARY KEY,
		net TEXT NOT NULL,
		pass_hash TEXT NOT NULL,
		beat TEXT NOT NULL,
		beat_at INTEGER NOT NULL,
		ending INTEGER NOT NULL
	)`,
	// A heartbeat changes beat_at on every row it touches, so beat_at is in one index only: each
	// index holding a changed column is another row written.
	'CREATE INDEX IF NOT EXISTS servers_by_pass ON servers (pass_hash)',
	'CREATE INDEX IF NOT EXISTS servers_by_net ON servers (net)',
	'CREATE INDEX IF NOT EXISTS servers_beat_at ON servers (beat_at)',
	// shown: the hash of what the message holds. state: the colour it shows. want: the channel
	// status it should show; status: the one last applied. renames: whether the bot may rename
	// the channel; rename_after: the soonest it may be renamed again. dirty counts up on every
	// relevant heartbeat, so an alarm that edited from an older one leaves it set. served_at orders
	// the work so every card gets its turn. failing_since: when the bot first could not reach it.
	`CREATE TABLE IF NOT EXISTS cards (
		channel_id TEXT PRIMARY KEY,
		guild_id TEXT NOT NULL,
		message_id TEXT NOT NULL,
		server_key TEXT NOT NULL,
		shown TEXT NOT NULL,
		state TEXT NOT NULL,
		want TEXT NOT NULL,
		status TEXT,
		renames INTEGER NOT NULL DEFAULT 1,
		rename_after INTEGER NOT NULL DEFAULT 0,
		retry_at INTEGER NOT NULL DEFAULT 0,
		dirty INTEGER NOT NULL DEFAULT 0,
		served_at INTEGER NOT NULL DEFAULT 0,
		failing_since INTEGER
	)`,
	'CREATE INDEX IF NOT EXISTS cards_server ON cards (server_key)',
	'CREATE INDEX IF NOT EXISTS cards_guild ON cards (guild_id)',
	'CREATE INDEX IF NOT EXISTS cards_served ON cards (served_at)',
	'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)',
];

interface DueCard {
	channel_id: string;
	message_id: string;
	server_key: string;
	shown: string;
	status: string | null;
	renames: number;
	rename_after: number;
	dirty: number;
	failing_since: number | null;
	beat: string | null;
	beat_at: number | null;
	ending: number | null;
}

const one = <T>(rows: T[]): T | undefined => rows[0];
const CARD_COLUMNS = `c.channel_id, c.message_id, c.server_key, c.shown, c.status, c.renames,
	c.rename_after, c.dirty, c.failing_since, s.beat, s.beat_at, s.ending
	FROM cards c LEFT JOIN servers s ON s.key = c.server_key`;
const MINE = 'WHERE channel_id = ? AND message_id = ?';

export class TrackerCore implements TrackerApi {
	/** When each limit's cards were last checked for deletions (confirm). Memory only. */
	private readonly confirmed = new Map<string, number>();

	constructor(
		private readonly storage: Storage,
		private readonly token: () => string | undefined,
		private readonly clock: () => number = Date.now,
	) {
		for (const statement of SCHEMA) storage.sql.exec(statement);
	}

	private get sql(): Sql {
		return this.storage.sql;
	}

	private count(query: string, ...values: unknown[]): number {
		return one(this.sql.exec<{ n: number }>(query, ...values).toArray())?.n ?? 0;
	}

	async recordBeat(r: BeatRecord): Promise<'stored' | 'stale' | 'full'> {
		const key = serverKey(r.ip, r.beat.port);
		const json = JSON.stringify(r.beat);
		const old = one(
			this.sql
				.exec<{ beat: string; beat_at: number; pass_hash: string }>(
					'SELECT beat, beat_at, pass_hash FROM servers WHERE key = ?',
					key,
				)
				.toArray(),
		);
		// Heartbeats can overtake each other on the way in; an older one never replaces a newer.
		if (old && old.beat_at > r.at) return 'stale';
		const net = network(r.ip);
		if (!old && !this.makeRoom(net)) return 'full';
		const ending = r.ending ? 1 : 0;
		if (!old)
			this.sql.exec(
				'INSERT INTO servers (key, net, pass_hash, beat, beat_at, ending) VALUES (?, ?, ?, ?, ?, ?)',
				key,
				net,
				r.passHash,
				json,
				r.at,
				ending,
			);
		// The usual heartbeat names only the columns it changes, so the pass index is left alone.
		else if (old.pass_hash === r.passHash)
			this.sql.exec(
				'UPDATE servers SET beat = ?, beat_at = ?, ending = ? WHERE key = ?',
				json,
				r.at,
				ending,
				key,
			);
		else
			this.sql.exec(
				'UPDATE servers SET pass_hash = ?, beat = ?, beat_at = ?, ending = ? WHERE key = ?',
				r.passHash,
				json,
				r.at,
				ending,
				key,
			);
		// A heartbeat that changes nothing shown (most of them only move the uptime) edits nothing,
		// unless a card is red and this brings it back.
		const woken = this.sql
			.exec(
				`UPDATE cards SET dirty = dirty + 1
				 WHERE server_key = ? AND (? = 1 OR state <> 'online') RETURNING channel_id`,
				key,
				!old || old.beat !== json ? 1 : 0,
			)
			.toArray();
		const now = this.clock();
		if (woken.length) await this.wake(now + 1_000);
		else if (this.count('SELECT COUNT(*) AS n FROM cards WHERE server_key = ?', key))
			// An "ending" heartbeat brings the moment the card turns red forward.
			await this.wake(flipsAt(r.at, r.ending));
		else if ((await this.storage.getAlarm()) === null) await this.wake(now + LIMITS.pruneEvery);
		return 'stored';
	}

	/**
	 * Makes room for a new server from `net`, or says there is none. Only a server that is silent
	 * and that no card follows ever gives way, so a newcomer, however many, can never push out a
	 * server that is still reporting or one that someone tracks.
	 */
	private makeRoom(net: string): boolean {
		const silent = this.clock() - ONLINE_WINDOW;
		const evict = (where: string, ...values: unknown[]) =>
			this.sql
				.exec(
					`DELETE FROM servers WHERE key = (
					   SELECT key FROM servers s WHERE ${where} AND s.beat_at < ?
					   AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.server_key = s.key)
					   ORDER BY beat_at LIMIT 1) RETURNING key`,
					...values,
					silent,
				)
				.toArray().length > 0;
		if (
			this.count('SELECT COUNT(*) AS n FROM servers WHERE net = ?', net) >=
				LIMITS.serversPerNet &&
			!evict('s.net = ?', net)
		)
			return false;
		if (this.count('SELECT COUNT(*) AS n FROM servers') >= LIMITS.servers)
			return evict('1 = 1');
		return true;
	}

	/**
	 * The servers using a pass, heard from within the last day. Nothing is recorded about a
	 * lookup, whether or not the pass finds anything.
	 */
	async lookup(q: { passHash: string; key?: string; now: number }): Promise<Listed[]> {
		const listedSince = q.now - LIMITS.listedFor;
		type Row = { key: string; beat: string; beat_at: number; ending: number };
		const rows = (
			q.key
				? this.sql.exec<Row>(
						`SELECT key, beat, beat_at, ending FROM servers
						 WHERE pass_hash = ? AND key = ? AND beat_at > ?`,
						q.passHash,
						q.key,
						listedSince,
					)
				: this.sql.exec<Row>(
						`SELECT key, beat, beat_at, ending FROM servers
						 WHERE pass_hash = ? AND beat_at > ? ORDER BY beat_at DESC LIMIT ?`,
						q.passHash,
						listedSince,
						LIMITS.listed,
					)
		).toArray();
		return rows.map((row) => ({
			key: row.key,
			beat: JSON.parse(row.beat) as Beat,
			beatAt: row.beat_at,
			ending: row.ending === 1,
		}));
	}

	/** Whether a card may go in this channel; replacing the channel's own card always fits. */
	async room(guildId: string, channelId: string, key: string): Promise<Room> {
		const others = (where: string, ...values: unknown[]) =>
			this.count(
				`SELECT COUNT(*) AS n FROM cards WHERE channel_id <> ? AND ${where}`,
				channelId,
				...values,
			);
		if (others('guild_id = ?', guildId) >= LIMITS.cardsPerGuild) return 'guild';
		if (others('server_key = ?', key) >= LIMITS.cardsPerServer) return 'server';
		if (others('1 = 1') >= LIMITS.cards) return 'full';
		return 'ok';
	}

	/**
	 * Before a limit refuses a new card, checks that the cards holding it still exist: a card
	 * someone deleted in Discord is otherwise only noticed at its next edit, which for a quiet
	 * server can be hours away. Each is shown again as it is; one that is gone is forgotten.
	 * A limit is checked at most once a minute, and never a card that was edited in the last few
	 * seconds or that the bot cannot reach, so repeating the command cannot multiply Discord calls.
	 */
	async confirm(
		limit: { serverKey: string } | { guildId: string },
		channelId: string,
	): Promise<void> {
		const token = this.token();
		const now = this.clock();
		if (!token || now < this.meta('hold_until')) return;
		const [column, value] =
			'serverKey' in limit ? ['server_key', limit.serverKey] : ['guild_id', limit.guildId];
		for (const [k, at] of this.confirmed)
			if (now - at >= LIMITS.confirmEvery) this.confirmed.delete(k);
		if (this.confirmed.has(`${column}:${value}`)) return;
		this.confirmed.set(`${column}:${value}`, now);
		const cards = this.sql
			.exec<DueCard>(
				`SELECT ${CARD_COLUMNS} WHERE c.${column} = ? AND c.channel_id <> ?
				 AND c.retry_at <= ? AND c.failing_since IS NULL`,
				value,
				channelId,
				now,
			)
			.toArray();
		// Claimed before the first call goes out, so a second check cannot take the same cards.
		this.sql.exec(
			`UPDATE cards SET retry_at = ? WHERE ${column} = ? AND channel_id <> ?
			 AND retry_at <= ? AND failing_since IS NULL`,
			now + LIMITS.editGap,
			value,
			channelId,
			now,
		);
		for (let i = 0; i < cards.length; i += LIMITS.parallel) {
			const waits = await Promise.all(
				cards
					.slice(i, i + LIMITS.parallel)
					.map((card) => this.refresh(card, token, now, true)),
			);
			const wait = Math.max(0, ...waits);
			if (wait > 0) {
				this.setMeta('hold_until', now + wait);
				await this.wake(now + wait);
				return;
			}
		}
	}

	/**
	 * Stores a card the Worker has just posted, replacing the channel's earlier one, whose message
	 * ID comes back for deleting. The channel's rename history stays, so replacing a card cannot
	 * get round the rename limit.
	 */
	async commitCard(c: CardCommit): Promise<CommitResult> {
		const room = await this.room(c.guildId, c.channelId, c.serverKey);
		if (room !== 'ok') return { ok: false, room };
		// A server with no card can be replaced by a newcomer at any moment: no card without one.
		if (!this.count('SELECT COUNT(*) AS n FROM servers WHERE key = ?', c.serverKey))
			return { ok: false, room: 'gone' };
		const previous = one(
			this.sql
				.exec<{ message_id: string }>(
					'SELECT message_id FROM cards WHERE channel_id = ?',
					c.channelId,
				)
				.toArray(),
		);
		// Placing a card again in its channel also retries the channel name (status NULL), as
		// after someone allows Manage Channel there. rename_after is kept, so allowing and
		// disallowing it cannot rename a channel more often than the spacing lets it.
		this.sql.exec(
			`INSERT INTO cards (channel_id, guild_id, message_id, server_key, shown, state, want,
			   renames, dirty)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
			 ON CONFLICT (channel_id) DO UPDATE SET guild_id = excluded.guild_id,
			   message_id = excluded.message_id, server_key = excluded.server_key,
			   shown = excluded.shown, state = excluded.state, want = excluded.want, status = NULL,
			   renames = excluded.renames, retry_at = 0, dirty = 1, failing_since = NULL`,
			c.channelId,
			c.guildId,
			c.messageId,
			c.serverKey,
			c.shown,
			c.state,
			c.want,
			c.renames ? 1 : 0,
		);
		await this.wake(this.clock());
		return {
			ok: true,
			previous: previous && previous.message_id !== c.messageId ? previous.message_id : null,
		};
	}

	/**
	 * Brings cards up to date, the longest-waiting first: a newer heartbeat, a server gone
	 * silent, or a channel name waiting for its rename. Then sets the next alarm for whatever is
	 * due next.
	 */
	async alarm(): Promise<void> {
		const now = this.clock();
		this.prune(now);
		// Discord has told the whole bot to wait: nothing goes to it until then.
		const hold = this.meta('hold_until');
		if (now < hold) {
			await this.storage.setAlarm(hold);
			return;
		}
		const token = this.token();
		if (!token) {
			await this.storage.setAlarm(now + LIMITS.pruneEvery);
			return;
		}
		const due = this.sql
			.exec<DueCard>(
				`SELECT ${CARD_COLUMNS}
				 WHERE c.retry_at <= ? AND (c.dirty > 0
				   OR (c.state = 'online' AND (s.key IS NULL OR
				       s.beat_at + CASE WHEN s.ending = 1 THEN ? ELSE ? END <= ?))
				   OR (c.want IS NOT c.status AND c.renames = 1 AND c.rename_after <= ?))
				 ORDER BY c.served_at LIMIT ?`,
				now,
				ENDING_WINDOW,
				ONLINE_WINDOW,
				now,
				now,
				LIMITS.batch,
			)
			.toArray();
		for (let i = 0; i < due.length; i += LIMITS.parallel) {
			const waits = await Promise.all(
				due.slice(i, i + LIMITS.parallel).map((card) => this.refresh(card, token, now)),
			);
			const wait = Math.max(0, ...waits);
			if (wait > 0) {
				this.setMeta('hold_until', now + wait);
				await this.storage.setAlarm(now + wait);
				return;
			}
		}
		await this.schedule(now);
	}

	/** Returns how long the whole bot must wait, or 0. `force` edits even an unchanged card. */
	private async refresh(
		card: DueCard,
		token: string,
		now: number,
		force = false,
	): Promise<number> {
		const at = (retry: number) =>
			this.sql.exec(
				`UPDATE cards SET retry_at = ? ${MINE}`,
				retry,
				card.channel_id,
				card.message_id,
			);
		this.sql.exec(
			`UPDATE cards SET served_at = ? ${MINE}`,
			now,
			card.channel_id,
			card.message_id,
		);
		const beat = card.beat ? (JSON.parse(card.beat) as Beat) : null;
		const beatAt = card.beat_at ?? 0;
		const state = beat ? stateOf(beatAt, card.ending === 1, now) : 'offline';
		const payload = renderCard(beat, state, beatAt, card.server_key);
		const shown = await hashCard(payload);
		const want = channelStatus(beat, state);
		let edited = false;
		try {
			if (force || shown !== card.shown) {
				await editMessage(token, card.channel_id, card.message_id, payload);
				edited = true;
			}
		} catch (error) {
			if (!(error instanceof DiscordError)) {
				at(now + LIMITS.retry);
				console.error(`servertracker: card edit failed: ${describe(error)}`);
				return 0;
			}
			if (error.status === 429) {
				if (error.global) return error.retryAfter;
				at(now + error.retryAfter);
				return 0;
			}
			// The token is not accepted (reset, or not yet set again): nothing is marked as shown,
			// and the whole bot waits before trying it again.
			if (error.status === 401) {
				console.error('servertracker: Discord refused the bot token');
				return LIMITS.unreachableRetry;
			}
			if (error.status === 404) {
				// The message or its channel is gone: forget the card.
				this.sql.exec(`DELETE FROM cards ${MINE}`, card.channel_id, card.message_id);
				return 0;
			}
			// 403: the bot cannot see the channel. 400 with 50083: an archived thread. Either may
			// be undone, so the card is tried again now and then, and forgotten after a day of it.
			if (error.status === 403 || error.code === 50083) {
				const since = card.failing_since ?? now;
				if (now - since >= LIMITS.forgetAfter)
					this.sql.exec(`DELETE FROM cards ${MINE}`, card.channel_id, card.message_id);
				else
					this.sql.exec(
						`UPDATE cards SET failing_since = ?, retry_at = ? ${MINE}`,
						since,
						now + LIMITS.unreachableRetry,
						card.channel_id,
						card.message_id,
					);
				return 0;
			}
			if (error.status >= 500) {
				at(now + LIMITS.retry);
				return 0;
			}
			// Discord refused this content. Trying it again would fail again; wait for a change.
			console.error(`servertracker: card refused: ${error.message}`);
		}
		// Done, unless another heartbeat arrived while this one was being shown.
		this.sql.exec(
			`UPDATE cards SET shown = ?, state = ?, want = ?, failing_since = NULL,
			   retry_at = MAX(retry_at, ?),
			   dirty = CASE WHEN dirty = ?
			     AND COALESCE((SELECT beat_at FROM servers WHERE key = ?), -1) = ? THEN 0
			     ELSE dirty + 1 END
			 ${MINE}`,
			shown,
			state,
			want,
			edited ? now + LIMITS.editGap : 0,
			card.dirty,
			card.server_key,
			card.beat_at ?? -1,
			card.channel_id,
			card.message_id,
		);
		if (want === card.status || !card.renames || card.rename_after > now) return 0;
		return this.rename(card, token, want, now);
	}

	private async rename(card: DueCard, token: string, want: Status, now: number): Promise<number> {
		const done = (status: string | null, after: number) =>
			this.sql.exec(
				`UPDATE cards SET status = ?, rename_after = ? ${MINE}`,
				status,
				after,
				card.channel_id,
				card.message_id,
			);
		try {
			const current = await channelNameOf(token, card.channel_id);
			const name = channelName(current, want);
			if (name !== current) await renameChannel(token, card.channel_id, name);
			done(want, now + LIMITS.renameEvery);
		} catch (error) {
			if (!(error instanceof DiscordError)) {
				done(card.status, now + LIMITS.retry);
				return 0;
			}
			if (error.status === 401) return LIMITS.unreachableRetry;
			if (error.status === 429) {
				if (error.global) return error.retryAfter;
				done(card.status, now + Math.max(error.retryAfter, LIMITS.renameEvery));
			} else if (error.status === 404) {
				this.sql.exec(`DELETE FROM cards ${MINE}`, card.channel_id, card.message_id);
			} else if (error.status >= 500) {
				done(card.status, now + LIMITS.retry);
			} else if (error.status === 403) {
				// No Manage Channel here (any more): no renames until the card is placed again.
				this.sql.exec(
					`UPDATE cards SET renames = 0 ${MINE}`,
					card.channel_id,
					card.message_id,
				);
			} else {
				// Discord refused this name: leave it until the status changes.
				done(want, now + LIMITS.renameEvery);
			}
		}
		return 0;
	}

	/** Sets the alarm for the soonest of: work left over, a card due to turn red, a rename, a prune. */
	private async schedule(now: number): Promise<void> {
		const next = one(
			this.sql
				.exec<{ at: number | null }>(
					`SELECT MIN(at) AS at FROM (
					   SELECT MAX(retry_at, ?) AS at FROM cards WHERE dirty > 0
					   UNION ALL
					   SELECT MAX(c.retry_at, s.beat_at + CASE WHEN s.ending = 1 THEN ? ELSE ? END)
					   FROM cards c JOIN servers s ON s.key = c.server_key WHERE c.state = 'online'
					   UNION ALL
					   SELECT MAX(retry_at, rename_after) FROM cards
					   WHERE want IS NOT status AND renames = 1)`,
					now,
					ENDING_WINDOW,
					ONLINE_WINDOW,
				)
				.toArray(),
		)?.at;
		const prune = this.meta('pruned_at') + LIMITS.pruneEvery;
		await this.storage.setAlarm(Math.max(now + 1_000, Math.min(next ?? prune, prune)));
	}

	/** Brings the alarm forward to `at`, never into a wait Discord asked for. */
	private async wake(at: number): Promise<void> {
		const when = Math.max(at, this.meta('hold_until'));
		const current = await this.storage.getAlarm();
		if (current === null || current > when) await this.storage.setAlarm(when);
	}

	private meta(k: string): number {
		return (
			one(this.sql.exec<{ v: number }>('SELECT v FROM meta WHERE k = ?', k).toArray())?.v ?? 0
		);
	}

	private setMeta(k: string, v: number): void {
		this.sql.exec(
			'INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v',
			k,
			v,
		);
	}

	private prune(now: number): void {
		if (now - this.meta('pruned_at') < LIMITS.pruneEvery) return;
		const long = now - LIMITS.cardedRetention;
		this.sql.exec(
			'DELETE FROM cards WHERE server_key IN (SELECT key FROM servers WHERE beat_at < ?)',
			long,
		);
		this.sql.exec('DELETE FROM servers WHERE beat_at < ?', long);
		this.sql.exec(
			`DELETE FROM servers WHERE beat_at < ?
			 AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.server_key = servers.key)`,
			now - LIMITS.retention,
		);
		this.setMeta('pruned_at', now);
	}
}

/** An error's kind and message, never a request or a secret. */
export function describe(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
}

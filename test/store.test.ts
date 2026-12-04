import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { channelStatus, hashCard, parseBeat, renderCard, type Beat } from '../src/card.js';
import { LIMITS, TrackerCore } from '../src/store.js';
import { beat, CHANNEL, core, discordError, fakeFetch, GUILD } from './helpers.js';

const realFetch = globalThis.fetch;
const realLimits = { ...LIMITS };
afterEach(() => {
	globalThis.fetch = realFetch;
	Object.assign(LIMITS, realLimits);
});

const IP = '203.0.113.7';
const KEY = `${IP}:29070`;
const HASH = 'a'.repeat(64);

function clock(start = 1_000_000_000) {
	let now = start;
	return { now: () => now, add: (ms: number) => void (now += ms) };
}

const parsed = (extra: Record<string, unknown> = {}): Beat => parseBeat(beat(extra))!;

async function record(
	tracker: TrackerCore,
	at: number,
	extra: Record<string, unknown> = {},
	ip = IP,
	ending = false,
) {
	return tracker.recordBeat({ ip, beat: parsed(extra), passHash: HASH, ending, at });
}

/** Places a card as the Worker would after posting it as message `message`. */
async function place(
	tracker: TrackerCore,
	at: number,
	message = '600000000000000000',
	channel = CHANNEL,
	key = KEY,
	guild = GUILD,
	renames = true,
) {
	const b = parsed();
	const payload = renderCard(b, 'online', at, key);
	return tracker.commitCard({
		channelId: channel,
		guildId: guild,
		messageId: message,
		serverKey: key,
		shown: await hashCard(payload),
		state: 'online',
		want: channelStatus(b, 'online'),
		renames,
	});
}

/** Calls that rename (or read the name of) a channel, not those on its messages. */
const channelCalls = <C extends { method: string; path: string }>(calls: C[]) =>
	calls.filter((c) => c.path.startsWith('/channels/') && !c.path.includes('/messages'));

type Db = ReturnType<typeof core>['db'];
const cardRow = (db: Db, channel = CHANNEL) =>
	db.prepare('SELECT * FROM cards WHERE channel_id = ?').get(channel) as
		Record<string, unknown> | undefined;
const column = (db: Db, sql: string) =>
	(db.prepare(sql).all() as Record<string, unknown>[]).map((r) => Object.values(r)[0]);

test('a newer heartbeat replaces the stored one, and an older one never does', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	assert.equal(await record(tracker, 2000, { map: 'mp/ffa1' }), 'stored');
	assert.equal(await record(tracker, 1000, { map: 'mp/old' }), 'stale');
	const row = db.prepare('SELECT * FROM servers').get() as Record<string, unknown>;
	assert.equal(row.key, KEY);
	assert.equal(row.net, IP);
	assert.equal(JSON.parse(String(row.beat)).map, 'mp/ffa1');
	assert.equal(row.pass_hash, HASH);
});

test('one network keeps 16 servers; only a silent one with no card gives way to a 17th', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	for (let port = 1; port <= 16; port++) await record(tracker, t.now(), { port });
	// All 16 are still reporting: a neighbour cannot push any of them out.
	assert.equal(await record(tracker, t.now(), { port: 999 }), 'full');
	t.add(300_000);
	for (let port = 2; port <= 16; port++) await record(tracker, t.now(), { port });
	assert.equal(await record(tracker, t.now(), { port: 999 }), 'stored');
	const keys = column(db, 'SELECT key FROM servers');
	assert.equal(keys.length, 16);
	assert.ok(!keys.includes(`${IP}:1`));
});

test('an IPv6 /64 counts as one network', async () => {
	LIMITS.serversPerNet = 2;
	const t = clock();
	const { core: tracker } = core(t.now);
	assert.equal(await record(tracker, t.now(), {}, '2001:db8:1:2::1'), 'stored');
	assert.equal(await record(tracker, t.now(), {}, '2001:db8:1:2:aaaa::9'), 'stored');
	assert.equal(await record(tracker, t.now(), {}, '2001:db8:1:2:ffff:ffff:ffff:ffff'), 'full');
	assert.equal(await record(tracker, t.now(), {}, '2001:db8:1:3::1'), 'stored');
});

test('a full list turns newcomers away rather than drop a server that reports or is tracked', async () => {
	LIMITS.servers = 3;
	const t = clock();
	const { core: tracker, db } = core(t.now);
	await record(tracker, t.now(), {}, '198.51.100.1');
	await record(tracker, t.now(), {}, '198.51.100.2');
	await record(tracker, t.now(), {}, IP);
	await place(tracker, t.now());
	assert.equal(await record(tracker, t.now(), {}, '198.51.100.9'), 'full');
	t.add(300_000);
	await record(tracker, t.now(), {}, '198.51.100.2');
	// .1 has gone silent and has no card; the tracked one is older still but stays.
	assert.equal(await record(tracker, t.now(), {}, '198.51.100.9'), 'stored');
	assert.deepEqual(column(db, 'SELECT net FROM servers ORDER BY net'), [
		'198.51.100.2',
		'198.51.100.9',
		IP,
	]);
});

test('a lookup finds servers by pass, heard from within a day', async () => {
	const t = clock();
	const { core: tracker } = core(t.now);
	await record(tracker, t.now());
	await tracker.recordBeat({
		ip: '198.51.100.1',
		beat: parsed(),
		passHash: 'b'.repeat(64),
		ending: false,
		at: t.now(),
	});
	const q = { passHash: HASH, now: t.now() };
	const found = await tracker.lookup(q);
	assert.deepEqual(
		found.map((s) => s.key),
		[KEY],
	);
	assert.deepEqual(await tracker.lookup({ ...q, now: t.now() + LIMITS.listedFor + 1 }), []);
	assert.deepEqual(await tracker.lookup({ ...q, key: '198.51.100.1:29070' }), []);
});

test('a lookup records nothing, whether or not the pass finds a server', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	await record(tracker, t.now());
	const before = db.prepare('SELECT * FROM servers').all();
	const tables = () =>
		column(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
	const names = tables();
	for (let i = 0; i < 50; i++)
		await tracker.lookup({ passHash: i.toString(16).padStart(64, 'f'), now: t.now() });
	assert.equal((await tracker.lookup({ passHash: HASH, now: t.now() })).length, 1);
	assert.deepEqual(tables(), names);
	assert.deepEqual(db.prepare('SELECT * FROM servers').all(), before);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cards').get()?.n, 0);
});

test('a usual heartbeat writes the server row and one index entry, nothing more', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	await record(tracker, t.now());
	const plan = db
		.prepare("EXPLAIN UPDATE servers SET beat = 'x', beat_at = 1, ending = 0 WHERE key = 'k'")
		.all() as { opcode: string }[];
	assert.equal(plan.filter((p) => p.opcode === 'IdxInsert').length, 1);
	t.add(90_000);
	assert.equal(await record(tracker, t.now(), { map: 'mp/ffa3' }), 'stored');
	const row = db.prepare('SELECT * FROM servers').get() as Record<string, unknown>;
	assert.equal(JSON.parse(String(row.beat)).map, 'mp/ffa3');
	assert.equal(row.beat_at, t.now());
	// A changed pass still moves the server to its new pass.
	await tracker.recordBeat({
		ip: IP,
		beat: parsed(),
		passHash: 'b'.repeat(64),
		ending: false,
		at: t.now() + 1,
	});
	assert.equal((await tracker.lookup({ passHash: 'b'.repeat(64), now: t.now() + 1 })).length, 1);
	assert.equal((await tracker.lookup({ passHash: HASH, now: t.now() + 1 })).length, 0);
});

test('cards are limited per Discord server and per game server; replacing one always fits', async () => {
	LIMITS.cardsPerGuild = 2;
	LIMITS.cardsPerServer = 3;
	const t = clock();
	const { core: tracker } = core(t.now);
	await record(tracker, t.now());
	const ch = (n: number) => `31000000000000000${n}`;
	assert.equal((await place(tracker, t.now(), '600000000000000001', ch(1))).ok, true);
	assert.equal((await place(tracker, t.now(), '600000000000000002', ch(2))).ok, true);
	assert.equal(await tracker.room(GUILD, ch(3), KEY), 'guild');
	assert.deepEqual(await place(tracker, t.now(), '600000000000000003', ch(3)), {
		ok: false,
		room: 'guild',
	});
	assert.deepEqual(await place(tracker, t.now(), '600000000000000004', ch(2)), {
		ok: true,
		previous: '600000000000000002',
	});
	const other = '888888888888888888';
	assert.equal((await place(tracker, t.now(), '600000000000000005', ch(5), KEY, other)).ok, true);
	assert.equal(await tracker.room(other, ch(6), KEY), 'server');
});

test('placing a card renames the channel, and nothing else is sent when nothing changed', async () => {
	const t = clock();
	const { core: tracker, db, state } = core(t.now);
	const { calls, names } = fakeFetch();
	await record(tracker, t.now());
	await place(tracker, t.now());
	assert.equal(state.alarm, t.now());
	await tracker.alarm();
	assert.deepEqual(
		calls.map((c) => `${c.method} ${c.path}`),
		[`GET /channels/${CHANNEL}`, `PATCH /channels/${CHANNEL}`],
	);
	assert.equal(names.get(CHANNEL), '👥-server-status');
	assert.equal(cardRow(db)?.status, 'players');
	assert.equal(cardRow(db)?.dirty, 0);
});

test('a heartbeat that only moves the uptime edits nothing; a change edits the card', async () => {
	const t = clock();
	const { core: tracker, state } = core(t.now);
	const { calls } = fakeFetch();
	await record(tracker, t.now());
	await place(tracker, t.now());
	await tracker.alarm();
	calls.length = 0;
	state.alarm = null;
	t.add(90_000);
	await record(tracker, t.now(), { uptime: 210 });
	assert.equal(state.alarm, t.now() + 210_000, 'only the moment it would turn red');
	t.add(10_000);
	await record(tracker, t.now(), { players: [{ name: 'Kira Vey' }], playerCount: 1 });
	assert.equal(state.alarm, t.now() + 1_000);
	t.add(1_000);
	await tracker.alarm();
	assert.deepEqual(
		calls.map((c) => c.method),
		['PATCH'],
	);
	assert.match(JSON.stringify(calls[0].body), /1 of 32 players/);
	assert.doesNotMatch(JSON.stringify(calls[0].body), /Tobin/);
});

test('a card is edited at most once every 10 seconds, however fast its server changes', async () => {
	const t = clock();
	const { core: tracker, state } = core(t.now);
	const { calls } = fakeFetch();
	await record(tracker, t.now());
	await place(tracker, t.now());
	await tracker.alarm();
	calls.length = 0;
	const edits = () => calls.filter((c) => c.path.includes('/messages/')).length;
	for (let i = 0; i < 9; i++) {
		t.add(1_000);
		await record(tracker, t.now(), { playerCount: i % 2 });
		if ((state.alarm ?? Infinity) <= t.now()) await tracker.alarm();
	}
	// The one edit was at +2 s, so the next is due at +12 s, not before.
	assert.equal(edits(), 1);
	t.add(2_000);
	await tracker.alarm();
	assert.equal(edits(), 1);
	t.add(1_000);
	await tracker.alarm();
	assert.equal(edits(), 2);
});

test('every card gets its turn: the longest-waiting are served first', async () => {
	LIMITS.batch = 2;
	LIMITS.parallel = 1;
	const t = clock();
	const { core: tracker } = core(t.now);
	const { calls } = fakeFetch();
	await record(tracker, t.now());
	await record(tracker, t.now(), {}, '198.51.100.1');
	const ch = (n: number) => `32000000000000000${n}`;
	await place(tracker, t.now(), '610000000000000001', ch(1));
	await place(tracker, t.now(), '610000000000000002', ch(2));
	await place(tracker, t.now(), '610000000000000003', ch(3), '198.51.100.1:29070');
	// Card 3 waits for the second pass; cards 1 and 2 were served first.
	await tracker.alarm();
	t.add(1_000);
	await tracker.alarm();
	// Now every card is dirty again: card 3, served last, must not be starved by 1 and 2.
	t.add(20_000);
	await record(tracker, t.now(), { map: 'mp/ffa1' });
	await record(tracker, t.now(), { map: 'mp/ffa1' }, '198.51.100.1');
	calls.length = 0;
	await tracker.alarm();
	const served = calls
		.filter((c) => c.method === 'PATCH' && c.path.includes('/messages/'))
		.map((c) => c.path.split('/')[2]);
	assert.deepEqual(served.sort(), [ch(1), ch(2)].sort(), 'cards 1 and 2 waited longest');
	calls.length = 0;
	t.add(1_000);
	await tracker.alarm();
	assert.ok(
		calls.some((c) => c.path === `/channels/${ch(3)}/messages/610000000000000003`),
		'card 3 has its turn next',
	);
});

test('a silent server turns red after 210 s, and a minute after an ending heartbeat', async () => {
	const t = clock();
	const { core: tracker, db, state } = core(t.now);
	const { calls, names } = fakeFetch();
	await record(tracker, t.now());
	await place(tracker, t.now());
	await tracker.alarm();
	assert.equal(state.alarm, t.now() + 210_000);
	t.add(30_000);
	await record(tracker, t.now(), {}, IP, true);
	assert.equal(state.alarm, t.now() + 60_000);
	calls.length = 0;
	t.add(59_000);
	await tracker.alarm();
	assert.equal(calls.length, 0, 'still green inside the minute');
	t.add(1_000);
	await tracker.alarm();
	assert.equal(cardRow(db)?.state, 'offline');
	assert.match(JSON.stringify(calls[0].body), /Offline/);
	assert.equal(names.get(CHANNEL), '👥-server-status', 'the rename waits out its 5 minutes');
	t.add(300_000);
	await tracker.alarm();
	assert.equal(names.get(CHANNEL), '🔴-server-status');
	calls.length = 0;
	await record(tracker, t.now());
	t.add(1_000);
	await tracker.alarm();
	assert.match(JSON.stringify(calls[0].body), /Online/);
});

test('a heartbeat that lands while a card turns red brings it straight back', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	let during: (() => Promise<unknown>) | null = null;
	fakeFetch(async (c) => {
		if (c.method === 'PATCH' && c.path.includes('/messages/') && during) {
			const run = during;
			during = null;
			await run();
		}
		return undefined;
	});
	await record(tracker, t.now());
	await place(tracker, t.now());
	await tracker.alarm();
	t.add(210_000);
	// The same content, so on its own it would not mark the card.
	during = () => record(tracker, t.now());
	await tracker.alarm();
	assert.equal(cardRow(db)?.state, 'offline');
	assert.ok(Number(cardRow(db)?.dirty) > 0, 'shown red, but a newer heartbeat is waiting');
	t.add(LIMITS.editGap);
	await tracker.alarm();
	assert.equal(cardRow(db)?.state, 'online');
});

test('a card whose message or channel is gone is forgotten at once', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	fakeFetch((c) =>
		c.method === 'PATCH' && c.path.includes('/messages/')
			? discordError(404, { code: 10008 })
			: undefined,
	);
	await record(tracker, t.now());
	await place(tracker, t.now());
	await record(tracker, t.now(), { map: 'mp/ffa3' });
	await tracker.alarm();
	assert.equal(cardRow(db), undefined);
});

test('a card the bot cannot reach is retried, and forgotten only after a day of it', async () => {
	for (const [status, code] of [
		[403, 50001],
		[400, 50083],
	]) {
		const t = clock();
		const { core: tracker, db } = core(t.now);
		let reachable = false;
		fakeFetch((c) =>
			c.method === 'PATCH' && c.path.includes('/messages/') && !reachable
				? discordError(status, { code })
				: undefined,
		);
		await record(tracker, t.now());
		await place(tracker, t.now());
		await record(tracker, t.now(), { map: 'mp/ffa3' });
		await tracker.alarm();
		assert.equal(cardRow(db)?.failing_since, t.now(), String(code));
		assert.equal(cardRow(db)?.retry_at, t.now() + LIMITS.unreachableRetry);
		// Access comes back within the day: the card carries on.
		reachable = true;
		t.add(LIMITS.unreachableRetry);
		await tracker.alarm();
		assert.equal(cardRow(db)?.failing_since, null, String(code));
		// Lost for a whole day: forgotten.
		reachable = false;
		t.add(LIMITS.editGap);
		await record(tracker, t.now(), { map: 'mp/ffa1' });
		await tracker.alarm();
		assert.equal(cardRow(db)?.failing_since, t.now());
		t.add(LIMITS.forgetAfter);
		await tracker.alarm();
		assert.equal(cardRow(db), undefined, String(code));
	}
});

test('when Discord makes the whole bot wait, nothing calls it sooner, not even a heartbeat', async () => {
	const t = clock();
	const { core: tracker, db, state } = core(t.now);
	let answer: Response | undefined = discordError(429, { retry_after: 600, global: true });
	const { calls } = fakeFetch((c) =>
		c.method === 'PATCH' && c.path.includes('/messages/') ? answer : undefined,
	);
	await record(tracker, t.now());
	await place(tracker, t.now());
	await record(tracker, t.now(), { map: 'mp/ffa3' });
	await tracker.alarm();
	const hold = t.now() + 600_000;
	assert.equal(state.alarm, hold);
	await record(tracker, t.now(), { map: 'mp/duel1' });
	assert.equal(state.alarm, hold, 'a heartbeat does not bring it forward');
	calls.length = 0;
	t.add(1_000);
	await tracker.alarm();
	assert.equal(calls.length, 0);
	assert.equal(state.alarm, hold);
	answer = discordError(429, { retry_after: 3, global: false });
	t.add(600_000);
	await tracker.alarm();
	assert.equal(cardRow(db)?.retry_at, t.now() + 3_000);
	answer = discordError(503);
	t.add(3_000);
	await tracker.alarm();
	assert.equal(cardRow(db)?.retry_at, t.now() + LIMITS.retry);
	assert.ok(Number(cardRow(db)?.dirty) > 0, 'still to do');
	answer = undefined;
	t.add(LIMITS.retry);
	await tracker.alarm();
	assert.equal(cardRow(db)?.dirty, 0);
});

test('a refused rename is not tried again, even as the status changes, until the card is placed again', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	let allowed = false;
	const { calls } = fakeFetch((c) =>
		c.method === 'PATCH' && !c.path.includes('/messages/') && !allowed
			? discordError(403, { code: 50013 })
			: undefined,
	);
	await record(tracker, t.now());
	await place(tracker, t.now());
	await tracker.alarm();
	assert.equal(channelCalls(calls).filter((c) => c.method === 'PATCH').length, 1, 'tried once');
	assert.equal(cardRow(db)?.renames, 0);

	// Everyone leaves: the card follows, and the channel name is left alone.
	calls.length = 0;
	t.add(LIMITS.renameEvery);
	await record(tracker, t.now(), { players: [], playerCount: 0 });
	await tracker.alarm();
	assert.ok(calls.some((c) => c.method === 'PATCH' && c.path.includes('/messages/')));
	assert.equal(channelCalls(calls).length, 0);

	// Manage Channel allowed, and the card placed again: renamed at once.
	allowed = true;
	calls.length = 0;
	await record(tracker, t.now());
	await place(tracker, t.now(), '600000000000000001');
	await tracker.alarm();
	const renamed = channelCalls(calls).find((c) => c.method === 'PATCH');
	assert.equal(renamed?.path, `/channels/${CHANNEL}`);
	assert.match(JSON.stringify(renamed?.body), /👥/);
});

test('a card placed where the bot may not rename never calls the channel, until placed again where it may', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	const { calls } = fakeFetch();
	await record(tracker, t.now());
	await place(tracker, t.now(), '600000000000000000', CHANNEL, KEY, GUILD, false);
	await tracker.alarm();
	t.add(LIMITS.renameEvery);
	await record(tracker, t.now(), { players: [], playerCount: 0 });
	await tracker.alarm();
	assert.ok(calls.some((c) => c.method === 'PATCH' && c.path.includes('/messages/')));
	assert.equal(channelCalls(calls).length, 0);
	assert.equal(cardRow(db)?.renames, 0);

	// Placed again where it may rename: at once, as the channel was never renamed before.
	const patches = () => channelCalls(calls).filter((c) => c.method === 'PATCH').length;
	await place(tracker, t.now(), '600000000000000001');
	await tracker.alarm();
	assert.equal(patches(), 1);
	assert.equal(cardRow(db)?.rename_after, t.now() + LIMITS.renameEvery);

	// Taking the permission away and giving it back does not get round the 5 minutes.
	await place(tracker, t.now(), '600000000000000002', CHANNEL, KEY, GUILD, false);
	assert.equal(cardRow(db)?.renames, 0);
	await record(tracker, t.now(), { players: [{ name: 'Vess' }], playerCount: 1 });
	await place(tracker, t.now(), '600000000000000003');
	await tracker.alarm();
	assert.equal(patches(), 1, 'still inside the spacing');
	t.add(LIMITS.renameEvery);
	await record(tracker, t.now(), { players: [{ name: 'Vess' }], playerCount: 1 });
	await tracker.alarm();
	assert.equal(patches(), 2);
});

test('while Discord refuses the bot token nothing is marked as shown, and cards catch up after', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	let refused = true;
	const { calls } = fakeFetch(() => (refused ? discordError(401, { code: 0 }) : undefined));
	await record(tracker, t.now());
	await place(tracker, t.now());
	await tracker.alarm();
	await record(tracker, t.now(), { map: 'mp/ffa3' });
	await tracker.alarm();
	const during = calls.length;
	assert.ok(Number(cardRow(db)?.dirty) > 0, 'the change still has to be shown');
	t.add(60_000);
	await tracker.alarm();
	assert.equal(calls.length, during, 'the whole bot waits');
	refused = false;
	t.add(LIMITS.unreachableRetry);
	await record(tracker, t.now(), { map: 'mp/ffa3' });
	await tracker.alarm();
	assert.ok(calls.slice(during).some((c) => /mp\/ffa3/.test(JSON.stringify(c.body))));
	assert.equal(cardRow(db)?.dirty, 0);
});

test('a card is not stored for a server that is no longer listed', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	assert.deepEqual(await place(tracker, t.now()), { ok: false, room: 'gone' });
	assert.equal(cardRow(db), undefined);
});

test('checking a full Discord server for deleted cards cannot be repeated to multiply calls', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	const { calls } = fakeFetch();
	await record(tracker, t.now());
	const channel = (n: number) => `8000000000000000${String(n).padStart(2, '0')}`;
	LIMITS.cardsPerServer = 100;
	for (let n = 0; n < 25; n++)
		await place(tracker, t.now(), `6000000000000000${String(n).padStart(2, '0')}`, channel(n));
	db.exec(`UPDATE cards SET failing_since = 1 WHERE channel_id = '${channel(0)}'`);
	calls.length = 0;
	const edits = () =>
		calls.filter((c) => c.method === 'PATCH' && c.path.includes('/messages/')).length;
	await Promise.all([1, 2, 3].map(() => tracker.confirm({ guildId: GUILD }, channel(99))));
	assert.equal(edits(), 24, 'each reachable card once, the unreachable one not at all');
	t.add(LIMITS.editGap + 1);
	await tracker.confirm({ guildId: GUILD }, channel(99));
	assert.equal(edits(), 24, 'not again within the minute');
	t.add(LIMITS.confirmEvery);
	await tracker.confirm({ guildId: GUILD }, channel(99));
	assert.equal(edits(), 48);
});

test('a heartbeat that lands while a card is being edited is not lost', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	let during: (() => Promise<unknown>) | null = null;
	const { calls } = fakeFetch(async (c) => {
		if (c.method === 'PATCH' && c.path.includes('/messages/') && during) {
			const run = during;
			during = null;
			await run();
		}
		return undefined;
	});
	await record(tracker, t.now());
	await place(tracker, t.now());
	await tracker.alarm();
	await record(tracker, t.now(), { map: 'mp/ffa3' });
	during = () => record(tracker, t.now(), { map: 'mp/duel1' });
	calls.length = 0;
	await tracker.alarm();
	assert.ok(Number(cardRow(db)?.dirty) > 0, 'the newer heartbeat still has to be shown');
	t.add(LIMITS.editGap);
	await tracker.alarm();
	assert.match(JSON.stringify(calls.at(-1)?.body), /mp\/duel1/);
});

test('without a bot token nothing is sent, and the alarm only keeps pruning', async () => {
	const t = clock();
	const { core: tracker, state } = core(t.now, null);
	const { calls } = fakeFetch();
	await record(tracker, t.now());
	await place(tracker, t.now());
	await tracker.alarm();
	assert.equal(calls.length, 0);
	assert.equal(state.alarm, t.now() + LIMITS.pruneEvery);
});

test('silent servers are deleted after a week, or a month when a card follows them', async () => {
	const t = clock();
	const { core: tracker, db } = core(t.now);
	fakeFetch();
	await record(tracker, t.now());
	await record(tracker, t.now(), {}, '198.51.100.1');
	await place(tracker, t.now());
	t.add(LIMITS.retention + LIMITS.pruneEvery);
	await tracker.alarm();
	assert.deepEqual(column(db, 'SELECT net FROM servers'), [IP]);
	t.add(LIMITS.cardedRetention);
	await tracker.alarm();
	assert.deepEqual(column(db, 'SELECT net FROM servers'), []);
	assert.equal(cardRow(db), undefined);
});

test('a game server can be followed by two cards', async () => {
	const t = clock();
	const { core: tracker } = core(t.now);
	await record(tracker, t.now());
	const guild = (n: number) => `90000000000000000${n}`;
	const ch = (n: number) => `33000000000000000${n}`;
	assert.equal(
		(await place(tracker, t.now(), '620000000000000001', ch(1), KEY, guild(1))).ok,
		true,
	);
	assert.equal(
		(await place(tracker, t.now(), '620000000000000002', ch(2), KEY, guild(2))).ok,
		true,
	);
	assert.equal(await tracker.room(guild(3), ch(3), KEY), 'server');
	// Replacing one of the two in its own channel still fits.
	assert.equal(await tracker.room(guild(1), ch(1), KEY), 'ok');
});

test('a card deleted in Discord stops holding its place as soon as a new one needs it', async () => {
	const t = clock();
	const { core: tracker } = core(t.now);
	const gone = '620000000000000001';
	const { calls } = fakeFetch((c) =>
		c.method === 'PATCH' && c.path.endsWith(`/messages/${gone}`)
			? discordError(404, { code: 10008 })
			: undefined,
	);
	await record(tracker, t.now());
	const guild = (n: number) => `90000000000000000${n}`;
	const ch = (n: number) => `33000000000000000${n}`;
	await place(tracker, t.now(), gone, ch(1), KEY, guild(1));
	await place(tracker, t.now(), '620000000000000002', ch(2), KEY, guild(2));
	assert.equal(await tracker.room(guild(3), ch(3), KEY), 'server');
	calls.length = 0;
	await tracker.confirm({ serverKey: KEY }, ch(3));
	assert.equal(calls.filter((c) => c.path.includes('/messages/')).length, 2);
	assert.equal(await tracker.room(guild(3), ch(3), KEY), 'ok');
});

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { handle, type Env } from '../src/worker.js';
import { COMMAND } from '../register.mjs';
import {
	APP,
	beat,
	CHANNEL,
	context,
	core,
	discordError,
	env as makeEnv,
	fakeFetch,
	GUILD,
	INTERACTION_TOKEN,
	signer,
	USER,
} from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

const HEARTBEAT = 'https://api.storyforce.fyi/heartbeat';
const INTERACTIONS = 'https://api.storyforce.fyi/servertracker/interactions';
const PLACER = String((1n << 4n) | (1n << 5n)); // Manage Channels and Manage Server
const BOT_PERMS = String((1n << 4n) | (1n << 10n) | (1n << 11n));
const VIEW = 1n << 10n;
const SEND = 1n << 11n;
const SEND_IN_THREADS = 1n << 38n;

function heartbeat(body: unknown, headers: Record<string, string> = {}, method = 'POST') {
	const text = typeof body === 'string' ? body : JSON.stringify(body);
	return new Request(HEARTBEAT, {
		method,
		body: method === 'GET' ? undefined : text,
		headers: {
			'content-type': 'application/json',
			...(method === 'GET' ? {} : { 'content-length': String(Buffer.byteLength(text)) }),
			'cf-connecting-ip': '203.0.113.7',
			...headers,
		},
	});
}

async function setup(extra: Partial<Env> = {}) {
	const keys = await signer();
	const store = core();
	const env = makeEnv(store.core, keys.publicKey, extra);
	async function send(request: Request) {
		const c = context();
		const response = await handle(request, env, c.ctx);
		await c.settle();
		return { response, passThrough: c.passThrough() };
	}
	async function interaction(body: object, sign = keys.sign) {
		const text = JSON.stringify(body);
		return send(
			new Request(INTERACTIONS, {
				method: 'POST',
				body: text,
				headers: {
					...(await sign(text)),
					'content-type': 'application/json',
					'content-length': String(Buffer.byteLength(text)),
				},
			}),
		);
	}
	return { ...store, env, keys, send, interaction };
}

function command(options: Record<string, string>, extra: Record<string, unknown> = {}, type = 2) {
	return {
		type,
		id: '900000000000000000',
		application_id: APP,
		token: INTERACTION_TOKEN,
		guild_id: GUILD,
		channel: { id: CHANNEL },
		member: { user: { id: USER }, permissions: PLACER },
		app_permissions: BOT_PERMS,
		data: {
			name: 'servertracker',
			options: Object.entries(options).map(([name, value]) => ({ name, type: 3, value })),
		},
		...extra,
	};
}

const replies = (calls: { path: string; body: Record<string, unknown> | null }[]) =>
	calls.filter((c) => c.path.startsWith('/webhooks/')).map((c) => String(c.body?.content));

test('a heartbeat reaches the origin unchanged and the origin’s answer reaches the game unchanged', async () => {
	const s = await setup();
	const { reached } = fakeFetch(
		undefined,
		() => new Response('Server list full', { status: 429, headers: { 'x-from': 'origin' } }),
	);
	const body = JSON.stringify(beat());
	const { response, passThrough } = await s.send(heartbeat(body, { 'x-anything': 'kept' }));
	assert.equal(response.status, 429);
	assert.equal(response.headers.get('x-from'), 'origin');
	assert.equal(await response.text(), 'Server list full');
	assert.equal(passThrough, true);
	assert.equal(reached.length, 1);
	assert.equal(reached[0].method, 'POST');
	assert.equal(reached[0].url, HEARTBEAT);
	assert.equal(reached[0].headers.get('cf-connecting-ip'), '203.0.113.7');
	assert.equal(reached[0].headers.get('x-anything'), 'kept');
	assert.equal(await reached[0].text(), body);
});

test('a heartbeat is recorded under its address and port, with the pass kept only as a keyed hash', async () => {
	const s = await setup();
	fakeFetch();
	await s.send(heartbeat(beat({ hostname: '^1Red ^7Hall' })));
	const rows = s.db.prepare('SELECT * FROM servers').all() as Record<string, unknown>[];
	assert.equal(rows.length, 1);
	assert.equal(rows[0].key, '203.0.113.7:29070');
	assert.match(String(rows[0].pass_hash), /^[0-9a-f]{64}$/);
	assert.equal(JSON.parse(String(rows[0].beat)).hostname, 'Red Hall');
	const everything = JSON.stringify(s.db.prepare('SELECT * FROM servers').all());
	assert.doesNotMatch(everything, /correct horse/);
});

test('whatever goes wrong with recording, the origin still gets the heartbeat', async () => {
	const cases: [string, Request, Partial<Env>][] = [
		['no PASS_KEY', heartbeat(beat()), { PASS_KEY: undefined }],
		['a short PASS_KEY', heartbeat(beat()), { PASS_KEY: 'short' }],
		['no address', heartbeat(beat(), { 'cf-connecting-ip': '' }), {}],
		['not JSON', heartbeat('{"port":'), {}],
		['not a heartbeat', heartbeat({ hello: 1 }), {}],
		['no pass', heartbeat(beat({ pass: undefined })), {}],
		['too large', heartbeat(beat({ hostname: 'x'.repeat(20_000) })), {}],
		['not a POST', heartbeat('', {}, 'GET'), {}],
		[
			'over the rate limit',
			heartbeat(beat()),
			{ BEAT_LIMIT: { limit: async () => ({ success: false }) } },
		],
		[
			'the Durable Object failing',
			heartbeat(beat()),
			{
				TRACKER: {
					idFromName: () => ({}) as DurableObjectId,
					get: () => {
						throw new Error('unavailable');
					},
				},
			},
		],
	];
	for (const [name, request, extra] of cases) {
		const s = await setup(extra);
		const { reached } = fakeFetch(undefined, () => new Response('ok'));
		const sent = request.method === 'POST' ? await request.clone().text() : '';
		const { response } = await s.send(request);
		assert.equal(response.status, 200, name);
		assert.equal(reached.length, 1, name);
		assert.equal(await reached[0].text(), sent, name);
		assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM servers').get()?.n, 0, name);
	}
});

test('if the origin cannot be reached the Worker steps aside instead of answering', async () => {
	const s = await setup();
	fakeFetch(undefined, () => {
		throw new TypeError('connection refused');
	});
	const c = context();
	await assert.rejects(handle(heartbeat(beat()), s.env, c.ctx));
	assert.equal(c.passThrough(), true);
});

test('only Discord’s signed interactions are answered', async () => {
	const s = await setup();
	fakeFetch();
	const ping = { type: 1, application_id: APP };
	assert.deepEqual(await (await s.interaction(ping)).response.json(), { type: 1 });
	const stranger = await signer();
	assert.equal((await s.interaction(ping, stranger.sign)).response.status, 401);
	const get = await s.send(new Request(INTERACTIONS));
	assert.equal(get.response.status, 405);
	const big = 'x'.repeat(70_000);
	const huge = await s.send(
		new Request(INTERACTIONS, {
			method: 'POST',
			body: big,
			headers: { 'content-length': String(big.length) },
		}),
	);
	assert.equal(huge.response.status, 413);
	const other = await s.interaction({
		...command({ pass: 'x' }),
		application_id: '999999999999999999',
	});
	assert.equal(other.response.status, 400);
	assert.equal(
		(await s.send(new Request('https://api.storyforce.fyi/servertracker/other'))).response
			.status,
		404,
	);
});

test('placing a card needs Manage Server and Manage Channels, in a Discord server', async () => {
	const s = await setup();
	const { calls } = fakeFetch();
	const answer = async (body: object) =>
		((await (await s.interaction(body)).response.json()) as { data: { content: string } }).data
			.content;
	const pass = { pass: 'correct horse' };
	assert.match(
		await answer(
			command(pass, { member: { user: { id: USER }, permissions: String(1n << 5n) } }),
		),
		/Manage Server and Manage Channels/,
	);
	assert.match(
		await answer(command(pass, { member: { user: { id: USER }, permissions: '0' } })),
		/Manage Server/,
	);
	assert.match(
		await answer(command(pass, { guild_id: undefined, member: undefined, user: { id: USER } })),
		/channel of your Discord server/,
	);
	assert.match(await answer(command({ pass: 'Flump' })), /example pass/);
	assert.equal(calls.length, 0);
	const notReady = await setup({ DISCORD_BOT_TOKEN: undefined });
	const r = await notReady.interaction(command(pass));
	assert.match(JSON.stringify(await r.response.json()), /not set up/);
});

test('a card is posted for the one server using the pass, and replaces the channel’s last one', async () => {
	const s = await setup();
	const { calls } = fakeFetch();
	await s.send(heartbeat(beat({ scene: { name: 'The Cantina' } })));
	const first = await s.interaction(command({ pass: ' correct horse ' }));
	assert.deepEqual(await first.response.json(), { type: 5, data: { flags: 64 } });
	const posted = calls.find((c) => c.method === 'POST');
	assert.equal(posted?.path, `/channels/${CHANNEL}/messages`);
	assert.match(JSON.stringify(posted?.body), /The Cantina/);
	assert.match(replies(calls)[0], /^Tracking \*\*Mos Eisley Nights\*\* here\. The channel name/);
	assert.equal(s.state.alarm !== null, true);
	const cards = () =>
		s.db.prepare('SELECT message_id FROM cards').all() as { message_id: string }[];
	const firstMessage = cards()[0].message_id;
	calls.length = 0;
	await s.interaction(
		command({ pass: 'correct horse' }, { app_permissions: String((1n << 10n) | (1n << 11n)) }),
	);
	assert.equal(cards().length, 1);
	assert.notEqual(cards()[0].message_id, firstMessage);
	assert.ok(
		calls.some((c) => c.method === 'DELETE' && c.path.endsWith(`/messages/${firstMessage}`)),
	);
	assert.match(replies(calls)[0], /allow me \*\*Manage Channel\*\* in this channel's settings/);
	assert.equal(s.db.prepare('SELECT renames FROM cards').get()?.renames, 0);
	for (const reply of replies(calls)) assert.doesNotMatch(reply, /correct horse/);
});

test('several servers on one pass are offered as suggestions, and one must be picked', async () => {
	const s = await setup();
	const { calls } = fakeFetch();
	await s.send(heartbeat(beat({ hostname: 'North' })));
	await s.send(heartbeat(beat({ hostname: 'South', port: 29071 })));
	await s.interaction(command({ pass: 'correct horse' }));
	assert.match(replies(calls)[0], /More than one server/);
	const suggestion = await s.interaction(
		command({ pass: 'correct horse', server: 'sou' }, {}, 4),
	);
	const choices = (
		(await suggestion.response.json()) as {
			data: { choices: { name: string; value: string }[] };
		}
	).data.choices;
	assert.deepEqual(choices, [
		{ name: 'South · mp/ctf3 · 2/32 (203.0.113.7:29071)', value: '203.0.113.7:29071' },
	]);
	calls.length = 0;
	await s.interaction(command({ pass: 'correct horse', server: '203.0.113.7:29071' }));
	assert.match(replies(calls)[0], /Tracking \*\*South\*\*/);
});

test('suggestions reveal nothing for a wrong pass, the example pass, or someone who may not place', async () => {
	const s = await setup();
	fakeFetch();
	await s.send(heartbeat(beat()));
	const choices = async (body: object) =>
		((await (await s.interaction(body)).response.json()) as { data: { choices: unknown[] } })
			.data.choices;
	assert.deepEqual(await choices(command({ pass: 'wrong horse' }, {}, 4)), []);
	assert.deepEqual(await choices(command({ pass: 'flump' }, {}, 4)), []);
	assert.deepEqual(
		await choices(
			command(
				{ pass: 'correct horse' },
				{ member: { user: { id: USER }, permissions: '0' } },
				4,
			),
		),
		[],
	);
	assert.equal((await choices(command({ pass: 'correct horse' }, {}, 4))).length, 1);
});

test('wrong passes are not held against anyone: the right one still works after many', async () => {
	const s = await setup();
	const { calls } = fakeFetch();
	await s.send(heartbeat(beat()));
	for (let i = 0; i < 30; i++) await s.interaction(command({ pass: `wrong pass ${i}` }));
	calls.length = 0;
	await s.interaction(command({ pass: 'correct horse' }));
	assert.match(replies(calls)[0], /^Tracking \*\*Mos Eisley Nights\*\* here\./);
	assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
});

test('a pass no server uses gets a hint, and a post the bot may not make says what it needs', async () => {
	const s = await setup();
	const { calls } = fakeFetch((c) =>
		c.method === 'POST' ? discordError(403, { code: 50013 }) : undefined,
	);
	await s.interaction(command({ pass: 'correct horse' }));
	assert.match(replies(calls)[0], /No server has reported with that pass/);
	await s.send(heartbeat(beat()));
	await s.interaction(command({ pass: 'correct horse' }));
	assert.match(
		replies(calls)[1],
		/check that I am allowed to view the channel and send messages/,
	);
	assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM cards').get()?.n, 0);
});

test('a card that cannot be stored is taken down again, and the reply does not blame permissions', async () => {
	const s = await setup();
	await s.send(heartbeat(beat()));
	const { calls } = fakeFetch();
	s.core.commitCard = async () => {
		throw new Error('storage unavailable');
	};
	await s.interaction(command({ pass: 'correct horse' }));
	const posted = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/messages'));
	assert.equal(posted.length, 1);
	assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1);
	assert.deepEqual(replies(calls), [
		'Something went wrong placing the card. Try again in a moment.',
	]);
});

test('where the bot may not post, the reply names what to allow, and nothing is tried', async () => {
	const s = await setup();
	await s.send(heartbeat(beat()));
	const { calls } = fakeFetch();
	const answer = async (app: bigint, channel: Record<string, unknown> = { id: CHANNEL }) => {
		const r = await s.interaction(
			command({ pass: 'correct horse' }, { app_permissions: String(app), channel }),
		);
		const body = (await r.response.json()) as { type: number; data: { content: string } };
		assert.equal(body.type, 4, 'answered at once');
		return body.data.content;
	};
	assert.match(await answer(0n), /allow \*\*View Channel\*\* and \*\*Send Messages\*\*, then/);
	assert.match(await answer(VIEW), /allow \*\*Send Messages\*\*, then/);
	const thread = { id: CHANNEL, type: 11 };
	assert.match(
		await answer(VIEW | SEND, thread),
		/the channel this thread is in .*\*\*Send Messages in Threads\*\*/,
	);
	assert.equal(calls.length, 0);
	assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM cards').get()?.n, 0);
});

test('in a thread the card needs the thread permissions, and renaming needs Manage Threads', async () => {
	const s = await setup();
	await s.send(heartbeat(beat()));
	const { calls } = fakeFetch();
	await s.interaction(
		command(
			{ pass: 'correct horse' },
			{ app_permissions: String(VIEW | SEND_IN_THREADS), channel: { id: CHANNEL, type: 11 } },
		),
	);
	assert.ok(calls.some((c) => c.method === 'POST' && c.path === `/channels/${CHANNEL}/messages`));
	assert.match(
		replies(calls)[0],
		/allow me \*\*Manage Threads\*\* in the settings of the channel this thread is in/,
	);
	assert.equal(s.db.prepare('SELECT renames FROM cards').get()?.renames, 0);
});

test('the registered command asks for the same permissions the Worker checks', () => {
	assert.equal(COMMAND.default_member_permissions, PLACER);
	assert.deepEqual(COMMAND.contexts, [0]);
	assert.deepEqual(
		COMMAND.options.map((o) => [o.name, o.required]),
		[
			['pass', true],
			['server', false],
		],
	);
});

test('a pass under 5 characters is neither recorded nor looked up', async () => {
	const s = await setup();
	const { calls } = fakeFetch();
	await s.send(heartbeat(beat({ pass: 'four' })));
	assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM servers').get()?.n, 0);
	const r = await s.interaction(command({ pass: 'four' }));
	assert.match(JSON.stringify(await r.response.json()), /at least 5 characters/);
	const suggestion = await s.interaction(command({ pass: 'four' }, {}, 4));
	assert.deepEqual(await suggestion.response.json(), { type: 8, data: { choices: [] } });
	assert.equal(calls.length, 0);
});

test('heartbeats are rate-limited per network, an IPv6 host by its /64', async () => {
	const keys: string[] = [];
	const s = await setup({
		BEAT_LIMIT: {
			limit: async ({ key }) => {
				keys.push(key);
				return { success: true };
			},
		},
	});
	fakeFetch();
	await s.send(heartbeat(beat(), { 'cf-connecting-ip': '2001:db8:1:2:3:4:5:6' }));
	await s.send(heartbeat(beat()));
	assert.deepEqual(keys, ['2001:db8:1:2::/64', '203.0.113.7']);
	const rows = s.db.prepare('SELECT key FROM servers ORDER BY key').all() as { key: string }[];
	assert.deepEqual(
		rows.map((r) => r.key),
		['203.0.113.7:29070', '[2001:db8:1:2:3:4:5:6]:29070'],
	);
});

test('a suggestion is never cut inside a character', async () => {
	const s = await setup();
	fakeFetch();
	await s.send(heartbeat(beat({ hostname: `h${'😀'.repeat(63)}` })));
	const r = await s.interaction(command({ pass: 'correct horse' }, {}, 4));
	const [choice] = ((await r.response.json()) as { data: { choices: { name: string }[] } }).data
		.choices;
	assert.ok(choice.name.length <= 100);
	assert.doesNotMatch(choice.name, /[\ud800-\udbff](?![\udc00-\udfff])/);
});

test('an interaction without Content-Length is still read, up to the limit', async () => {
	const s = await setup();
	fakeFetch();
	const text = JSON.stringify({ type: 1, application_id: APP });
	const headers = await s.keys.sign(text);
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(text));
			controller.close();
		},
	});
	const request = new Request(INTERACTIONS, {
		method: 'POST',
		body: stream,
		headers,
		duplex: 'half',
	} as RequestInit);
	assert.equal(request.headers.get('content-length'), null);
	assert.deepEqual(await (await s.send(request)).response.json(), { type: 1 });
});

test('a game server already on 2 cards gets no more, and says so', async () => {
	const s = await setup();
	const { calls } = fakeFetch();
	await s.send(heartbeat(beat()));
	const { LIMITS } = await import('../src/store.js');
	const saved = LIMITS.cardsPerServer;
	LIMITS.cardsPerServer = 0;
	try {
		await s.interaction(command({ pass: 'correct horse' }));
	} finally {
		LIMITS.cardsPerServer = saved;
	}
	assert.match(replies(calls)[0], /already has the most tracker cards allowed \(\d+\)/);
	assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
});

test('a card deleted in Discord frees its game server for a card elsewhere', async () => {
	const s = await setup();
	let deleted = '';
	const { calls } = fakeFetch((c) =>
		deleted && c.method === 'PATCH' && c.path.endsWith(`/messages/${deleted}`)
			? discordError(404, { code: 10008 })
			: undefined,
	);
	await s.send(heartbeat(beat()));
	const at = (n: number) => ({
		guild_id: `90000000000000000${n}`,
		channel: { id: `34000000000000000${n}` },
	});
	await s.interaction(command({ pass: 'correct horse' }, at(1)));
	await s.interaction(command({ pass: 'correct horse' }, at(2)));
	const first = (
		s.db.prepare('SELECT message_id FROM cards ORDER BY channel_id').get() as {
			message_id: string;
		}
	).message_id;
	deleted = first;
	calls.length = 0;
	await s.interaction(command({ pass: 'correct horse' }, at(3)));
	assert.match(replies(calls)[0], /^Tracking/);
	const channels = s.db.prepare('SELECT channel_id FROM cards ORDER BY channel_id').all() as {
		channel_id: string;
	}[];
	assert.deepEqual(
		channels.map((r) => r.channel_id),
		['340000000000000002', '340000000000000003'],
	);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	channelName,
	channelStatus,
	clean,
	cleanIp,
	escapeMd,
	flipsAt,
	hashPass,
	isEnding,
	isExamplePass,
	parseBeat,
	parsePass,
	renderCard,
	serverKey,
	stateOf,
	type Beat,
} from '../src/card.js';
import { beat } from './helpers.js';

const ch = (...codes: number[]) => String.fromCharCode(...codes);

/** Every text a card shows, joined. */
function textOf(payload: object): string {
	const container = (payload as { components: { components: { content?: string }[] }[] })
		.components[0];
	return container.components.map((c) => c.content ?? '').join('\n');
}

test('a heartbeat keeps what the card shows and drops the rest', () => {
	const parsed = parseBeat(
		beat({
			scene: { name: 'The Cantina', location: 'Mos Eisley', planet: 'Tatooine' },
			locked: true,
			beta: { id: 'x' },
		}),
	);
	assert.deepEqual(parsed, {
		hostname: 'Mos Eisley Nights',
		port: 29070,
		map: 'mp/ctf3',
		players: ['Kira Vey', 'Tobin Ashe'],
		playerCount: 2,
		maxPlayers: 32,
		scene: { name: 'The Cantina', location: 'Mos Eisley', planet: 'Tatooine' },
		locked: true,
	});
});

test('anything that is not a heartbeat is refused', () => {
	for (const raw of [
		null,
		'text',
		[],
		beat({ port: 0 }),
		beat({ port: 65536 }),
		beat({ port: '29070' }),
		beat({ playerCount: 1.5 }),
		beat({ maxPlayers: 256 }),
		beat({ map: '' }),
		beat({ map: '^1' }),
		beat({ players: 'Kira' }),
		beat({ players: Array.from({ length: 65 }, () => ({ name: 'x' })) }),
	])
		assert.equal(parseBeat(raw), null, JSON.stringify(raw)?.slice(0, 60));
});

test('a locked flag counts only as literal true, and a nameless scene is dropped', () => {
	assert.equal(parseBeat(beat({ locked: 'true' }))?.locked, undefined);
	assert.equal(parseBeat(beat({ scene: { name: '', planet: 'Hoth' } }))?.scene, undefined);
	assert.deepEqual(parseBeat(beat({ players: [{}, null, 7] }))?.players, [
		'Unnamed',
		'Unnamed',
		'Unnamed',
	]);
});

test('text loses colour codes, controls and invisible characters, and is capped', () => {
	assert.equal(clean('^1Kira ^#ff00ffVey^7', 64), 'Kira Vey');
	assert.equal(clean(`Ki${ch(0)}ra${ch(0x0a)}Vey${ch(0x7f)}`, 64), 'Kira Vey');
	// Right-to-left override, zero-width space, word joiner, BOM, line separator, lone surrogate.
	assert.equal(
		clean(
			`a${ch(0x202e)}b${ch(0x200b)}c${ch(0x2060)}d${ch(0xfeff)}e${ch(0x2028)}f${ch(0xd800)}g`,
			64,
		),
		'abcdefg',
	);
	// The zero-width joiner stays, so an emoji family survives; slicing never splits a pair.
	const family = '👩‍👩‍👧';
	assert.equal(clean(family, 64), family);
	assert.equal(clean('😀'.repeat(10), 3), '😀😀😀');
	assert.equal(clean(42, 64), '');
});

test('the pass is trimmed and must be 3 to 64 characters', () => {
	assert.equal(parsePass({ pass: '  abc ' }), 'abc');
	assert.equal(parsePass({ pass: 'ab' }), null);
	assert.equal(parsePass({ pass: 'x'.repeat(65) }), null);
	assert.equal(parsePass({ pass: 123 }), null);
	assert.equal(parsePass(null), null);
	assert.equal(isEnding({ state: 'ending' }), true);
	assert.equal(isEnding({ state: 'END' }), false);
	assert.equal(isExamplePass(' Flump '), true);
	assert.equal(isExamplePass('flumpy'), false);
});

test('pass hashes depend on the key and never contain the pass', async () => {
	const a = await hashPass('a'.repeat(32), 'secret pass');
	assert.match(a, /^[0-9a-f]{64}$/);
	assert.equal(await hashPass('a'.repeat(32), ' secret pass '), a);
	assert.notEqual(await hashPass('b'.repeat(32), 'secret pass'), a);
	assert.notEqual(await hashPass('a'.repeat(32), 'secret pasS'), a);
});

test('markdown that could link, mention, quote or format is escaped', () => {
	assert.equal(
		escapeMd('[free](https://evil.example)'),
		'\\[free\\]\\(https\\://evil\\.example\\)',
	);
	assert.equal(escapeMd('@everyone <@&1> <t:1:R>'), '\\@everyone \\<\\@&1\\> \\<t\\:1\\:R\\>');
	assert.equal(
		escapeMd('# big *b* _i_ ~s~ ||sp|| `c` > q - l 1. n'),
		'\\# big \\*b\\* \\_i\\_ \\~s\\~ \\|\\|sp\\|\\| \\`c\\` \\> q \\- l 1\\. n',
	);
});

test('the online card shows the server, scene and characters', () => {
	const b = parseBeat(
		beat({
			scene: { name: 'The Cantina', location: 'Mos Eisley', planet: 'Tatooine' },
			locked: true,
		}),
	)!;
	const payload = renderCard(b, 'online', 1_700_000_000_000, '203.0.113.7:29070') as Record<
		string,
		unknown
	>;
	assert.equal(payload.flags, 1 << 15);
	assert.deepEqual(payload.allowed_mentions, { parse: [] });
	const text = textOf(payload);
	assert.match(text, /^## 🟢 Mos Eisley Nights/);
	assert.match(text, /Online · \*\*mp\/ctf3\*\* · 2 of 32 players · 🔒 password/);
	assert.match(text, /### The Cantina\n-# Mos Eisley · Tatooine/);
	assert.match(text, /Kira Vey, Tobin Ashe/);
	assert.match(text, /`\/connect 203\.0\.113\.7:29070`/);
	assert.doesNotMatch(text, /<t:/);
});

test('the offline card says when the server was last seen, and nothing about who was on', () => {
	const text = textOf(
		renderCard(parseBeat(beat())!, 'offline', 1_700_000_000_000, '203.0.113.7:29070'),
	);
	assert.match(text, /^## 🔴 /);
	assert.match(text, /Offline · last seen <t:1700000000:R> on \*\*mp\/ctf3\*\*/);
	assert.doesNotMatch(text, /Kira/);
	assert.match(textOf(renderCard(null, 'offline', 0, 'x')), /Offline/);
});

test('a hostile heartbeat at every limit still makes a card within Discord’s 4,000 characters', () => {
	const worst = '[@'.repeat(32);
	const b: Beat = {
		hostname: worst,
		port: 1,
		map: worst,
		players: Array.from({ length: 64 }, () => worst),
		playerCount: 64,
		maxPlayers: 64,
		scene: { name: worst, location: worst, planet: worst },
	};
	const text = textOf(
		renderCard(b, 'online', 0, '[ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]:65535'),
	);
	assert.ok(text.length < 4000, `${text.length} characters`);
	assert.match(text, / and \d+ more$/m);
	const shown = text.split('\n').filter((line) => !line.includes('/connect'));
	assert.doesNotMatch(shown.join('\n').replace(/\\./g, ''), /[[@]/);
});

test('a card is green until two heartbeats are missed, or a minute after an ending one', () => {
	assert.equal(stateOf(0, false, 209_999), 'online');
	assert.equal(stateOf(0, false, 210_000), 'offline');
	assert.equal(stateOf(0, true, 59_999), 'online');
	assert.equal(stateOf(0, true, 60_000), 'offline');
	assert.equal(flipsAt(1000, true), 61_000);
});

test('the channel name gains the status emoji and keeps its own name', () => {
	const b = parseBeat(beat())!;
	assert.equal(channelStatus(b, 'online'), 'players');
	assert.equal(channelStatus({ ...b, playerCount: 0 }, 'online'), 'online');
	assert.equal(
		channelStatus({ ...b, locked: true }, 'online'),
		'players',
		'a password is not a status',
	);
	assert.equal(channelStatus(b, 'offline'), 'offline');
	assert.equal(channelStatus(null, 'online'), 'offline');
	assert.equal(channelName('server-status', 'online'), '🟢-server-status');
	assert.equal(channelName('🔴-server-status', 'players'), '👥-server-status');
	assert.equal(channelName('🟠--status', 'online'), '🟢-status');
	assert.equal(channelName('🔒-server-status', 'players'), '👥-server-status');
	assert.equal(channelName('🔴', 'online'), '🟢-server-status');
	assert.equal(Array.from(channelName('x'.repeat(120), 'online')).length, 100);
});

test('addresses: only IP addresses are keys, and IPv6 is bracketed for /connect', () => {
	assert.equal(cleanIp(' 203.0.113.7 '), '203.0.113.7');
	assert.equal(cleanIp('2001:DB8::1'), '2001:db8::1');
	assert.equal(cleanIp('evil.example'), null);
	assert.equal(cleanIp('1;DROP'), null);
	assert.equal(cleanIp(null), null);
	assert.equal(serverKey('203.0.113.7', 29070), '203.0.113.7:29070');
	assert.equal(serverKey('2001:db8::1', 29070), '[2001:db8::1]:29070');
});

test('limits count an IPv6 /64 as one network, and an IPv4 address as itself', async () => {
	const { network } = await import('../src/card.js');
	assert.equal(network('203.0.113.7'), '203.0.113.7');
	assert.equal(network('2001:db8:1:2::1'), '2001:db8:1:2::/64');
	assert.equal(network('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64');
	assert.equal(network('2001:db8::1'), '2001:db8:0:0::/64');
	assert.equal(network('::1'), '0:0:0:0::/64');
	assert.equal(network('::ffff:203.0.113.7'), '203.0.113.7');
});

test('cutting text never splits a character', async () => {
	const { truncate } = await import('../src/card.js');
	const cut = truncate(`h${'😀'.repeat(63)}`, 100);
	assert.ok(cut.length <= 100);
	assert.equal(cut, `h${'😀'.repeat(49)}`);
	assert.equal(truncate('short', 100), 'short');
});

test('characters that draw nothing are removed, and stacked marks are limited', () => {
	const tag = String.fromCodePoint(0xe0041);
	assert.equal(clean(`a${tag}b${ch(0x3164)}c${ch(0x2800)}d${ch(0x115f)}e`, 64), 'abcde');
	const smear = `Z${ch(0x0300, 0x0301, 0x0302, 0x0303, 0x0304)}`;
	assert.equal(clean(smear, 64), `Z${ch(0x0300, 0x0301)}`);
	// An emoji's variation selector is a mark too, and survives.
	assert.equal(clean('❤️', 64), '❤️');
});

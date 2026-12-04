import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
	DiscordError,
	editMessage,
	editReply,
	postMessage,
	renameChannel,
	verifyRequest,
} from '../src/discord.js';
import { APP, CHANNEL, discordError, fakeFetch, signer, TOKEN } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

test('a request Discord signed is verified, and any change to it is not', async () => {
	const { publicKey, sign } = await signer();
	const other = await signer();
	const body = '{"type":1}';
	const headers = new Headers(await sign(body));
	assert.equal(await verifyRequest(headers, body, publicKey), true);
	assert.equal(await verifyRequest(headers, '{"type":2}', publicKey), false);
	assert.equal(await verifyRequest(headers, body, other.publicKey), false);
	assert.equal(await verifyRequest(headers, body, undefined), false);
	assert.equal(await verifyRequest(headers, body, 'zz'.repeat(32)), false);
	assert.equal(await verifyRequest(new Headers(), body, publicKey), false);
	const forged = new Headers(headers);
	forged.set('x-signature-timestamp', String(Number(headers.get('x-signature-timestamp')) + 1));
	assert.equal(await verifyRequest(forged, body, publicKey), false);
});

test('a signature more than five minutes old or ahead is refused', async () => {
	const { publicKey, sign } = await signer();
	const body = '{"type":1}';
	const now = Date.now();
	const at = (offset: number) => String(Math.floor((now + offset) / 1000));
	assert.equal(
		await verifyRequest(new Headers(await sign(body, at(-299_000))), body, publicKey, now),
		true,
	);
	assert.equal(
		await verifyRequest(new Headers(await sign(body, at(-301_000))), body, publicKey, now),
		false,
	);
	assert.equal(
		await verifyRequest(new Headers(await sign(body, at(301_000))), body, publicKey, now),
		false,
	);
});

test('a rate limit says how long to wait and whether it is the whole bot', async () => {
	fakeFetch(() => discordError(429, { retry_after: 1.25, global: true, message: 'slow down' }));
	const error = await editMessage(TOKEN, CHANNEL, CHANNEL, {}).catch((e: unknown) => e);
	assert.ok(error instanceof DiscordError);
	assert.equal(error.status, 429);
	assert.equal(error.retryAfter, 1250);
	assert.equal(error.global, true);
	assert.doesNotMatch(error.message, /slow down/);
});

test('a refusal carries Discord’s code and nothing of the response', async () => {
	fakeFetch(() => discordError(404, { code: 10008, message: 'Unknown Message' }));
	const error = await editMessage(TOKEN, CHANNEL, CHANNEL, {}).catch((e: unknown) => e);
	assert.ok(error instanceof DiscordError);
	assert.equal(error.message, 'Discord answered 404 (code 10008)');
});

test('nothing that is not a Discord ID reaches a URL, and nothing is sent without a token', async () => {
	const { calls } = fakeFetch();
	for (const channel of ['../../users/@me', '1', `${CHANNEL}/messages`, ''])
		await assert.rejects(postMessage(TOKEN, channel, {}));
	await assert.rejects(editMessage(TOKEN, CHANNEL, 'abc', {}));
	await assert.rejects(renameChannel(undefined, CHANNEL, 'x'));
	await assert.rejects(postMessage('short', CHANNEL, {}));
	await assert.rejects(editReply(APP, '../../x', 'hi'));
	await assert.rejects(editReply('../x', 'i'.repeat(60), 'hi'));
	assert.equal(calls.length, 0);
});

test('the bot authenticates as itself; an interaction reply uses no bot token', async () => {
	const { calls } = fakeFetch();
	assert.match(await postMessage(TOKEN, CHANNEL, { content: 'x' }), /^\d+$/);
	await editReply(APP, 'i'.repeat(60), 'hello');
	assert.equal(calls[0].auth, `Bot ${TOKEN}`);
	assert.equal(calls[1].auth, null);
	assert.equal(calls[1].path, `/webhooks/${APP}/${'i'.repeat(60)}/messages/@original`);
	assert.deepEqual(calls[1].body, { content: 'hello', allowed_mentions: { parse: [] } });
});

test('a message ID Discord did not give is not trusted', async () => {
	fakeFetch(() => Response.json({ id: '../x' }));
	await assert.rejects(postMessage(TOKEN, CHANNEL, {}), /no message ID/);
});

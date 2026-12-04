// The Discord side: checking that an interaction came from Discord, and the few REST calls the
// app makes as its bot (post, edit and delete a message, read and rename a channel) or with an
// interaction's token (edit the reply). Every ID or token that goes into a URL is checked first,
// so nothing from a request can reach another path.

const API = 'https://discord.com/api/v10';
const USER_AGENT = 'DiscordBot (https://storyforce.fyi, 1.0)';
/** Discord's signed timestamps older or newer than this are refused. */
const SIGNATURE_WINDOW = 300_000;

export const SNOWFLAKE = /^\d{17,20}$/;
const INTERACTION_TOKEN = /^[A-Za-z0-9._-]{20,500}$/;

const fromHex = (value: string) =>
	Uint8Array.from(value.match(/../g) ?? [], (b) => parseInt(b, 16));

/**
 * Checks Discord's Ed25519 signature over the timestamp and the raw body, and that the timestamp
 * is within five minutes of now. Anything malformed is simply not verified.
 */
export async function verifyRequest(
	headers: Headers,
	body: string,
	publicKey: string | undefined,
	now = Date.now(),
): Promise<boolean> {
	const signature = headers.get('x-signature-ed25519') ?? '';
	const timestamp = headers.get('x-signature-timestamp') ?? '';
	if (
		!/^[0-9a-f]{64}$/i.test(publicKey ?? '') ||
		!/^[0-9a-f]{128}$/i.test(signature) ||
		!/^\d{1,12}$/.test(timestamp) ||
		Math.abs(now - Number(timestamp) * 1000) > SIGNATURE_WINDOW
	)
		return false;
	try {
		const key = await crypto.subtle.importKey(
			'raw',
			fromHex(publicKey!),
			{ name: 'Ed25519' },
			false,
			['verify'],
		);
		return await crypto.subtle.verify(
			'Ed25519',
			key,
			fromHex(signature),
			new TextEncoder().encode(timestamp + body),
		);
	} catch {
		return false;
	}
}

/** A refusal from Discord. The message carries the status and Discord's code, nothing else. */
export class DiscordError extends Error {
	constructor(
		readonly status: number,
		readonly code: number | null,
		/** For a 429: how long to wait, in milliseconds. */
		readonly retryAfter: number,
		/** For a 429: the limit is the whole bot's, not this one call's. */
		readonly global: boolean,
	) {
		super(`Discord answered ${status}${code === null ? '' : ` (code ${code})`}`);
		this.name = 'DiscordError';
	}
}

async function call(
	auth: string | null,
	method: string,
	path: string,
	body?: unknown,
): Promise<unknown> {
	const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
	if (auth) headers.Authorization = `Bot ${auth}`;
	if (body !== undefined) headers['Content-Type'] = 'application/json';
	const res = await fetch(`${API}${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		// Short enough that a card placement's few calls finish inside its 30 s.
		signal: AbortSignal.timeout(8_000),
	});
	if (res.status === 204) return null;
	const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
	if (res.ok) return data;
	const seconds =
		typeof data?.retry_after === 'number'
			? data.retry_after
			: Number(res.headers.get('retry-after'));
	throw new DiscordError(
		res.status,
		typeof data?.code === 'number' ? data.code : null,
		Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 5_000,
		data?.global === true || res.headers.get('x-ratelimit-scope') === 'global',
	);
}

function ids(...values: string[]): void {
	for (const value of values) if (!SNOWFLAKE.test(value)) throw new Error('Not a Discord ID');
}

function bot(token: string | undefined): string {
	const value = token?.trim() ?? '';
	if (!/^[A-Za-z0-9._-]{50,100}$/.test(value)) throw new Error('DISCORD_BOT_TOKEN is not set');
	return value;
}

export async function postMessage(
	token: string | undefined,
	channel: string,
	payload: object,
): Promise<string> {
	ids(channel);
	const message = (await call(bot(token), 'POST', `/channels/${channel}/messages`, payload)) as {
		id?: unknown;
	} | null;
	if (typeof message?.id !== 'string' || !SNOWFLAKE.test(message.id))
		throw new Error('Discord returned no message ID');
	return message.id;
}

export async function editMessage(
	token: string | undefined,
	channel: string,
	message: string,
	payload: object,
): Promise<void> {
	ids(channel, message);
	await call(bot(token), 'PATCH', `/channels/${channel}/messages/${message}`, payload);
}

export async function deleteMessage(
	token: string | undefined,
	channel: string,
	message: string,
): Promise<void> {
	ids(channel, message);
	await call(bot(token), 'DELETE', `/channels/${channel}/messages/${message}`);
}

export async function channelNameOf(token: string | undefined, channel: string): Promise<string> {
	ids(channel);
	const data = (await call(bot(token), 'GET', `/channels/${channel}`)) as { name?: unknown };
	return typeof data?.name === 'string' ? data.name : '';
}

export async function renameChannel(
	token: string | undefined,
	channel: string,
	name: string,
): Promise<void> {
	ids(channel);
	await call(bot(token), 'PATCH', `/channels/${channel}`, { name });
}

/** Replaces the deferred reply to an interaction. Needs no bot token: the interaction's own. */
export async function editReply(
	application: string,
	interactionToken: string,
	content: string,
): Promise<void> {
	ids(application);
	if (!INTERACTION_TOKEN.test(interactionToken)) throw new Error('Not an interaction token');
	await call(null, 'PATCH', `/webhooks/${application}/${interactionToken}/messages/@original`, {
		content,
		allowed_mentions: { parse: [] },
	});
}

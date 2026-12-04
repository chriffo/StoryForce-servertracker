// The Worker in front of two paths of api.storyforce.fyi.
//
// /heartbeat: every StoryForce server's heartbeat goes on to the origin unchanged, and the origin's
// answer comes back to the game unchanged; recording it here happens beside that and can never
// change it. If this Worker fails, Cloudflare sends the request on as though it were absent.
//
// /servertracker/interactions: this app's Discord interactions endpoint, for /servertracker.
import {
	channelStatus,
	cleanIp,
	escapeMd,
	hashCard,
	hashPass,
	isEnding,
	isExamplePass,
	network,
	parseBeat,
	parsePass,
	renderCard,
	stateOf,
	truncate,
	MAX_BODY,
	MIN_PASS,
	type Beat,
} from './card.js';
import {
	deleteMessage,
	DiscordError,
	editReply,
	postMessage,
	verifyRequest,
	SNOWFLAKE,
} from './discord.js';
import { describe, LIMITS, type Room, type TrackerApi } from './store.js';

export interface Env {
	TRACKER: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): TrackerApi };
	/** Optional: Cloudflare's rate limiter, keyed by network, before a heartbeat is recorded. */
	BEAT_LIMIT?: { limit(options: { key: string }): Promise<{ success: boolean }> };
	/** Vars: public values from the Discord developer portal. */
	DISCORD_APPLICATION_ID?: string;
	DISCORD_PUBLIC_KEY?: string;
	/** Secrets. */
	DISCORD_BOT_TOKEN?: string;
	PASS_KEY?: string;
}

/** Interactions this app answers are a few kilobytes; nothing larger is read. */
const MAX_INTERACTION = 65_536;

const ADMINISTRATOR = 1n << 3n;
const MANAGE_CHANNELS = 1n << 4n;
const MANAGE_GUILD = 1n << 5n;
const VIEW_CHANNEL = 1n << 10n;
const SEND_MESSAGES = 1n << 11n;
const MANAGE_THREADS = 1n << 34n;
const SEND_MESSAGES_IN_THREADS = 1n << 38n;
/** Discord's thread channel types: announcement, public and private threads. */
const THREADS = new Set([10, 11, 12]);

export const tracker = (env: Env): TrackerApi => env.TRACKER.get(env.TRACKER.idFromName('tracker'));

const passKey = (env: Env): string | null =>
	env.PASS_KEY && env.PASS_KEY.length >= 32 ? env.PASS_KEY : null;

export async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const path = new URL(request.url).pathname;
	if (path === '/heartbeat') return heartbeat(request, env, ctx);
	if (path === '/servertracker/interactions') return interactions(request, env, ctx);
	return new Response('Not found', { status: 404 });
}

function declaredSize(request: Request): number {
	const size = Number(request.headers.get('content-length'));
	return Number.isSafeInteger(size) && size > 0 ? size : Infinity;
}

/** The body as text, or null when it is larger than `max` bytes. */
export async function readBounded(request: Request, max: number): Promise<string | null> {
	if (!request.body) return '';
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

async function heartbeat(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	ctx.passThroughOnException();
	const at = Date.now();
	let copy: Request | null = null;
	try {
		if (request.method === 'POST' && declaredSize(request) <= MAX_BODY)
			copy = request.clone() as Request;
	} catch {
		copy = null;
	}
	// A subrequest to the route's own host goes to the origin, not back into this Worker.
	const answer = fetch(request);
	if (copy) ctx.waitUntil(record(copy, env, at));
	return answer;
}

async function record(copy: Request, env: Env, at: number): Promise<void> {
	try {
		const secret = passKey(env);
		const ip = cleanIp(copy.headers.get('cf-connecting-ip'));
		if (!secret || !ip) return;
		if (env.BEAT_LIMIT && !(await env.BEAT_LIMIT.limit({ key: network(ip) })).success) return;
		const text = await readBounded(copy, MAX_BODY);
		if (!text) return;
		let raw: unknown;
		try {
			raw = JSON.parse(text);
		} catch {
			return;
		}
		const beat = parseBeat(raw);
		const pass = parsePass(raw);
		// A pass this app will not look up is not worth keeping a server for.
		if (!beat || !pass || pass.length < MIN_PASS) return;
		await tracker(env).recordBeat({
			ip,
			beat,
			passHash: await hashPass(secret, pass),
			ending: isEnding(raw),
			at,
		});
	} catch (error) {
		console.error(`servertracker: heartbeat not recorded: ${describe(error)}`);
	}
}

interface Interaction {
	type: number;
	application_id?: string;
	token?: string;
	guild_id?: string;
	channel_id?: string;
	channel?: { id?: string; type?: number };
	member?: { user?: { id?: string }; permissions?: string };
	app_permissions?: string;
	data?: { name?: string; options?: { name?: string; value?: unknown }[] };
}

const reply = (content: string) =>
	Response.json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });

function option(i: Interaction, name: string): string {
	const value = i.data?.options?.find((o) => o.name === name)?.value;
	return typeof value === 'string' ? value.trim() : '';
}

function bits(value: string | undefined): bigint | null {
	return value && /^\d{1,20}$/.test(value) ? BigInt(value) : null;
}

/**
 * Placing a card makes the bot rename the channel, so the person needs Manage Channels there as
 * well as Manage Server. Discord's default permission on the command is only what the menu
 * shows, and a server's admins can change it; this is the check that holds.
 */
function mayPlace(i: Interaction): boolean {
	const p = bits(i.member?.permissions);
	if (p === null) return false;
	return (
		(p & ADMINISTRATOR) !== 0n || ((p & MANAGE_GUILD) !== 0n && (p & MANAGE_CHANNELS) !== 0n)
	);
}

interface BotAccess {
	/** What the bot lacks to post the card, as a channel's own settings name it. */
	missing: string[];
	/** What it lacks to rename the channel, or null when it may. */
	renameNeeds: string | null;
	/** Where a host allows them. */
	where: string;
}

/**
 * What the bot may do where the command was run, from Discord's `app_permissions`. The invite
 * grants nothing beyond `@everyone`, so a host may have to allow these on the channel. In a
 * thread they are the thread permissions, set on the channel it belongs to. When Discord sends
 * no permissions, the bot tries, and Discord's answer decides.
 */
function botAccess(i: Interaction): BotAccess {
	const thread = THREADS.has(Number(i.channel?.type));
	const where = thread
		? 'the settings of the channel this thread is in'
		: "this channel's settings";
	const p = bits(i.app_permissions);
	if (p === null || (p & ADMINISTRATOR) !== 0n) return { missing: [], renameNeeds: null, where };
	const post: [bigint, string][] = [
		[VIEW_CHANNEL, 'View Channel'],
		thread
			? [SEND_MESSAGES_IN_THREADS, 'Send Messages in Threads']
			: [SEND_MESSAGES, 'Send Messages'],
	];
	const [rename, renameName] = thread
		? [MANAGE_THREADS, 'Manage Threads']
		: [MANAGE_CHANNELS, 'Manage Channel'];
	return {
		missing: post.filter(([bit]) => (p & bit) === 0n).map(([, name]) => name),
		renameNeeds: (p & rename) !== 0n ? null : renameName,
		where,
	};
}

const bold = (names: string[]) => names.map((n) => `**${n}**`).join(' and ');

/** Who and where, when all three are Discord IDs: guild-only, as the command is registered. */
function place(i: Interaction): { guildId: string; channelId: string; userId: string } | null {
	const guildId = i.guild_id ?? '';
	const channelId = i.channel?.id ?? i.channel_id ?? '';
	const userId = i.member?.user?.id ?? '';
	return SNOWFLAKE.test(guildId) && SNOWFLAKE.test(channelId) && SNOWFLAKE.test(userId)
		? { guildId, channelId, userId }
		: null;
}

const ready = (env: Env): boolean =>
	Boolean(
		passKey(env) && env.DISCORD_BOT_TOKEN && SNOWFLAKE.test(env.DISCORD_APPLICATION_ID ?? ''),
	);

async function interactions(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
	// A body without Content-Length is still read only up to the limit.
	if (request.headers.has('content-length') && declaredSize(request) > MAX_INTERACTION)
		return new Response('Too large', { status: 413 });
	const body = await readBounded(request, MAX_INTERACTION);
	if (body === null) return new Response('Too large', { status: 413 });
	if (!(await verifyRequest(request.headers, body, env.DISCORD_PUBLIC_KEY)))
		return new Response('Invalid signature', { status: 401 });
	let i: Interaction;
	try {
		i = JSON.parse(body) as Interaction;
	} catch {
		return new Response('Bad request', { status: 400 });
	}
	if (i.type === 1) return Response.json({ type: 1 });
	if (i.application_id !== env.DISCORD_APPLICATION_ID || i.data?.name !== 'servertracker')
		return new Response('Unknown interaction', { status: 400 });
	if (i.type === 4) return suggest(i, env);
	if (i.type === 2) return command(i, env, ctx);
	return new Response('Unknown interaction', { status: 400 });
}

const full = (room: Exclude<Room, 'ok'> | 'gone'): string =>
	({
		gone: 'That server stopped reporting just now. Run /servertracker again once it is back.',
		guild:
			`This Discord server has the most tracker cards allowed (${LIMITS.cardsPerGuild}). ` +
			'Run /servertracker in a channel that has one to replace it.',
		server: `That game server already has the most tracker cards allowed (${LIMITS.cardsPerServer}).`,
		full: 'The tracker is full just now. Try again later.',
	})[room];

const NO_CHOICES = () => Response.json({ type: 8, data: { choices: [] } });

/** A suggestion's text: Discord takes 100 UTF-16 units, so it is cut between characters. */
const label = (s: { key: string; beat: Beat }) =>
	truncate(
		`${s.beat.hostname} · ${s.beat.map} · ${s.beat.playerCount}/${s.beat.maxPlayers} (${s.key})`,
		100,
	);

/** Suggestions for the server option: only servers using the pass typed beside it. */
async function suggest(i: Interaction, env: Env): Promise<Response> {
	const where = place(i);
	const secret = passKey(env);
	const pass = option(i, 'pass');
	if (!ready(env) || !secret || !where || !mayPlace(i)) return NO_CHOICES();
	if (pass.length < MIN_PASS || pass.length > 64 || isExamplePass(pass)) return NO_CHOICES();
	const found = await tracker(env).lookup({
		passHash: await hashPass(secret, pass),
		now: Date.now(),
	});
	const typed = option(i, 'server').toLowerCase();
	const choices = found
		.map((s) => ({ name: label(s), value: s.key }))
		.filter((c) => !typed || c.name.toLowerCase().includes(typed))
		.slice(0, 25);
	return Response.json({ type: 8, data: { choices } });
}

function command(i: Interaction, env: Env, ctx: ExecutionContext): Response {
	if (!ready(env)) return reply('The server tracker is not set up yet.');
	const where = place(i);
	if (!where || !i.token) return reply('Run /servertracker in a channel of your Discord server.');
	if (!mayPlace(i))
		return reply('You need the Manage Server and Manage Channels permissions to place a card.');
	const access = botAccess(i);
	if (access.missing.length)
		return reply(
			`I cannot post here yet. In ${access.where} (Edit Channel, Permissions), add me and ` +
				`allow ${bold(access.missing)}, then run /servertracker again.`,
		);
	const pass = option(i, 'pass');
	if (pass.length < 3 || pass.length > 64)
		return reply("Enter your server's tracker pass, the sf_trackerpass in its settings.");
	if (isExamplePass(pass))
		return reply(
			'That is the example pass from the StoryForce docs, so anyone could use it. Set your own ' +
				'sf_trackerpass on the game server, then run this again.',
		);
	if (pass.length < MIN_PASS)
		return reply(
			`Tracker passes need at least ${MIN_PASS} characters to be found, so a short one cannot ` +
				'be guessed. Set a longer sf_trackerpass on the game server, then run this again.',
		);
	ctx.waitUntil(post(i, env, where, access, pass, option(i, 'server')));
	return Response.json({ type: 5, data: { flags: 64 } });
}

async function post(
	i: Interaction,
	env: Env,
	where: { guildId: string; channelId: string; userId: string },
	access: BotAccess,
	pass: string,
	picked: string,
): Promise<void> {
	const say = (content: string) =>
		editReply(env.DISCORD_APPLICATION_ID!, i.token!, content).catch((error) =>
			console.error(`servertracker: reply not sent: ${describe(error)}`),
		);
	const token = env.DISCORD_BOT_TOKEN;
	const store = tracker(env);
	try {
		const found = await store.lookup({
			passHash: await hashPass(passKey(env)!, pass),
			key: picked || undefined,
			now: Date.now(),
		});
		if (!found.length)
			return say(
				picked
					? 'No server with that pass matches. Pick one from the suggestions.'
					: 'No server has reported with that pass in the last day. Check that sf_tracker ' +
							'is 1 and sf_trackerpass matches on the game server.',
			);
		if (!picked && found.length > 1)
			return say('More than one server uses that pass. Pick one with the server option.');
		const server = found[0];
		let room = await store.room(where.guildId, where.channelId, server.key);
		if (room === 'server' || room === 'guild') {
			// A card deleted in Discord may still hold the place: check, then ask again.
			await store.confirm(
				room === 'server' ? { serverKey: server.key } : { guildId: where.guildId },
				where.channelId,
			);
			room = await store.room(where.guildId, where.channelId, server.key);
		}
		if (room !== 'ok') return say(full(room));
		const state = stateOf(server.beatAt, server.ending, Date.now());
		const payload = renderCard(server.beat, state, server.beatAt, server.key);
		const shown = await hashCard(payload);
		const messageId = await postMessage(token, where.channelId, payload);
		// From here the message exists: if it cannot be stored, it is taken down again, so no
		// card is left in the channel that nothing will ever update.
		const kept = await store
			.commitCard({
				channelId: where.channelId,
				guildId: where.guildId,
				messageId,
				serverKey: server.key,
				shown,
				state,
				want: channelStatus(server.beat, state),
				renames: access.renameNeeds === null,
			})
			.catch(async (error: unknown) => {
				await deleteMessage(token, where.channelId, messageId).catch(() => {});
				throw error;
			});
		if (!kept.ok) {
			await deleteMessage(token, where.channelId, messageId).catch(() => {});
			return say(full(kept.room));
		}
		if (kept.previous)
			await deleteMessage(token, where.channelId, kept.previous).catch(() => {});
		await say(
			`Tracking **${escapeMd(server.beat.hostname)}** here.` +
				(access.renameNeeds === null
					? ' The channel name shows its status too.'
					: ` To show its status in the channel name too, allow me ` +
						`**${access.renameNeeds}** in ${access.where} (Edit Channel, Permissions), ` +
						'then run /servertracker here again.'),
		);
	} catch (error) {
		console.error(`servertracker: card not placed: ${describe(error)}`);
		// Only Discord saying so means permissions; anything else is worth another try.
		await say(
			error instanceof DiscordError && error.status === 403
				? `The card could not be posted. In ${access.where} (Edit Channel, Permissions), ` +
						'check that I am allowed to view the channel and send messages there.'
				: 'Something went wrong placing the card. Try again in a moment.',
		);
	}
}

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { TrackerCore, type Storage } from '../src/store.js';
import type { Env } from '../src/worker.js';

export const APP = '111111111111111111';
export const GUILD = '222222222222222222';
export const CHANNEL = '333333333333333333';
export const USER = '444444444444444444';
export const TOKEN = `${'a'.repeat(24)}.${'b'.repeat(6)}.${'c'.repeat(38)}`;
export const PASS_KEY = 'k'.repeat(64);
export const INTERACTION_TOKEN = 'i'.repeat(60);

/** A Durable Object's SQL storage and alarm, on Node's in-memory SQLite. */
export function memoryStorage() {
	const db = new DatabaseSync(':memory:');
	const state = { alarm: null as number | null };
	const storage: Storage = {
		sql: {
			exec<T>(query: string, ...bindings: unknown[]) {
				const statement = db.prepare(query);
				const values = bindings as SQLInputValue[];
				const rows = /^\s*select\b|\breturning\b/i.test(query)
					? statement.all(...values).map((row) => ({ ...row }))
					: (statement.run(...values), []);
				return { toArray: () => rows as T[] };
			},
		},
		getAlarm: async () => state.alarm,
		setAlarm: async (at: number) => {
			state.alarm = at;
		},
	};
	return { db, storage, state };
}

/** A TrackerCore on in-memory storage. Pass null for a deployment with no bot token yet. */
export function core(clock: () => number = Date.now, token: string | null = TOKEN) {
	const memory = memoryStorage();
	return { ...memory, core: new TrackerCore(memory.storage, () => token ?? undefined, clock) };
}

export function env(tracker: TrackerCore, publicKey: string, extra: Partial<Env> = {}): Env {
	return {
		TRACKER: { idFromName: () => ({}) as DurableObjectId, get: () => tracker },
		DISCORD_APPLICATION_ID: APP,
		DISCORD_PUBLIC_KEY: publicKey,
		DISCORD_BOT_TOKEN: TOKEN,
		PASS_KEY,
		...extra,
	};
}

export function context() {
	const pending: Promise<unknown>[] = [];
	let passThrough = false;
	const ctx = {
		waitUntil: (p: Promise<unknown>) => void pending.push(p),
		passThroughOnException: () => void (passThrough = true),
		props: {},
	} as unknown as ExecutionContext;
	return { ctx, settle: () => Promise.all(pending), passThrough: () => passThrough };
}

export interface Call {
	method: string;
	path: string;
	body: Record<string, unknown> | null;
	auth: string | null;
}

/**
 * Stands in for Discord (and, for any other host, the origin). `override` may answer a call
 * itself; otherwise Discord behaves: messages get fresh IDs, channels keep their names.
 */
export function fakeFetch(
	override: (call: Call) => Response | undefined | Promise<Response | undefined> = () =>
		undefined,
	origin: (request: Request) => Response | Promise<Response> = () =>
		new Response('ok', { status: 200 }),
) {
	const calls: Call[] = [];
	const reached: Request[] = [];
	const names = new Map<string, string>();
	let next = 500000000000000000n;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = input instanceof Request ? input : new Request(input, init);
		const url = new URL(request.url);
		if (url.hostname !== 'discord.com') {
			reached.push(request);
			return origin(request);
		}
		const text = init?.body ? String(init.body) : '';
		const call: Call = {
			method: request.method,
			path: url.pathname.replace('/api/v10', ''),
			body: text ? JSON.parse(text) : null,
			auth: request.headers.get('authorization'),
		};
		calls.push(call);
		const answer = await override(call);
		if (answer) return answer;
		const channel = call.path.match(/^\/channels\/(\d+)$/)?.[1];
		if (channel && call.method === 'GET')
			return Response.json({ id: channel, name: names.get(channel) ?? 'server-status' });
		if (channel && call.method === 'PATCH') {
			names.set(channel, String(call.body?.name));
			return Response.json({ id: channel });
		}
		if (call.method === 'POST' && /\/messages$/.test(call.path))
			return Response.json({ id: String(next++) });
		if (call.method === 'DELETE') return new Response(null, { status: 204 });
		return Response.json({});
	}) as typeof fetch;
	return { calls, reached, names };
}

export const discordError = (status: number, body: object = {}, headers: HeadersInit = {}) =>
	Response.json(body, { status, headers });

/** An Ed25519 key pair standing in for Discord's, and requests signed with it. */
export async function signer() {
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
		'sign',
		'verify',
	])) as CryptoKeyPair;
	const raw = await crypto.subtle.exportKey('raw', keys.publicKey);
	const publicKey = Buffer.from(raw as ArrayBuffer).toString('hex');
	async function sign(body: string, timestamp = String(Math.floor(Date.now() / 1000))) {
		const signature = await crypto.subtle.sign(
			'Ed25519',
			keys.privateKey,
			new TextEncoder().encode(timestamp + body),
		);
		return {
			'x-signature-ed25519': Buffer.from(signature).toString('hex'),
			'x-signature-timestamp': timestamp,
		};
	}
	return { publicKey, sign };
}

export function beat(extra: Record<string, unknown> = {}) {
	return {
		hostname: 'Mos Eisley Nights',
		port: 29070,
		map: 'mp/ctf3',
		players: [{ name: 'Kira Vey', char: 'kira' }, { name: 'Tobin Ashe' }],
		playerCount: 2,
		connecting: 0,
		maxPlayers: 32,
		uptime: 120,
		pass: 'correct horse',
		...extra,
	};
}

// What a heartbeat may carry, how it is cleaned, and the card and channel name it becomes.
//
// Every string in a heartbeat is a game server operator's text, so it is treated as hostile:
// colour codes, control characters and invisible or direction-changing characters are removed,
// lengths are capped, and Discord markdown is escaped wherever it is shown. The heartbeat format
// is the game's own tracker heartbeat; fields this app does not use are dropped.

/** The game caps a heartbeat well under this; anything larger is not read. */
export const MAX_BODY = 16_384;
/** A card turns red this long after the last heartbeat: two missed 90 s heartbeats plus jitter. */
export const ONLINE_WINDOW = 210_000;
/** After an "ending" heartbeat (a map change or a clean stop) it turns red after this instead. */
export const ENDING_WINDOW = 60_000;

export interface Beat {
	hostname: string;
	port: number;
	map: string;
	/** Display names: the character's name, or the in-game name of someone not on a character. */
	players: string[];
	playerCount: number;
	maxPlayers: number;
	scene?: { name: string; location?: string; planet?: string };
	/** The server has a join password. */
	locked?: true;
}

export type State = 'online' | 'offline';
export type Status = 'players' | 'online' | 'offline';

const COLOUR_CODES = /\^#[0-9a-fA-F]{6}|\^[^]/gu;
// C0 and C1 controls, soft hyphen, and the invisible and direction-changing characters (bidi
// marks, embeddings, overrides and isolates, zero-width spaces, word joiners, the BOM). U+200D,
// the zero-width joiner, stays: emoji sequences need it.
const INVISIBLE =
	/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;
// Tag characters, the Hangul fillers and the blank braille pattern also draw nothing.
const BLANK = /[\u{e0000}-\u{e007f}\u115f\u1160\u2800\u3164\uffa0]/gu;
// More than two combining marks on one character only stack into a smear.
const MARK_RUN = /(\p{M}\p{M})\p{M}+/gu;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** A heartbeat string made safe to store and show: never longer than `max` characters. */
export function clean(value: unknown, max: number): string {
	if (typeof value !== 'string') return '';
	const text = value
		.replace(LONE_SURROGATE, '')
		.replace(COLOUR_CODES, '')
		.replace(/[\t\n\v\f\r]/g, ' ')
		.replace(INVISIBLE, '')
		.replace(BLANK, '')
		.replace(MARK_RUN, '$1')
		.replace(/\s+/g, ' ')
		.trim();
	return Array.from(text).slice(0, max).join('').trim();
}

const integer = (value: unknown, min: number, max: number): number | null =>
	typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
		? value
		: null;

/** A checked, re-built heartbeat, or null when it is not one. Raw bytes are never kept. */
export function parseBeat(raw: unknown): Beat | null {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const port = integer(r.port, 1, 65535);
	const playerCount = integer(r.playerCount, 0, 255);
	const maxPlayers = integer(r.maxPlayers, 0, 255);
	const map = clean(r.map, 64);
	if (port === null || playerCount === null || maxPlayers === null || !map) return null;
	if (!Array.isArray(r.players) || r.players.length > 64) return null;
	const players = r.players.map((p: unknown) =>
		typeof p === 'object' && p !== null
			? clean((p as Record<string, unknown>).name, 64) || 'Unnamed'
			: 'Unnamed',
	);
	const beat: Beat = {
		hostname: clean(r.hostname, 64) || 'StoryForce server',
		port,
		map,
		players,
		playerCount,
		maxPlayers,
	};
	if (typeof r.scene === 'object' && r.scene !== null) {
		const s = r.scene as Record<string, unknown>;
		const name = clean(s.name, 64);
		const location = clean(s.location, 64);
		const planet = clean(s.planet, 64);
		if (name)
			beat.scene = {
				name,
				...(location ? { location } : {}),
				...(planet ? { planet } : {}),
			};
	}
	if (r.locked === true) beat.locked = true;
	return beat;
}

/** The tracker pass, as the game checks it: 3 to 64 characters. */
export function parsePass(raw: unknown): string | null {
	const pass = (raw as Record<string, unknown> | null)?.pass;
	if (typeof pass !== 'string') return null;
	const trimmed = pass.trim();
	return trimmed.length >= 3 && trimmed.length <= 64 ? trimmed : null;
}

/**
 * The shortest pass this app records or looks up. The game accepts 3 characters, but a pass is
 * the only thing between a server and anyone who wants its address and players, and the
 * shortest ones are guessed first.
 */
export const MIN_PASS = 5;

export const isEnding = (raw: unknown): boolean =>
	(raw as Record<string, unknown> | null)?.state === 'ending';

/**
 * The pass in StoryForce's server settings example. Anyone can read it there, so it finds
 * nothing: an operator who left it in place has not chosen a pass.
 */
export const isExamplePass = (pass: string): boolean => pass.trim().toLowerCase() === 'flump';

const utf8 = new TextEncoder();
const hex = (bytes: ArrayBuffer) =>
	Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
let hmac: { secret: string; key: Promise<CryptoKey> } | null = null;

/**
 * The stored form of a tracker pass: HMAC-SHA-256 under the PASS_KEY secret. A copy of the
 * stored hashes is no help in guessing passes without the key.
 */
export async function hashPass(secret: string, pass: string): Promise<string> {
	if (hmac?.secret !== secret)
		hmac = {
			secret,
			key: crypto.subtle.importKey(
				'raw',
				utf8.encode(secret),
				{ name: 'HMAC', hash: 'SHA-256' },
				false,
				['sign'],
			),
		};
	return hex(await crypto.subtle.sign('HMAC', await hmac.key, utf8.encode(pass.trim())));
}

/** Tells a card edit that changes nothing from one that does. */
export async function hashCard(payload: object): Promise<string> {
	return hex(await crypto.subtle.digest('SHA-256', utf8.encode(JSON.stringify(payload))));
}

/** The connecting address as Cloudflare gives it, or null when it is not an IP address. */
export function cleanIp(raw: string | null): string | null {
	const ip = raw?.trim().toLowerCase() ?? '';
	return /^[0-9a-f:.]{2,45}$/.test(ip) && /[.:]/.test(ip) ? ip : null;
}

/**
 * The network an address belongs to, for limits: an IPv4 address itself, or an IPv6 address's
 * /64, which one host is usually given whole. Without this, one IPv6 host could pass as millions.
 */
export function network(ip: string): string {
	if (!ip.includes(':')) return ip;
	const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
	if (mapped) return mapped[1];
	const halves = ip.split('::');
	if (halves.length > 2) return ip;
	const head = halves[0] ? halves[0].split(':') : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
	const groups =
		halves.length === 2
			? [
					...head,
					...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'),
					...tail,
				]
			: head;
	return `${groups
		.slice(0, 4)
		.map((g) => (parseInt(g, 16) || 0).toString(16))
		.join(':')}::/64`;
}

/** At most `max` UTF-16 units, cut between characters, never inside one. */
export function truncate(text: string, max: number): string {
	let out = '';
	for (const char of text) {
		if (out.length + char.length > max) break;
		out += char;
	}
	return out;
}

/** A server is its connecting address plus the port it reports, which is also its /connect. */
export const serverKey = (ip: string, port: number): string =>
	ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;

export const flipsAt = (beatAt: number, ending: boolean): number =>
	beatAt + (ending ? ENDING_WINDOW : ONLINE_WINDOW);

export const stateOf = (beatAt: number, ending: boolean, now: number): State =>
	now < flipsAt(beatAt, ending) ? 'online' : 'offline';

/** What the channel name shows: online splits on anyone being in. A password shows on the card. */
export function channelStatus(beat: Beat | null, state: State): Status {
	if (state === 'offline' || !beat) return 'offline';
	return beat.playerCount > 0 ? 'players' : 'online';
}

const STATUS_EMOJI: Record<Status, string> = {
	players: '👥',
	online: '🟢',
	offline: '🔴',
};

/**
 * The channel's name with the status emoji in front. Any earlier status emoji is replaced, so a
 * name someone typed by hand survives. 🟠 and 🔒 are replaced too, though this app never sets
 * them.
 */
export function channelName(current: string, status: Status): string {
	const base = current.replace(/^(?:🔒|👥|🟢|🟠|🔴)[-_~ ]*/u, '') || 'server-status';
	return Array.from(`${STATUS_EMOJI[status]}-${base}`).slice(0, 100).join('');
}

/**
 * Escapes Discord markdown, and with it masked links (brackets), headings, quotes, lists,
 * timestamps and mentions (angle brackets), and bare links (the colon after the scheme).
 */
export const escapeMd = (value: string): string => value.replace(/[\\*_`~|>#<[\]().:@-]/g, '\\$&');

const ACCENT: Record<State, number> = { online: 0x23a55a, offline: 0xf23f43 };
const text = (content: string) => ({ type: 10, content });
const separator = () => ({ type: 14, divider: true, spacing: 1 });
/** Room left for the roster in the card's 4,000 characters after everything else. */
const ROSTER_BUDGET = 2_500;

function roster(names: string[]): string {
	let out = '';
	for (let i = 0; i < names.length; i++) {
		const next = (out ? ', ' : '') + escapeMd(names[i]);
		if (out.length + next.length > ROSTER_BUDGET) return `${out} and ${names.length - i} more`;
		out += next;
	}
	return out;
}

/**
 * The card: a Components V2 message, green or red. Its only timestamp is the last heartbeat's,
 * shown once the server is offline, so an unchanged server never needs an edit.
 */
export function renderCard(beat: Beat | null, state: State, beatAt: number, key: string): object {
	const dot = state === 'online' ? '🟢' : '🔴';
	const blocks: object[] = [text(`## ${dot} ${escapeMd(beat?.hostname ?? 'StoryForce server')}`)];
	if (state === 'online' && beat) {
		const players = `${beat.playerCount} of ${beat.maxPlayers} player${beat.maxPlayers === 1 ? '' : 's'}`;
		blocks.push(
			text(
				`Online · **${escapeMd(beat.map)}** · ${players}${beat.locked ? ' · 🔒 password' : ''}`,
			),
		);
		if (beat.scene || beat.players.length) {
			blocks.push(separator());
			if (beat.scene) {
				blocks.push(text(`### ${escapeMd(beat.scene.name)}`));
				const where = [beat.scene.location, beat.scene.planet].filter(Boolean) as string[];
				if (where.length) blocks.push(text(`-# ${where.map(escapeMd).join(' · ')}`));
			}
			if (beat.players.length) blocks.push(text(roster(beat.players)));
		}
	} else {
		const seen = Math.floor(beatAt / 1000);
		blocks.push(
			text(
				beat ? `Offline · last seen <t:${seen}:R> on **${escapeMd(beat.map)}**` : 'Offline',
			),
		);
	}
	blocks.push(separator());
	// The key is an address this app built from digits, dots, colons and brackets: no escaping.
	blocks.push(text(`-# \`/connect ${key}\``));
	return {
		flags: 1 << 15, // IS_COMPONENTS_V2
		components: [{ type: 17, accent_color: ACCENT[state], components: blocks }],
		allowed_mentions: { parse: [] },
	};
}

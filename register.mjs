#!/usr/bin/env node
// Registers /servertracker as this app's only global command, replacing whatever was registered.
//
//   node register.mjs <file holding the bot token> <application ID>
//
// The token is read from the file and never printed. The application ID must be the token's own
// application, so a wrong token file cannot replace another app's commands.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const API = 'https://discord.com/api/v10';
const USER_AGENT = 'DiscordBot (https://storyforce.fyi, 1.0)';
const MANAGE_CHANNELS = 1n << 4n;
const MANAGE_GUILD = 1n << 5n;

export const COMMAND = {
	name: 'servertracker',
	description: 'Post a live StoryForce server status card in this channel',
	type: 1,
	// What Discord's menu asks for. The Worker checks the same itself (src/worker.ts, mayPlace).
	default_member_permissions: String(MANAGE_GUILD | MANAGE_CHANNELS),
	contexts: [0],
	integration_types: [0],
	options: [
		{
			type: 3,
			name: 'pass',
			description: "Your server's tracker pass (sf_trackerpass in its settings)",
			required: true,
			min_length: 3,
			max_length: 64,
		},
		{
			type: 3,
			name: 'server',
			description: 'Which of your servers to track (suggested once the pass is typed)',
			required: false,
			autocomplete: true,
			max_length: 100,
		},
	],
};

/**
 * @param {string} token
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 */
async function api(token, method, path, body) {
	const res = await fetch(`${API}${path}`, {
		method,
		headers: {
			Authorization: `Bot ${token}`,
			'User-Agent': USER_AGENT,
			...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const data = await res.json().catch(() => null);
	if (!res.ok)
		throw new Error(
			`${method} ${path}: Discord answered ${res.status} (code ${data?.code ?? '?'})`,
		);
	return data;
}

async function main() {
	const [file, expected] = process.argv.slice(2);
	if (!file || !/^\d{17,20}$/.test(expected ?? ''))
		throw new Error('Usage: node register.mjs <file holding the bot token> <application ID>');
	const token = readFileSync(file, 'utf8').trim();
	if (!/^[A-Za-z0-9._-]{50,100}$/.test(token))
		throw new Error(`${file} does not hold a bot token`);
	const app = await api(token, 'GET', '/oauth2/applications/@me');
	if (app.id !== expected)
		throw new Error(
			`That token belongs to ${app.name} (${app.id}), not ${expected}: nothing changed`,
		);
	/** @type {{ name: string }[]} */
	const registered = await api(token, 'PUT', `/applications/${app.id}/commands`, [COMMAND]);
	console.log(`${app.name} (${app.id}): ${registered.map((c) => `/${c.name}`).join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	main().catch((error) => {
		console.error(error.message);
		process.exit(1);
	});

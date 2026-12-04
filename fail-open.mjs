#!/usr/bin/env node
// Sets the heartbeat route's request-limit failure mode to fail open, then reads it back.
//
// `wrangler deploy` deletes and recreates the route on every deploy, under a new ID and with
// request_limit_fail_open off, and wrangler.jsonc has no key for it. So `npm run deploy` runs
// this straight after. Fail open means that if the account's Worker request limit is ever
// reached, a heartbeat goes straight to the origin instead of erroring. The interactions route
// needs no such setting.
//
// Run as `node --env-file=.env fail-open.mjs`: the token comes from the environment and is never
// printed.
const ZONE = 'storyforce.fyi';
const PATTERN = 'api.storyforce.fyi/heartbeat';
const SCRIPT = 'storyforce-servertracker';
const API = 'https://api.cloudflare.com/client/v4';

const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) throw new Error('CLOUDFLARE_API_TOKEN is not set: run with --env-file=.env');

/**
 * @param {string} path
 * @param {RequestInit} [init]
 */
async function api(path, init = {}) {
	const res = await fetch(`${API}${path}`, {
		...init,
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
	});
	const body = await res.json();
	if (!body.success) throw new Error(`${path}: ${JSON.stringify(body.errors)}`);
	return body.result;
}

const [zone] = await api(`/zones?name=${ZONE}`);
if (!zone) throw new Error(`zone ${ZONE} not found`);
/** @type {{ id: string, pattern: string, script: string, request_limit_fail_open: boolean }[]} */
const routes = await api(`/zones/${zone.id}/workers/routes`);
const route = routes.find((r) => r.pattern === PATTERN && r.script === SCRIPT);
if (!route) throw new Error(`no route ${PATTERN} -> ${SCRIPT}`);
if (!route.request_limit_fail_open)
	await api(`/zones/${zone.id}/workers/routes/${route.id}`, {
		method: 'PUT',
		body: JSON.stringify({ pattern: PATTERN, script: SCRIPT, request_limit_fail_open: true }),
	});
const now = await api(`/zones/${zone.id}/workers/routes/${route.id}`);
if (!now.request_limit_fail_open) throw new Error(`${PATTERN} is still failing closed`);
console.log(`${PATTERN} -> ${SCRIPT}: fails open (route ${route.id})`);

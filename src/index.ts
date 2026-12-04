// storyforce-servertracker: live StoryForce server status cards in Discord channels.
//
// The Worker (src/worker.ts) sits on two paths of api.storyforce.fyi. The one Durable Object,
// Tracker, keeps the servers and cards and is the only thing that edits cards and renames
// channels; its logic is src/store.ts, written against a small storage interface so the tests
// can run it without the Workers runtime.
import { DurableObject } from 'cloudflare:workers';
import {
	TrackerCore,
	type BeatRecord,
	type CardCommit,
	type Sql,
	type TrackerApi,
} from './store.js';
import { handle, type Env } from './worker.js';

export class Tracker extends DurableObject<Env> implements TrackerApi {
	private readonly core: TrackerCore;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.core = new TrackerCore(
			{
				sql: ctx.storage.sql as unknown as Sql,
				getAlarm: () => ctx.storage.getAlarm(),
				setAlarm: (at) => ctx.storage.setAlarm(at),
			},
			() => env.DISCORD_BOT_TOKEN,
		);
	}

	recordBeat(r: BeatRecord) {
		return this.core.recordBeat(r);
	}

	lookup(q: Parameters<TrackerApi['lookup']>[0]) {
		return this.core.lookup(q);
	}

	room(guildId: string, channelId: string, serverKey: string) {
		return this.core.room(guildId, channelId, serverKey);
	}

	confirm(limit: { serverKey: string } | { guildId: string }, channelId: string) {
		return this.core.confirm(limit, channelId);
	}

	commitCard(c: CardCommit) {
		return this.core.commitCard(c);
	}

	alarm() {
		return this.core.alarm();
	}
}

export default { fetch: handle } satisfies ExportedHandler<Env>;

'use strict';

/**
 * The detached digest worker. One per checkout. Each tick it writes a heartbeat and, for
 * every armed session whose digest is due, drains the queue and posts the digest.
 * It exits when no session is armed, or after `idleExitTicks` due ticks in a row found
 * every queue empty.
 */

const state = require('./state');
const { flushSession } = require('./dispatch');
const { parseStrictDuration } = require('./validate');

/**
 * Next digest time for a period.
 * @param {{ every?: string, cron?: string }} period
 * @param {Date} from
 * @param {{ info: (m: string) => void }} log
 * @param {(name: string) => any} [load]
 * @returns {Date}
 */
function nextDigestAt(period, from, log, load = require) {
	if (period && period.cron) {
		try {
			const { CronTime } = load('cron');
			const next = new CronTime(period.cron).sendAt();
			return typeof next.toJSDate === 'function' ? next.toJSDate() : new Date(next);
		} catch (e) {
			log.info(`cron unavailable (${e.message}); falling back to 15m`);
			return new Date(from.getTime() + 15 * 6e4);
		}
	}
	const ms = parseStrictDuration(period && period.every) || 15 * 6e4;
	return new Date(from.getTime() + ms);
}

/**
 * Effective digest period for an arming record.
 * @param {object} config
 * @param {object|null} arming
 * @returns {{ every?: string, cron?: string }}
 */
function periodFor(config, arming) {
	const o = (arming && arming.overrides) || {};
	if (o.period) return o.period;
	const d = config.digest || {};
	return d.cron ? { cron: d.cron } : { every: d.every || '15m' };
}

/**
 * One worker tick.
 * @param {object} ctx
 * @param {{ emptyDueTicks: number }} counters
 * @returns {Promise<'continue'|'exit'>}
 */
async function tick(ctx, counters) {
	const now = ctx.now ? ctx.now() : new Date();
	state.writeWorker(ctx.stateDir, { pid: process.pid, startedAt: ctx.startedAt, heartbeat: now.toISOString() });
	let armedCount = 0;
	let dueCount = 0;
	let sentEvents = 0;
	for (const sid of state.listSessions(ctx.stateDir)) {
		const arming = state.activeArming(ctx.stateDir, sid === state.CHECKOUT_SID ? null : sid, now);
		const own = arming && arming.sid === sid;
		if (!own) {
			// Disarmed or expired with events still queued: send them once, then stop tracking.
			if (state.queueSize(ctx.stateDir, sid) > 0) {
				const r = await flushSession(ctx, sid);
				sentEvents += r.count;
			}
			continue;
		}
		armedCount += 1;
		const ds = state.readDigestState(ctx.stateDir, sid);
		const period = periodFor(ctx.config, arming);
		if (!ds.nextAt) {
			state.writeDigestState(ctx.stateDir, sid, { nextAt: nextDigestAt(period, now, ctx.log).toISOString() });
			continue;
		}
		if (Date.parse(ds.nextAt) > now.getTime()) continue;
		dueCount += 1;
		const r = await flushSession(ctx, sid);
		sentEvents += r.count;
		state.writeDigestState(ctx.stateDir, sid, { lastAt: now.toISOString(), nextAt: nextDigestAt(period, now, ctx.log).toISOString() });
	}
	if (!armedCount) return 'exit';
	if (dueCount) counters.emptyDueTicks = sentEvents ? 0 : counters.emptyDueTicks + 1;
	if (counters.emptyDueTicks >= ((ctx.config.digest || {}).idleExitTicks || 3)) return 'exit';
	return 'continue';
}

/**
 * Run until an exit condition is met.
 * @param {object} ctx
 * @returns {Promise<void>}
 */
async function runWorker(ctx) {
	const tickMs = ctx.tickMs || 30000;
	ctx.startedAt = new Date().toISOString();
	const staleMs = Math.max(120000, tickMs * 4);
	const other = state.workerStatus(ctx.stateDir, staleMs);
	if (other.alive && other.record.pid !== process.pid) {
		ctx.log.info(`worker ${other.record.pid} already running; exiting`);
		return;
	}
	ctx.log.info(`digest worker started (tick ${tickMs} ms)`);
	const counters = { emptyDueTicks: 0 };
	try {
		for (;;) {
			let outcome = 'continue';
			try {
				outcome = await tick(ctx, counters);
			} catch (e) {
				ctx.log.error(`worker tick failed: ${e.message}`);
			}
			if (outcome === 'exit') break;
			await new Promise((r) => setTimeout(r, tickMs));
		}
	} finally {
		state.clearWorker(ctx.stateDir, process.pid);
		ctx.log.info('digest worker stopped');
	}
}

module.exports = { runWorker, tick, nextDigestAt, periodFor };

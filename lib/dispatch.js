'use strict';

/**
 * Routing and delivery: which kinds are on, now vs digest, which webhooks, which shape,
 * then render, redact and send (or print, in dry-run).
 */

const path = require('node:path');
const { spawn } = require('node:child_process');
const { pickTemplate } = require('./catalog');
const { buildMessage, renderPayloads } = require('./render');
const { redactDeep, redactText, maskUrl } = require('./redact');
const { sendPayloads, webhookUrl } = require('./transport');
const { oneLine, GROUP_LABELS, AUTOMATIC_KINDS } = require('./kinds');
const { formatTimestamp } = require('./util');
const state = require('./state');

/**
 * Effective per-call settings: CLI flags over session overrides.
 * @param {object|null} arming
 * @param {object} [flags]
 * @returns {{ on: string[]|null, detail?: string, shape?: string, webhook?: string, period?: object }}
 */
function effectiveOverrides(arming, flags = {}) {
	const o = (arming && arming.overrides) || {};
	return { on: flags.on || o.on || null, detail: flags.detail || o.detail, shape: flags.shape || o.shape, webhook: flags.webhook || o.webhook, period: flags.period || o.period };
}

/**
 * Whether a kind is enabled by the session's `--on` list. Tests and digests always pass.
 * @param {string} kind
 * @param {string[]|null} on
 * @returns {boolean}
 */
function kindEnabled(kind, on) {
	if (kind === 'test' || kind === 'digest') return true;
	return !on || on.includes(kind);
}

/**
 * Delivery for an event: now, digest or off.
 * @param {object} ev
 * @param {object} config
 * @param {'now'|'digest'|undefined} forced
 * @returns {'now'|'digest'|'off'}
 */
function deliveryFor(ev, config, forced) {
	if (forced) return forced;
	const route = (config.routes || {})[ev.kind] || {};
	let delivery = route.delivery || 'now';
	if (ev.kind === 'agent-complete' && delivery === 'now' && ev.agent) {
		const ac = config.agentComplete || {};
		const type = ev.data.agentType;
		const immediate = route.immediateTypes || ac.immediateTypes || [];
		const digestTypes = ac.digestTypes || [];
		if (ev.agent.typeKnown === false || !type || type === 'agent') delivery = ac.unknownTypeDelivery || 'now';
		else if (immediate.includes(type)) delivery = 'now';
		else if (digestTypes.includes(type)) delivery = 'digest';
		else delivery = 'digest';
	}
	return delivery;
}

/**
 * Webhook names an event goes to.
 * @param {string} kind
 * @param {object} config
 * @param {{ webhook?: string }} eff
 * @returns {string[]}
 */
function webhooksFor(kind, config, eff) {
	if (eff.webhook) return [eff.webhook];
	const route = (config.routes || {})[kind] || {};
	if (route.webhook) return Array.isArray(route.webhook) ? route.webhook : [route.webhook];
	return config.defaultWebhook ? [config.defaultWebhook] : [];
}

/**
 * Shape and detail for one webhook.
 * @param {string} kind
 * @param {object} webhook
 * @param {object} config
 * @param {object} eff
 * @returns {{ shape: string, detail: string }}
 */
function shapeFor(kind, webhook, config, eff) {
	const route = (config.routes || {})[kind] || {};
	let shape = eff.shape || route.shape || webhook.shape || webhook.style || 'markdown';
	if ((webhook.provider || 'discord') === 'slack' && shape !== 'slack' && !String(shape).startsWith('custom:')) shape = 'slack';
	const detail = eff.detail || route.detail || webhook.detail || 'summary';
	return { shape, detail };
}

/**
 * Render and send one message to every target webhook.
 * @param {{ kind: string, data: object, webhookNames: string[], eff: object }} msg
 * @param {object} ctx
 * @returns {Promise<Array<{ webhook: string, ok: boolean, statuses: number[], problems: string[], dryRun?: object[] }>>}
 */
async function deliver({ kind, data, webhookNames, eff }, ctx) {
	const { config, catalog, shapes, log } = ctx;
	const results = [];
	for (const name of webhookNames) {
		const webhook = config.webhooks[name];
		if (!webhook) {
			results.push({ webhook: name, ok: false, statuses: [], problems: [`webhook "${name}" is not defined or is invalid`] });
			continue;
		}
		const route = (config.routes || {})[kind] || {};
		const template = pickTemplate(catalog, kind, route.template);
		if (!template) {
			results.push({ webhook: name, ok: false, statuses: [], problems: [`no valid template for kind ${kind}`] });
			continue;
		}
		const { shape, detail } = shapeFor(kind, webhook, config, eff);
		const customShape = shape.startsWith('custom:') ? shapes.byName.get(shape.slice(7)) : undefined;
		if (shape.startsWith('custom:') && !customShape) {
			results.push({ webhook: name, ok: false, statuses: [], problems: [`shape ${shape} is not loaded`] });
			continue;
		}
		// First redaction pass on the raw data, before summarising or truncating can cut a secret
		// in half; the model is sanitised again in renderPayloads and the payloads afterwards.
		const cleanData = redactDeep(data, ctx.literals || [], ctx.redactPatterns || []);
		const { message, problems: buildProblems } = buildMessage({ kind, data: cleanData, template, ctx: { ...ctx.meta, timezone: config.timezone, now: ctx.now ? ctx.now() : new Date() }, detail, render: config.render });
		const attention = (config.attentionKinds || []).includes(kind);
		const rendered = renderPayloads(message, { shape, provider: webhook.provider || 'discord', customShape, webhook, attention, chunk: config.render?.markdownChunk, literals: ctx.literals || [], patterns: ctx.redactPatterns || [] });
		const problems = [...buildProblems, ...rendered.problems];
		const payloads = redactDeep(rendered.payloads, ctx.literals || [], ctx.redactPatterns || []);
		if (rendered.fixes.length) log.info(`fitted ${kind} for ${name}: ${[...new Set(rendered.fixes)].join(', ')}`);
		if (problems.length && rendered.problems.length) {
			results.push({ webhook: name, ok: false, statuses: [], problems });
			continue;
		}
		if (ctx.dryRun) {
			results.push({ webhook: name, ok: true, statuses: [], problems, dryRun: { url: maskUrl(webhookUrl(webhook, rendered.endpoint)), shape, detail, template: template.name, payloads } });
			continue;
		}
		const sent = await sendPayloads(webhook, payloads, rendered.endpoint, { fetchImpl: ctx.fetchImpl, gapMs: config.render?.interChunkMs, retries: config.render?.retries, sleepImpl: ctx.sleepImpl });
		const ok = sent.length === payloads.length && sent.every((r) => r.ok);
		const errors = sent.filter((r) => !r.ok).map((r) => `HTTP ${r.status}${r.error ? `: ${r.error}` : ''}`);
		if (ok) log.info(`sent ${kind} to ${name} (${payloads.length} message(s), ${shape})`);
		else log.error(`failed ${kind} to ${name}: ${errors.join('; ')}`);
		results.push({ webhook: name, ok, statuses: sent.map((r) => r.status), problems: problems.concat(errors) });
	}
	return results;
}

/**
 * Start the detached digest worker unless one is alive.
 * @param {object} ctx
 */
function ensureWorker(ctx) {
	if (ctx.noSpawn || ctx.dryRun) return;
	const staleMs = Math.max(120000, (ctx.tickMs || 30000) * 4);
	if (state.workerStatus(ctx.stateDir, staleMs).alive) return;
	try {
		const bin = path.join(__dirname, '..', 'bin', 'progress-notifier.js');
		const child = spawn(process.execPath, [bin, 'worker'], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, PROGRESS_NOTIFIER_STATE_DIR: ctx.stateDir, PROGRESS_NOTIFIER_PROJECT_DIR: ctx.paths.project } });
		child.unref();
		ctx.log.info(`started digest worker pid ${child.pid}`);
	} catch (e) {
		ctx.log.error(`could not start digest worker: ${e.message}`);
	}
}

/**
 * Handle one event: hook-raised or explicit.
 * @param {{ kind: string, data: object, sessionId?: string|null, agent?: object }} ev
 * @param {object} ctx
 * @param {{ forced?: 'now'|'digest', flags?: object, requireArmed?: boolean }} [opts]
 * @returns {Promise<{ action: string, results?: object[], reason?: string }>}
 */
async function handleEvent(ev, ctx, opts = {}) {
	const now = ctx.now ? ctx.now() : new Date();
	const arming = state.activeArming(ctx.stateDir, ev.sessionId, now);
	if (opts.requireArmed && !arming) return { action: 'skip', reason: 'session not armed' };
	const eff = effectiveOverrides(arming, opts.flags);
	if (!kindEnabled(ev.kind, eff.on)) return { action: 'skip', reason: `${ev.kind} is not in --on` };
	const delivery = deliveryFor(ev, ctx.config, opts.forced);
	if (delivery === 'off') return { action: 'skip', reason: `${ev.kind} delivery is off` };
	const sid = arming ? arming.sid : ev.sessionId || state.CHECKOUT_SID;
	if (ev.kind === 'agent-complete' && ev.agent && !ctx.dryRun) {
		const windowMs = ((ctx.config.agentComplete || {}).dedupeWindowSeconds || 30) * 1000;
		if (state.isDuplicateAgent(ctx.stateDir, sid, ev.agent, windowMs, now)) return { action: 'skip', reason: 'duplicate agent completion' };
	}
	const webhookNames = webhooksFor(ev.kind, ctx.config, eff);
	if (!webhookNames.length) return { action: 'skip', reason: 'no webhook configured' };
	// Redact before the one-line summary truncates anything: truncating first could cut a
	// secret so its pattern no longer matches, and the line is stored and later posted.
	const safeData = redactDeep(ev.data, ctx.literals || [], ctx.redactPatterns || []);
	const line = redactText(oneLine(ev.kind, safeData), ctx.literals || [], ctx.redactPatterns || []);
	const entry = { kind: ev.kind, at: now.toISOString(), line, webhooks: webhookNames, sentNow: delivery === 'now' };
	if (delivery === 'digest') {
		if (ctx.dryRun) return { action: 'digest', results: [], reason: 'would queue for the digest' };
		state.enqueue(ctx.stateDir, sid, entry);
		ensureWorker(ctx);
		return { action: 'digest' };
	}
	const results = await deliver({ kind: ev.kind, data: ev.data, webhookNames, eff }, ctx);
	if (arming && !ctx.dryRun && ev.kind !== 'test') state.enqueue(ctx.stateDir, sid, entry);
	return { action: 'now', results };
}

/**
 * Build digest data for one webhook from queued entries.
 * @param {object[]} entries
 * @param {string} webhook
 * @param {string} timezone
 * @returns {object|null} digest data, or null when nothing went to this webhook
 */
function digestData(entries, webhook, timezone) {
	const mine = entries.filter((e) => (e.webhooks || []).includes(webhook));
	if (!mine.length) return null;
	const hhmm = (iso) => formatTimestamp(new Date(iso), timezone).slice(11, 16);
	const held = new Map();
	for (const e of mine.filter((x) => !x.sentNow)) {
		if (!held.has(e.kind)) held.set(e.kind, []);
		held.get(e.kind).push(`${hhmm(e.at)} ${e.line}`);
	}
	const groups = [...held.entries()].map(([kind, items]) => ({ label: `${GROUP_LABELS[kind] || kind} (${items.length})`, items }));
	const sent = mine.filter((x) => x.sentNow).map((e) => `${hhmm(e.at)} ${e.line}`);
	if (sent.length) groups.push({ label: `Already sent (${sent.length})`, items: sent });
	const times = mine.map((e) => Date.parse(e.at)).sort((a, b) => a - b);
	return { since: formatTimestamp(new Date(times[0]), timezone), until: formatTimestamp(new Date(times[times.length - 1]), timezone), count: mine.length, groups, sent };
}

/**
 * Drain a session's queue and post one digest per webhook.
 * @param {object} ctx
 * @param {string} sid
 * @returns {Promise<{ count: number, results: object[] }>}
 */
async function flushSession(ctx, sid) {
	const entries = ctx.dryRun ? peekQueue(ctx, sid) : state.drain(ctx.stateDir, sid);
	if (!entries.length) return { count: 0, results: [] };
	const arming = state.activeArming(ctx.stateDir, sid);
	const eff = effectiveOverrides(arming);
	const names = [...new Set(entries.flatMap((e) => e.webhooks || []))];
	const results = [];
	for (const name of names) {
		const data = digestData(entries, name, ctx.config.timezone);
		if (!data) continue;
		results.push(...(await deliver({ kind: 'digest', data, webhookNames: [name], eff: { ...eff, webhook: undefined } }, ctx)));
	}
	return { count: entries.length, results };
}

/**
 * Read a queue without draining it (dry-run).
 * @param {object} ctx
 * @param {string} sid
 * @returns {object[]}
 */
function peekQueue(ctx, sid) {
	const fs = require('node:fs');
	try {
		return fs
			.readFileSync(path.join(state.sessionDir(ctx.stateDir, sid), 'queue.jsonl'), 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}

module.exports = { effectiveOverrides, kindEnabled, deliveryFor, webhooksFor, shapeFor, deliver, ensureWorker, handleEvent, digestData, flushSession, AUTOMATIC_KINDS };

'use strict';

/**
 * HTTP delivery with Discord rate-limit handling. The fetch implementation is injectable so
 * tests never touch the network.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Build the request URL for a webhook.
 * @param {object} webhook
 * @param {'json'|'slack'} endpoint
 * @returns {string}
 */
function webhookUrl(webhook, endpoint) {
	const provider = webhook.provider || 'discord';
	if (provider === 'slack') return webhook.url;
	const u = new URL(webhook.url.replace(/\/+$/, '') + (endpoint === 'slack' ? '/slack' : ''));
	if (endpoint !== 'slack') u.searchParams.set('wait', 'true');
	if (webhook.threadId) u.searchParams.set('thread_id', String(webhook.threadId));
	return u.toString();
}

/**
 * POST one JSON payload, retrying on 429 (honouring retry_after) and once on 5xx.
 * @param {string} url
 * @param {object} payload
 * @param {{ fetchImpl?: typeof fetch, retries?: number, sleepImpl?: (ms: number) => Promise<void> }} [opts]
 * @returns {Promise<{ ok: boolean, status: number, error?: string }>}
 */
async function postJson(url, payload, opts = {}) {
	const doFetch = opts.fetchImpl || globalThis.fetch;
	const wait = opts.sleepImpl || sleep;
	const retries = opts.retries ?? 2;
	let attempt = 0;
	let serverRetried = false;
	for (;;) {
		let res;
		try {
			res = await doFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
		} catch (e) {
			if (attempt < retries) {
				attempt += 1;
				await wait(1000 * attempt);
				continue;
			}
			return { ok: false, status: 0, error: `network error: ${e && e.message ? e.message : 'unknown'}` };
		}
		if (res.status === 429 && attempt < retries) {
			attempt += 1;
			let after = 1;
			try {
				const body = await res.json();
				after = Number(body.retry_after) || after;
			} catch {
				const h = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('retry-after')) : Number.NaN;
				if (Number.isFinite(h)) after = h;
			}
			await wait(Math.min(after, 30) * 1000 + 100);
			continue;
		}
		if (res.status >= 500 && !serverRetried) {
			serverRetried = true;
			await wait(1000);
			continue;
		}
		if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
		let text = '';
		try {
			text = await res.text();
		} catch {
			// ignore
		}
		return { ok: false, status: res.status, error: text.slice(0, 300) };
	}
}

/**
 * Send several payloads in order with a gap between them.
 * @param {object} webhook
 * @param {object[]} payloads
 * @param {'json'|'slack'} endpoint
 * @param {{ fetchImpl?: typeof fetch, gapMs?: number, retries?: number, sleepImpl?: (ms: number) => Promise<void> }} [opts]
 * @returns {Promise<Array<{ ok: boolean, status: number, error?: string }>>}
 */
async function sendPayloads(webhook, payloads, endpoint, opts = {}) {
	const url = webhookUrl(webhook, endpoint);
	const wait = opts.sleepImpl || sleep;
	const results = [];
	for (let i = 0; i < payloads.length; i += 1) {
		if (i > 0) await wait(opts.gapMs ?? 600);
		const r = await postJson(url, payloads[i], opts);
		results.push(r);
		if (!r.ok) break;
	}
	return results;
}

module.exports = { webhookUrl, postJson, sendPayloads };

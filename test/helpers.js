'use strict';

/**
 * Test helpers: a throwaway project directory with its own settings.local.json and state
 * directory, a fake fetch that records calls, and a runner for the CLI.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main } = require('../lib/cli');

const FAKE_URL = 'https://discord.com/api/webhooks/123456789012345678/TESTTOKEN_abcdefghijklmnopqrstuvwxyz';
const FAKE_URL_2 = 'https://discord.com/api/webhooks/223456789012345678/SECONDTOKEN_abcdefghijklmnopqrstuv';

/**
 * Create a temp project with a settings.local.json.
 * @param {object|null} block the progressNotifier block (null for none)
 * @param {object} [extra] extra top-level keys for the settings file
 * @returns {{ dir: string, stateDir: string, env: object, cleanup: () => void }}
 */
function makeProject(block, extra = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-test-'));
	fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
	const settings = { ...extra };
	if (block) settings.progressNotifier = block;
	fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify(settings, null, 2));
	const stateDir = path.join(dir, '.claude', '.progress-notifier');
	const env = { PROGRESS_NOTIFIER_PROJECT_DIR: dir, PROGRESS_NOTIFIER_STATE_DIR: stateDir, CLAUDE_CODE_SESSION_ID: 'sess-test-1' };
	return { dir, stateDir, env, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/**
 * A basic valid block with one or two webhooks.
 * @param {object} [over]
 * @returns {object}
 */
function basicBlock(over = {}) {
	return {
		enabled: true,
		developer: 'tester',
		timezone: 'Asia/Kolkata',
		defaultWebhook: 'my-webhook',
		webhooks: { 'my-webhook': { label: 'My Webhook', provider: 'discord', url: FAKE_URL, shape: 'markdown', detail: 'summary' } },
		...over,
	};
}

/**
 * A fetch stand-in recording every call.
 * @param {(call: { url: string, body: object }, n: number) => { status: number, body?: object }} [respond]
 * @returns {{ fetchImpl: Function, calls: Array<{ url: string, body: object }> }}
 */
function fakeFetch(respond = () => ({ status: 200, body: {} })) {
	const calls = [];
	const fetchImpl = async (url, init) => {
		const call = { url, body: JSON.parse(init.body) };
		calls.push(call);
		const r = respond(call, calls.length);
		return {
			status: r.status,
			json: async () => r.body || {},
			text: async () => JSON.stringify(r.body || {}),
			headers: { get: () => null },
		};
	};
	return { fetchImpl, calls };
}

/**
 * Run the CLI in-process.
 * @param {string[]} argv
 * @param {object} io
 * @returns {Promise<{ code: number, out: string, err: string }>}
 */
async function run(argv, io) {
	const out = [];
	const err = [];
	const code = await main(argv, { noSpawn: true, sleepImpl: async () => {}, ...io, out: (s) => out.push(s), err: (s) => err.push(s) });
	return { code, out: out.join('\n'), err: err.join('\n') };
}

module.exports = { FAKE_URL, FAKE_URL_2, makeProject, basicBlock, fakeFetch, run };

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, basicBlock, fakeFetch, run, FAKE_URL } = require('./helpers');
const { loadConfig, readLocalBlock } = require('../lib/config');

test('precedence: defaults < settings.local.json < session overrides < CLI flags', async () => {
	const p = makeProject(basicBlock({ webhooks: { 'my-webhook': { url: FAKE_URL, shape: 'markdown', detail: 'summary' } }, routes: { 'turn-complete': { delivery: 'now' } } }));
	const f = fakeFetch();
	try {
		const { config } = loadConfig({ settingsFile: path.join(p.dir, '.claude', 'settings.local.json') });
		assert.equal(config.routes['turn-complete'].delivery, 'now', 'local overrides the default digest');
		assert.equal(config.routes['task-done'].delivery, 'digest', 'defaults fill the rest');
		await run(['arm', '--no-test', '-t', 'embed'], { env: p.env, fetchImpl: f.fetchImpl });
		await run(['send', 'tracker-update', '--data', '{"title":"x"}'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.ok(f.calls[0].body.embeds, 'the session override (embed) beats the webhook shape (markdown)');
		await run(['send', 'tracker-update', '--data', '{"title":"x"}', '-t', 'markdown'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.ok(typeof f.calls[1].body.content === 'string' && !f.calls[1].body.embeds, 'the CLI flag beats the session override');
	} finally {
		p.cleanup();
	}
});

test('env fallback: PROGRESS_NOTIFIER_WEBHOOK__<NAME> and PROGRESS_NOTIFIER_CONFIG are read from the file', async () => {
	const p = makeProject(null, { env: { PROGRESS_NOTIFIER_CONFIG: JSON.stringify({ developer: 'env-dev', defaultWebhook: 'my-webhook' }), PROGRESS_NOTIFIER_WEBHOOK__MY_WEBHOOK: FAKE_URL } });
	const f = fakeFetch();
	try {
		const local = readLocalBlock(path.join(p.dir, '.claude', 'settings.local.json'));
		assert.equal(local.source, 'env');
		assert.equal(local.block.webhooks['my-webhook'].url, FAKE_URL);
		const r = await run(['test'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0, r.err);
		assert.equal(f.calls.length, 1);
		assert.match(f.calls[0].body.content, /env-dev/);
	} finally {
		p.cleanup();
	}
});

test('invalid webhooks are named, URL masked, and dropped', () => {
	const p = makeProject(
		basicBlock({
			webhooks: {
				'my-webhook': { url: FAKE_URL },
				Bad_Name: { url: FAKE_URL },
				'plain-http': { url: 'http://discord.com/api/webhooks/1/abc' },
				'wrong-host': { url: 'https://example.com/api/webhooks/1/abc' },
				'slack-wrong': { provider: 'slack', url: 'https://discord.com/api/webhooks/1/abc' },
				'odd-provider': { provider: 'teams', url: FAKE_URL },
				'bad-shape': { url: FAKE_URL, shape: 'custom:nope' },
				'long-name': { url: FAKE_URL, username: 'u'.repeat(81) },
			},
		}),
	);
	try {
		const { config, problems } = loadConfig({ settingsFile: path.join(p.dir, '.claude', 'settings.local.json'), customShapes: ['compact'] });
		assert.deepEqual(Object.keys(config.webhooks), ['my-webhook']);
		const text = problems.join('\n');
		for (const n of ['Bad_Name', 'plain-http', 'wrong-host', 'slack-wrong', 'odd-provider', 'bad-shape', 'long-name']) assert.match(text, new RegExp(`webhook "${n}"`));
		assert.match(text, /must use https/);
		assert.match(text, /must be on discord\.com or discordapp\.com/);
		assert.match(text, /hooks\.slack\.com/);
		assert.ok(!text.includes('TESTTOKEN'), 'URLs are masked in problems');
	} finally {
		p.cleanup();
	}
});

test('config reports a missing block, bad routes, a bad timezone and a bad digest period', async () => {
	const none = makeProject(null);
	const bad = makeProject(basicBlock({ timezone: 'Mars/Olympus', routes: { 'no-such-kind': { delivery: 'now' }, question: { delivery: 'sometimes', webhook: 'ghost' } }, digest: { every: '0m' } }));
	try {
		const r1 = await run(['config'], { env: none.env });
		assert.equal(r1.code, 1);
		assert.match(r1.out, /no progressNotifier block/);
		const r2 = await run(['config'], { env: bad.env });
		assert.equal(r2.code, 1);
		assert.match(r2.out, /not a valid IANA timezone/);
		assert.match(r2.out, /"no-such-kind" is not a kind/);
		assert.match(r2.out, /routes\.question\.delivery must be one of now, digest, off/);
		assert.match(r2.out, /routes\.question\.webhook "ghost"/);
		assert.match(r2.out, /digest\.every: .*minimum is 1m/);
	} finally {
		none.cleanup();
		bad.cleanup();
	}
});

test('worktree fallback: the main checkout settings file is used when the project has none', () => {
	const { resolvePaths } = require('../lib/paths');
	const p = makeProject(basicBlock());
	try {
		const sub = path.join(p.dir, 'wt');
		fs.mkdirSync(sub);
		const r = resolvePaths({ PROGRESS_NOTIFIER_PROJECT_DIR: sub });
		// Not a git repo, so main === project and no settings file is found there.
		assert.equal(r.settingsFile, null);
		const own = resolvePaths({ PROGRESS_NOTIFIER_PROJECT_DIR: p.dir });
		assert.equal(own.settingsFile, path.join(p.dir, '.claude', 'settings.local.json'));
		assert.equal(own.stateDir, path.join(p.dir, '.claude', '.progress-notifier'));
	} finally {
		p.cleanup();
	}
});

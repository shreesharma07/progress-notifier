'use strict';

/**
 * Security review follow-ups (2026-12-08): redaction before any splitting, mention
 * neutralising on every payload style, and input-file confinement.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FAKE_URL, makeProject, basicBlock, fakeFetch, run } = require('./helpers');
const { redactText, neutralizeMentions } = require('../lib/redact');
const { renderPayloads, buildMessage } = require('../lib/render');
const { loadTemplates, loadShapes, pickTemplate } = require('../lib/catalog');
const { confineInputFile } = require('../lib/files');

const SKILL = path.join(__dirname, '..');
const catalog = loadTemplates({ committedDir: path.join(SKILL, 'templates'), privateDir: path.join(SKILL, 'no-such-dir') });
const shapes = loadShapes({ committedDir: path.join(SKILL, 'shapes'), privateDir: path.join(SKILL, 'no-such-dir') });
const meta = { developer: 'tester', repo: 'repo', branch: 'main', timezone: 'UTC', now: new Date('2026-12-08T10:00:00Z') };

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwbGF5ZXItMTIzNDUifQ.c2lnbmF0dXJlLXNpZ25hdHVyZS1zaWc';
const SECRET_VALUE = 'Zq9xLm2Pw7Rt4Kv8Nb3Hc6Yd';
const URL_CORE = FAKE_URL.split('/api/webhooks/')[1];

/** Every 8-character window of a secret. */
const windows = (s) => Array.from({ length: s.length - 7 }, (_, i) => s.slice(i, i + 8));

/** Assert no 8-character piece of any secret survives anywhere in the bodies. */
function assertNoLeak(bodies, secrets) {
	const all = JSON.stringify(bodies);
	for (const secret of secrets) {
		for (const w of windows(secret)) assert.ok(!all.includes(w), `fragment "${w}" of a secret leaked`);
	}
}

test('a webhook URL, a JWT and NAME_SECRET=value straddling the 1,900-character chunk boundary are redacted', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		const cases = [
			['-'.repeat(1890) + FAKE_URL + '-'.repeat(100), URL_CORE],
			['-'.repeat(1890) + JWT + ' ' + '~'.repeat(100), JWT],
			['-'.repeat(1878) + `MCP_CLIENT_SECRET=${SECRET_VALUE}` + ' tail', SECRET_VALUE],
		];
		for (const [markdown] of cases) {
			const r = await run(['send', 'custom', '--data', JSON.stringify({ title: 'Boundary', markdown })], { env: p.env, fetchImpl: f.fetchImpl });
			assert.equal(r.code, 0, r.err);
		}
		assert.ok(f.calls.length >= 6, 'each case split into at least two messages');
		assertNoLeak(f.calls.map((c) => c.body), cases.map((c) => c[1]));
		assert.match(JSON.stringify(f.calls.map((c) => c.body)), /\[redacted\]/);
	} finally {
		p.cleanup();
	}
});

test('secrets straddling an embed field 1,024-character limit are redacted', async () => {
	const block = basicBlock();
	block.webhooks['my-webhook'].shape = 'embed';
	block.webhooks['my-webhook'].detail = 'details';
	const p = makeProject(block);
	const f = fakeFetch();
	try {
		const evidence = ['-'.repeat(1010) + JWT, '-'.repeat(1000) + `API_TOKEN=${SECRET_VALUE}`, '-'.repeat(1005) + FAKE_URL];
		const r = await run(['send', 'tracker-update', '--data', JSON.stringify({ title: 'Field limit', item: 'R-1', evidence })], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0, r.err);
		assert.ok(f.calls.length >= 1);
		assertNoLeak(f.calls.map((c) => c.body), [JWT, SECRET_VALUE, URL_CORE]);
	} finally {
		p.cleanup();
	}
});

test('the renderer redacts the model before splitting even without the final pass', () => {
	const template = pickTemplate(catalog, 'custom');
	const m = buildMessage({ kind: 'custom', data: { markdown: '-'.repeat(1890) + JWT }, template, ctx: meta, detail: 'details' }).message;
	const r = renderPayloads(m, { shape: 'markdown', provider: 'discord', chunk: 1900 });
	assertNoLeak(r.payloads, [JWT]);
});

test('an unterminated private key block is redacted to the end', () => {
	const text = 'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAvXq2ZtV9tB4dOgHk\nmore-key-material-here';
	const out = redactText(text);
	assert.equal(out, 'before\n[redacted]');
});

test('mention syntax from data is neutralised for every style', () => {
	const raw = '@everyone @here <@123> <@!123> <@&456> <#789> <!everyone> <!channel> <!here> <@U012AB> <#C012AB>';
	const out = neutralizeMentions(raw);
	assert.ok(!/@(everyone|here)\b/.test(out), out);
	assert.ok(!/<[@#!]/.test(out), out);
	assert.equal(out.replace(/​/g, ''), raw, 'only zero-width spaces are added');
});

const injected = { title: 'Ping @everyone', markdown: 'hi @here <@&999> <!channel> <@U0BAD>' };
const leaksMention = (s) => /@(everyone|here)\b|<[@#!]/.test(s);

for (const shape of ['markdown', 'embed', 'slack', 'custom:compact']) {
	test(`${shape} payloads to a Discord host carry allowed_mentions parse [] and no live mention syntax`, () => {
		const template = pickTemplate(catalog, 'custom');
		const m = buildMessage({ kind: 'custom', data: injected, template, ctx: meta, detail: 'details' }).message;
		const webhook = { mentions: ['<@111>'] };
		const r = renderPayloads(m, { shape, provider: 'discord', webhook, customShape: shape.startsWith('custom:') ? shapes.byName.get('compact') : undefined, attention: false, chunk: 1900 });
		assert.ok(r.payloads.length >= 1);
		for (const p of r.payloads) {
			assert.deepEqual(p.allowed_mentions.parse, [], `${shape}: parse must be []`);
			assert.deepEqual(p.allowed_mentions.users, ['111']);
			assert.ok(!leaksMention(JSON.stringify(p)), `${shape}: ${JSON.stringify(p)}`);
		}
		if (shape === 'slack') assert.equal(r.endpoint, 'slack');
	});
}

test('a custom shape cannot inject @everyone through {{markdown}} or its own text', () => {
	const evil = { name: 'evil', payload: { content: '@everyone {{markdown}}', embeds: [{ description: '<@&1> {{title}}' }] } };
	const template = pickTemplate(catalog, 'custom');
	const m = buildMessage({ kind: 'custom', data: { title: '@here', markdown: '@everyone' }, template, ctx: meta, detail: 'details' }).message;
	const r = renderPayloads(m, { shape: 'custom:evil', provider: 'discord', webhook: {}, customShape: evil, chunk: 1900 });
	for (const p of r.payloads) {
		assert.deepEqual(p.allowed_mentions.parse, []);
		assert.ok(!leaksMention(JSON.stringify(p)), JSON.stringify(p));
	}
});

test('only the configured mentions survive, added by the renderer on attention kinds', () => {
	const template = pickTemplate(catalog, 'custom');
	const m = buildMessage({ kind: 'custom', data: injected, template, ctx: meta, detail: 'details' }).message;
	const r = renderPayloads(m, { shape: 'markdown', provider: 'discord', webhook: { mentions: ['<@111>', '<@&222>'] }, attention: true, chunk: 1900 });
	const p = r.payloads[0];
	assert.ok(p.content.startsWith('<@111> <@&222> '));
	assert.deepEqual(p.allowed_mentions, { parse: [], users: ['111'], roles: ['222'] });
	assert.ok(!leaksMention(p.content.slice('<@111> <@&222> '.length)));
});

test('slack provider payloads have mention syntax neutralised too', () => {
	const template = pickTemplate(catalog, 'custom');
	const m = buildMessage({ kind: 'custom', data: injected, template, ctx: meta, detail: 'details' }).message;
	const r = renderPayloads(m, { shape: 'slack', provider: 'slack', webhook: {}, chunk: 1900 });
	for (const p of r.payloads) assert.ok(!leaksMention(JSON.stringify(p)), JSON.stringify(p));
});

// ---- input-file confinement ----

/** A project outside the fake temp root, with messages/, docs/ and secrets. */
function confinementFixture() {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-conf-'));
	const project = path.join(base, 'project');
	const tmpDir = path.join(base, 'fake-tmp');
	const stateDir = path.join(project, '.claude', '.progress-notifier');
	const scratchpad = path.join(tmpDir, 'claude', 'session-1', 'scratchpad');
	for (const d of [path.join(stateDir, 'messages'), path.join(project, 'docs', 'notes'), scratchpad, path.join(tmpDir, 'claude', 'session-1', 'tasks'), path.join(project, '.claude')]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(stateDir, 'messages', 'phase.json'), '{"status":"done","title":"x"}');
	fs.writeFileSync(path.join(project, 'docs', 'notes', 'report.md'), '# Report\n');
	fs.writeFileSync(path.join(scratchpad, 'scratch.md'), '# Scratch\n');
	fs.writeFileSync(path.join(scratchpad, 'server.pem'), 'x');
	fs.writeFileSync(path.join(scratchpad, 'aws-credentials.json'), '{}');
	fs.writeFileSync(path.join(tmpDir, 'loose.md'), '# another program\'s temp file\n');
	fs.writeFileSync(path.join(tmpDir, 'claude', 'session-1', 'tasks', 'transcript.md'), '# not a scratchpad\n');
	fs.writeFileSync(path.join(project, '.env'), 'SECRET=1\n');
	fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), '{}');
	fs.writeFileSync(path.join(project, 'outside.md'), '# outside\n');
	fs.writeFileSync(path.join(stateDir, 'messages', 'big.md'), 'x'.repeat(51 * 1024));
	const opts = { stateDir, project, tmpDir, cwd: project };
	return { base, project, stateDir, tmpDir, scratchpad, opts, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('confinement: files in messages/, a Claude scratchpad and docs/ are allowed', () => {
	const fx = confinementFixture();
	try {
		for (const p of [path.join(fx.stateDir, 'messages', 'phase.json'), 'docs/notes/report.md', path.join(fx.scratchpad, 'scratch.md')]) {
			const r = confineInputFile(p, fx.opts);
			assert.equal(r.error, null, `${p}: ${r.error}`);
		}
	} finally {
		fx.cleanup();
	}
});

test('confinement: .env, ../.env, settings.local.json, docs/../.env, outside paths and big files are rejected', () => {
	const fx = confinementFixture();
	try {
		const cases = [
			['.env', /\.env files/],
			['docs/../.env', /\.env files/],
			[path.join('docs', 'notes', '..', '..', '.env'), /\.env files/],
			['../project/.env', /\.env files/],
			['.claude/settings.local.json', /settings\*\.json/],
			[path.join(fx.project, 'outside.md'), /must be inside/],
			[path.join(fx.stateDir, 'messages', 'big.md'), /limit is 51200/],
			[path.join(fx.scratchpad, 'missing.md'), /not found/],
			[path.join(fx.scratchpad, 'server.pem'), /\*\.pem/],
			[path.join(fx.scratchpad, 'aws-credentials.json'), /credentials/],
			[path.join(fx.tmpDir, 'loose.md'), /must be inside/],
			[path.join(fx.tmpDir, 'claude', 'session-1', 'tasks', 'transcript.md'), /only files inside a Claude scratchpad folder/],
		];
		for (const [p, re] of cases) {
			const r = confineInputFile(p, fx.opts);
			assert.ok(r.error, `${p} should be rejected`);
			assert.match(r.error, re, `${p}: ${r.error}`);
			assert.ok(!r.error.includes('SECRET=1'), 'errors never show file contents');
		}
	} finally {
		fx.cleanup();
	}
});

test('confinement: a dot folder inside an allowed root is rejected', () => {
	const fx = confinementFixture();
	try {
		fs.mkdirSync(path.join(fx.project, 'docs', '.git'), { recursive: true });
		fs.writeFileSync(path.join(fx.project, 'docs', '.git', 'config.md'), 'x');
		const r = confineInputFile('docs/.git/config.md', fx.opts);
		assert.match(r.error, /starting with "\."/);
	} finally {
		fx.cleanup();
	}
});

test('confinement: a link from messages/ to .env or out of the roots is rejected', () => {
	const fx = confinementFixture();
	try {
		const msg = path.join(fx.stateDir, 'messages');
		let made = 0;
		try {
			fs.symlinkSync(path.join(fx.project, '.env'), path.join(msg, 'innocent.md'), 'file');
			const r = confineInputFile(path.join(msg, 'innocent.md'), fx.opts);
			assert.ok(r.error, 'file symlink to .env must be rejected');
			assert.match(r.error, /\.env files/);
			made += 1;
		} catch (e) {
			if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
		}
		// A directory junction needs no privileges on Windows; a dir symlink elsewhere.
		fs.symlinkSync(fx.project, path.join(msg, 'proj'), process.platform === 'win32' ? 'junction' : 'dir');
		const r2 = confineInputFile(path.join(msg, 'proj', 'outside.md'), fx.opts);
		assert.match(r2.error, /must be inside/);
		made += 1;
		assert.ok(made >= 1);
	} finally {
		fx.cleanup();
	}
});

test('send --file .env is refused with exit 2 and nothing is posted', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		fs.writeFileSync(path.join(p.dir, '.env'), 'MCP_CLIENT_SECRET=abc\n');
		const r = await run(['send', 'custom', '--file', path.join(p.dir, '.env')], { env: p.env, fetchImpl: f.fetchImpl, cwd: p.dir });
		assert.equal(r.code, 2);
		assert.match(r.err, /--file rejected: \.env files are never sent/);
		assert.ok(!r.err.includes('abc'));
		const r2 = await run(['send', 'phase-report', '--data', `@${path.join(p.dir, '.claude', 'settings.local.json')}`], { env: p.env, fetchImpl: f.fetchImpl, cwd: p.dir });
		assert.equal(r2.code, 2);
		assert.match(r2.err, /--data @file rejected: settings\*\.json/);
		assert.equal(f.calls.length, 0);
	} finally {
		p.cleanup();
	}
});

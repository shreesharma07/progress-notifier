'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildMessage, toMarkdown, chunkMarkdown, renderPayloads, fitDiscordPayload, embedSize, LIMITS } = require('../lib/render');
const { loadTemplates, loadShapes, pickTemplate } = require('../lib/catalog');

const SKILL = path.join(__dirname, '..');
const catalog = loadTemplates({ committedDir: path.join(SKILL, 'templates'), privateDir: path.join(SKILL, 'no-such-dir') });
const shapes = loadShapes({ committedDir: path.join(SKILL, 'shapes'), privateDir: path.join(SKILL, 'no-such-dir') });
const ctx = { developer: 'dev', repo: 'my-app', branch: 'feature/login', timezone: 'Asia/Kolkata', now: new Date('2026-11-15T23:26:00Z') };

const build = (kind, data, detail = 'details') => buildMessage({ kind, data, template: pickTemplate(catalog, kind), ctx, detail }).message;

test('committed templates all load and validate', () => {
	assert.deepEqual(catalog.problems, []);
	assert.equal(catalog.byName.size, 13);
	assert.deepEqual(shapes.problems, []);
	assert.ok(shapes.byName.has('compact'));
});

test('run-summary renders the golden sample verbatim (markdown, headline bold only)', () => {
	const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'run-summary.data.json'), 'utf8'));
	const golden = fs.readFileSync(path.join(__dirname, 'fixtures', 'run-summary.golden.txt'), 'utf8').replace(/\r\n/g, '\n').trimEnd();
	const md = toMarkdown(build('run-summary', data));
	const lines = md.split('\n');
	assert.ok(lines[0].startsWith('**') && lines[0].endsWith('**'), 'headline is bold');
	assert.equal(md.match(/\*\*/g).length, 2, 'only the headline is bold');
	assert.equal(md.replace(/\*\*/g, ''), golden);
});

test('run-summary maps blocks to embed fields and slack attachment fields', () => {
	const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'run-summary.data.json'), 'utf8'));
	const m = build('run-summary', data);
	const embed = renderPayloads(m, { shape: 'embed', provider: 'discord' }).payloads[0].embeds[0];
	assert.ok(embed.fields.some((f) => f.name.startsWith('Committed and pushed')));
	const slack = renderPayloads(m, { shape: 'slack', provider: 'discord' });
	assert.equal(slack.endpoint, 'slack');
	assert.ok(slack.payloads[0].attachments[0].fields.length >= 1);
});

test('phase-report keeps the overnight markdown shape', () => {
	const md = toMarkdown(
		build('phase-report', {
			status: 'done',
			title: 'Phases R-1 and R-2 complete: domain alignment and schema sync',
			sections: [{ label: 'Domain repo (committed and pushed, as agreed)', bullets: ['`6a44677` NSFW normaliser', { text: '`8662044` Scrabble session schema, DC-1 to DC-10:', sub: ['10 lifecycle columns', '`GameStatus.EXPIRED`'] }] }],
			findings: ['no play-mode game charges gems automatically per use.'],
			open: ['the store-purchase event'],
			gates: ['7 new specs; all suites green'],
			filesChanged: { domain: 13, backend: '3 (uncommitted)' },
			next: ['SA-0, stop the bleeding'],
		}),
	);
	assert.match(md, /^## ✅ Phases R-1 and R-2 complete/);
	assert.match(md, /\n`2026-11-16 04:56 IST`\n/);
	assert.match(md, /\*\*Domain repo \(committed and pushed, as agreed\)\*\*\n• `6a44677` NSFW normaliser\n• `8662044` Scrabble session schema, DC-1 to DC-10:\n {2}◦ 10 lifecycle columns\n {2}◦ `GameStatus.EXPIRED`/);
	assert.match(md, /🔎 no play-mode game charges gems/);
	assert.match(md, /\*\*Open:\*\* the store-purchase event/);
	assert.match(md, /\*\*Gates:\*\* 7 new specs; all suites green/);
	assert.match(md, /\*\*Files changed:\*\* domain 13 · backend 3 \(uncommitted\)/);
	assert.match(md, /\*\*Next:\*\* SA-0, stop the bleeding/);
	assert.match(md, /-# dev · my-app · feature\/login$/);
});

test('status emoji map picks per status', () => {
	assert.match(toMarkdown(build('phase-report', { title: 'x', status: 'partial' })), /^## 🟡 x/);
	assert.match(toMarkdown(build('phase-report', { title: 'x', status: 'staged' })), /^## 🟢 x/);
	assert.match(toMarkdown(build('phase-report', { title: 'x' })), /^## 📣 x/);
});

test('question renders each question with its options', () => {
	const md = toMarkdown(build('question', { questions: [{ header: 'Docs branch', question: 'Commit on main?', options: [{ label: 'Yes', description: 'commit now' }, { label: 'No' }] }] }));
	assert.match(md, /\*\*Docs branch: Commit on main\?\*\*\n• \*\*Yes\*\*: commit now\n• \*\*No\*\*/);
});

test('summary detail caps long text and long bullet lists', () => {
	const long = `${'word '.repeat(400)}\n\nsecond paragraph`;
	const m = build('agent-complete', { agentType: 'fork', summary: long }, 'summary');
	assert.ok(m.blocks[0].items[0].length <= 605);
	const many = build('plan-action', { title: 't', steps: Array.from({ length: 20 }, (_, i) => `step ${i}`) }, 'summary');
	const steps = many.blocks.find((b) => b.label === 'Steps');
	assert.equal(steps.items.length, 9);
	assert.match(steps.items[8].text, /and 12 more/);
});

test('markdown chunking keeps every chunk under the limit and loses nothing', () => {
	const text = Array.from({ length: 80 }, (_, i) => `paragraph ${i} ${'x'.repeat(120)}`).join('\n\n') + `\n\n${'y'.repeat(5000)}`;
	const chunks = chunkMarkdown(text, 1900);
	assert.ok(chunks.length > 5);
	for (const c of chunks) assert.ok(c.length <= 1900);
	assert.equal(chunks.join('').replace(/\s/g, '').length, text.replace(/\s/g, '').length);
	const m = build('custom', { markdown: text });
	const r = renderPayloads(m, { shape: 'markdown', provider: 'discord' });
	for (const p of r.payloads) assert.ok(p.content.length <= LIMITS.content);
});

test('embed payloads respect field count, field value and total limits', () => {
	const sections = Array.from({ length: 40 }, (_, i) => ({ label: `S${i}`, bullets: ['z'.repeat(1500)] }));
	const m = build('phase-report', { title: 'big', sections });
	const r = renderPayloads(m, { shape: 'embed', provider: 'discord' });
	assert.ok(r.payloads.length > 1);
	for (const p of r.payloads) {
		const e = p.embeds[0];
		assert.ok(e.fields.length <= 25);
		for (const f of e.fields) assert.ok(f.value.length <= 1024);
		assert.ok(embedSize(e) <= 6000);
		assert.ok(e.title.length <= 256);
	}
});

test('fitDiscordPayload truncates instead of letting Discord reject', () => {
	const r = fitDiscordPayload({ content: 'a'.repeat(2500), username: 'u'.repeat(100), embeds: Array.from({ length: 12 }, () => ({ title: 't'.repeat(300), description: 'd'.repeat(5000), fields: Array.from({ length: 30 }, () => ({ name: 'n'.repeat(300), value: 'v'.repeat(2000) })) })) });
	const p = r.payload;
	assert.ok(p.content.length <= 2000 && p.content.endsWith('…'));
	assert.equal(p.username.length, 80);
	assert.equal(p.embeds.length, 10);
	for (const e of p.embeds) {
		assert.ok(e.title.length <= 256 && e.description.length <= 4096 && e.fields.length <= 25);
		assert.ok(embedSize(e) <= 6000);
	}
	assert.deepEqual(fitDiscordPayload({}).problems, ['payload has no content, embeds or attachments']);
});

test('custom shape fills placeholders, colour as int and fields as an array', () => {
	const m = build('tracker-update', { title: 'Lexicon build', item: 'R-3', from: 'OPEN', to: 'DONE', evidence: ['index READY'] });
	const r = renderPayloads(m, { shape: 'custom:compact', provider: 'discord', customShape: shapes.byName.get('compact'), webhook: { username: 'My Webhook', threadId: '42' } });
	const p = r.payloads[0];
	assert.equal(typeof p.embeds[0].color, 'number');
	assert.match(p.content, /📋 \*\*R-3 Lexicon build\*\*/);
	assert.match(p.embeds[0].description, /OPEN → DONE/);
	assert.equal(p.username, 'My Webhook');
	assert.deepEqual(p.allowed_mentions.parse, []);
});

test('mentions are only added for attention kinds and only those ids are allowed', () => {
	const m = build('question', { questions: [{ question: 'Go?', options: [{ label: 'Yes' }] }] });
	const r = renderPayloads(m, { shape: 'markdown', provider: 'discord', webhook: { mentions: ['<@123>'] }, attention: true });
	assert.match(r.payloads[0].content, /^<@123> /);
	assert.deepEqual(r.payloads[0].allowed_mentions, { parse: [], users: ['123'], roles: [] });
});

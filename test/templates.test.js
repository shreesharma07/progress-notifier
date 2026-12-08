'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, basicBlock, fakeFetch, run } = require('./helpers');
const { templateProblems } = require('../lib/validate');

test('template schema: every problem is reported', () => {
	const errs = templateProblems({ name: 'Bad Name', kind: 'nope', title: '', color: 'red', layout: 'grid', emoji: 5, sections: [{ field: 'a..b', as: 'table', required: 'yes' }, 'x'] }, 't.json');
	const text = errs.join('\n');
	for (const re of [/"name" must be kebab-case/, /"kind" must be one of agent-complete/, /"title" must be a non-empty string/, /"color" must be #RRGGBB/, /"layout" must be one of standard, headline/, /"emoji" must be a string or a map/, /sections\[0\]\.as must be one of text, paragraph, lines, bullets, code, kv, link/, /sections\[0\]\.field "a\.\.b" is not a valid path/, /sections\[0\]\.required must be true or false/, /sections\[1\] must be an object/]) assert.match(text, re);
	assert.deepEqual(templateProblems({ name: 'ok', kind: 'custom', title: 'T', sections: [{ field: 'questions[].options[].label', as: 'bullets' }] }, 'ok.json'), []);
});

test('private templates: override by name, extends a committed one, and invalid ones fall back', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		const priv = path.join(p.stateDir, 'templates');
		fs.mkdirSync(priv, { recursive: true });
		fs.writeFileSync(path.join(priv, 'tracker-update.json'), JSON.stringify({ name: 'tracker-update', kind: 'tracker-update', extends: 'tracker-update', title: 'MINE {{title}}' }));
		fs.writeFileSync(path.join(priv, 'question.json'), JSON.stringify({ name: 'question', kind: 'question', title: 'broken', sections: [{ field: 'x', as: 'table' }] }));
		fs.writeFileSync(path.join(priv, 'wrong-kind.json'), JSON.stringify({ name: 'wrong-kind', kind: 'question', extends: 'tracker-update' }));
		fs.writeFileSync(path.join(priv, 'not-json.json'), '{');
		const list = await run(['templates'], { env: p.env });
		assert.equal(list.code, 1);
		assert.match(list.out, /tracker-update\s+kind tracker-update\s+private/);
		assert.match(list.out, /question\s+kind question\s+committed/, 'the invalid private one falls back to committed');
		assert.match(list.out, /sections\[0\]\.as must be one of/);
		assert.match(list.out, /extends "tracker-update" of kind tracker-update, but declares kind question/);
		assert.match(list.out, /not-json\.json: invalid JSON/);
		await run(['send', 'tracker-update', '--data', '{"title":"Lexicon"}'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.match(f.calls[0].body.content, /## 📋 MINE Lexicon/, 'the override inherits emoji and sections');
	} finally {
		p.cleanup();
	}
});

test('a route can pick a custom template of the same kind', async () => {
	const p = makeProject(basicBlock({ routes: { 'phase-report': { delivery: 'now', template: 'short-phase' } } }));
	const f = fakeFetch();
	try {
		const priv = path.join(p.stateDir, 'templates');
		fs.mkdirSync(priv, { recursive: true });
		fs.writeFileSync(path.join(priv, 'short-phase.json'), JSON.stringify({ name: 'short-phase', kind: 'phase-report', title: 'Phase: {{title}}', emoji: '⚡', sections: [{ label: 'Next', field: 'next', as: 'lines' }] }));
		const r = await run(['send', 'phase-report', '--data', '{"title":"SA-5","next":["SA-6"]}'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0, r.err);
		assert.match(f.calls[0].body.content, /## ⚡ Phase: SA-5[\s\S]*\*\*Next:\*\* SA-6/);
	} finally {
		p.cleanup();
	}
});

test('custom shapes: private shape used by a webhook; unknown custom shape rejected', async () => {
	const p = makeProject(basicBlock({ webhooks: { 'my-webhook': { url: require('./helpers').FAKE_URL, shape: 'custom:mine' } } }));
	const f = fakeFetch();
	try {
		const dir = path.join(p.stateDir, 'shapes');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'mine.json'), JSON.stringify({ content: '[{{kind}}] {{title}} @ {{timestamp}}' }));
		const r = await run(['test'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0, r.err);
		assert.match(f.calls[0].body.content, /^\[test\] Test: progress-notifier is set up @ \d{4}-/);
		assert.match((await run(['test', '-t', 'custom:ghost'], { env: p.env, fetchImpl: f.fetchImpl })).err, /no shape named "ghost"/);
	} finally {
		p.cleanup();
	}
});

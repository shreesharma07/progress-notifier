'use strict';

/**
 * Regression tests for the second security review (0.1.1):
 * the temp-dir root narrowed to Claude scratchpads, bounded render settings, redaction of the
 * digest line before truncation, and git resolved to an absolute path from PATH only.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeProject, basicBlock, fakeFetch, run } = require('./helpers');
const { confineInputFile } = require('../lib/files');
const { chunkMarkdown } = require('../lib/render');
const { loadConfig } = require('../lib/config');
const { findGit } = require('../lib/paths');

const SECRET = 'MCP_CLIENT_SECRET=sk_live_0123456789abcdefABCDEF';

test('confinement: an explicit PROGRESS_NOTIFIER_SCRATCH_DIR replaces the temp root', () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-scr-'));
	try {
		const project = path.join(base, 'project');
		const stateDir = path.join(project, '.claude', '.progress-notifier');
		const scratchDir = path.join(base, 'my-scratch');
		const tmpDir = path.join(base, 'tmp');
		const otherPad = path.join(tmpDir, 'claude', 's', 'scratchpad');
		for (const d of [stateDir, scratchDir, otherPad]) fs.mkdirSync(d, { recursive: true });
		fs.writeFileSync(path.join(scratchDir, 'note.md'), '# note\n');
		fs.writeFileSync(path.join(otherPad, 'note.md'), '# note\n');
		const opts = { stateDir, project, tmpDir, scratchDir, cwd: project };
		assert.equal(confineInputFile(path.join(scratchDir, 'note.md'), opts).error, null);
		assert.match(confineInputFile(path.join(otherPad, 'note.md'), opts).error, /must be inside/);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test('chunkMarkdown terminates and keeps every character for a bad limit (0, negative, NaN, fraction)', () => {
	const text = `${'a'.repeat(5000)}\n\n${'b'.repeat(300)}`;
	for (const bad of [0, -5, Number.NaN, 0.5, undefined]) {
		const chunks = chunkMarkdown(text, bad);
		assert.ok(chunks.length >= 3 && chunks.length < 10, `limit ${bad}: ${chunks.length} chunks`);
		assert.equal(chunks.join('').replace(/\n/g, ''), text.replace(/\n/g, ''));
		for (const c of chunks) assert.ok(c.length <= 1900);
	}
});

test('config: render settings outside their bounds are reported and replaced by the defaults', () => {
	const p = makeProject(basicBlock({ render: { markdownChunk: 0, summaryChars: -1, retries: 99, interChunkMs: 'fast' } }));
	try {
		const settingsFile = path.join(p.dir, '.claude', 'settings.local.json');
		const { config, problems } = loadConfig({ settingsFile });
		assert.ok(problems.some((x) => /render\.markdownChunk must be an integer from 100 to 1900/.test(x)), problems.join('\n'));
		assert.ok(problems.some((x) => /render\.summaryChars/.test(x)));
		assert.ok(problems.some((x) => /render\.retries/.test(x)));
		assert.ok(problems.some((x) => /render\.interChunkMs/.test(x)));
		assert.equal(config.render.markdownChunk, 1900);
		assert.equal(config.render.retries, 2);
	} finally {
		p.cleanup();
	}
});

test('a send with markdownChunk 0 in config still finishes and posts', async () => {
	const p = makeProject(basicBlock({ render: { markdownChunk: 0 } }));
	const f = fakeFetch();
	try {
		const r = await run(['send', 'custom', '--data', JSON.stringify({ markdown: 'x'.repeat(4000) })], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0, r.err);
		assert.ok(f.calls.length >= 3);
		for (const c of f.calls) assert.ok(c.body.content.length <= 2000);
	} finally {
		p.cleanup();
	}
});

test('the digest line is redacted before truncation: a secret cut by the 140/160-character limit never reaches the queue', async () => {
	const p = makeProject(basicBlock({ routes: { 'task-done': { delivery: 'digest' }, 'turn-complete': { delivery: 'digest' } } }));
	const f = fakeFetch();
	try {
		await run(['arm', '--no-test'], { env: p.env, fetchImpl: f.fetchImpl });
		// Hook data is not pre-redacted the way `send --data` is, so this goes through a hook.
		// The secret starts just before the 160-character cut of the one-line summary.
		// Case 1: the whole secret inside the line. Case 2: no space late enough for the
		// word-boundary cut, so the 160-character cut lands inside the secret's value.
		const subjects = [`Deploy with ${SECRET} done`, `${'u'.repeat(50)} ${'v'.repeat(80)},${SECRET}`];
		for (const [i, subject] of subjects.entries()) {
			const r = await run(['hook'], { env: p.env, fetchImpl: f.fetchImpl, stdinText: JSON.stringify({ hook_event_name: 'TaskCompleted', session_id: 'sess-test-1', task_id: String(i), task_subject: subject }) });
			assert.equal(r.code, 0, r.err);
		}
		assert.equal(f.calls.length, 0, 'task-done went to the digest, not out at once');
		const queued = [];
		const walk = (d) => {
			for (const e of fs.readdirSync(d, { withFileTypes: true })) {
				const full = path.join(d, e.name);
				if (e.isDirectory()) walk(full);
				else if (e.name.endsWith('.jsonl')) queued.push(fs.readFileSync(full, 'utf8'));
			}
		};
		walk(p.stateDir);
		const all = queued.join('\n');
		assert.ok(all.length > 0, 'something was queued');
		assert.ok(!all.includes('sk_live_01'), all);
		assert.ok(!all.includes('0123456789abcdef'), all);
	} finally {
		p.cleanup();
	}
});

test('git is resolved to an absolute path from PATH only: a git planted in the cwd or a relative PATH entry is never used', () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-git-'));
	const cwd = process.cwd();
	try {
		const planted = path.join(base, 'repo');
		fs.mkdirSync(planted, { recursive: true });
		for (const name of ['git', 'git.exe', 'git.cmd', 'git.bat']) fs.writeFileSync(path.join(planted, name), 'planted');
		process.chdir(planted);
		const realGit = findGit(process.env, { noCache: true });
		const env = { ...process.env, PATH: ['.', 'repo', realGit ? path.dirname(realGit) : ''].filter(Boolean).join(path.delimiter) };
		delete env.Path;
		const found = findGit(env, { noCache: true });
		if (found) {
			assert.ok(path.isAbsolute(found), found);
			assert.ok(!found.startsWith(planted), `planted git used: ${found}`);
		}
		// With only relative entries nothing is found, rather than the planted binary.
		assert.equal(findGit({ PATH: ['.', 'repo'].join(path.delimiter), PATHEXT: '.EXE;.CMD' }, { noCache: true }), null);
		// An absolute override is honoured; a relative one is ignored.
		const fake = path.join(base, 'override-git');
		fs.writeFileSync(fake, 'x');
		assert.equal(findGit({ PROGRESS_NOTIFIER_GIT: fake, PATH: '' }, { noCache: true }), fake);
		assert.equal(findGit({ PROGRESS_NOTIFIER_GIT: 'repo/git', PATH: '' }, { noCache: true }), null);
	} finally {
		process.chdir(cwd);
		fs.rmSync(base, { recursive: true, force: true });
	}
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, basicBlock, fakeFetch, run } = require('./helpers');
const { parseArgs } = require('../lib/args');
const { validatePeriod, validateFor } = require('../lib/validate');

// Cron schedules need the optional `cron` package; without it the CLI must say so clearly.
const HAS_CRON = (() => {
	try {
		require.resolve('cron');
		return true;
	} catch {
		return false;
	}
})();
const NO_CRON = /the `cron` package is not installed/;

let p;
let f;
test.before(() => {
	p = makeProject(basicBlock());
	f = fakeFetch();
});
test.after(() => p.cleanup());
const cli = (argv) => run(argv, { env: p.env, fetchImpl: f.fetchImpl });

test('unknown command exits 2 with the usage', async () => {
	const r = await cli(['launch']);
	assert.equal(r.code, 2);
	assert.match(r.err, /unknown command "launch"/);
	assert.match(r.err, /Usage:/);
});

test('help and help <command>', async () => {
	assert.match((await cli(['help'])).out, /progress-notifier send <kind>/);
	const one = await cli(['help', 'schedule']);
	assert.equal(one.code, 0);
	assert.match(one.out, /^progress-notifier schedule/);
	assert.equal((await cli(['help', 'nope'])).code, 2);
});

test('unknown flags, missing values and repeated flags are errors, all reported together', async () => {
	const r = await cli(['send', 'custom', '--bogus', '--data', '-w', '--file', 'a', '--file', 'b']);
	assert.equal(r.code, 2);
	assert.match(r.err, /unknown flag "--bogus"/);
	assert.match(r.err, /flag --data needs a value/);
	assert.match(r.err, /flag --file given more than once/);
	assert.match(r.err, /progress-notifier send <kind>/, 'usage of that command');
	assert.equal(parseArgs(['test', '--dry-run=yes']).errors[0], 'flag --dry-run takes no value');
});

test('--period: <n>s|m|h between 1m and 24h, or a valid cron', () => {
	assert.deepEqual(validatePeriod('15m'), { errors: [], period: { every: '15m' } });
	assert.deepEqual(validatePeriod('24h').errors, []);
	assert.deepEqual(validatePeriod('60s').errors, []);
	assert.match(validatePeriod('30s').errors[0], /minimum is 1m/);
	assert.match(validatePeriod('25h').errors[0], /maximum is 24h/);
	assert.match(validatePeriod('15 minutes').errors[0], /use <number><s\|m\|h>/);
	assert.match(validatePeriod('15x').errors[0], /use <number><s\|m\|h>/);
	if (HAS_CRON) {
		assert.deepEqual(validatePeriod('cron:"0 9,13,18 * * *"'), { errors: [], period: { cron: '0 9,13,18 * * *' } });
		assert.match(validatePeriod('cron:"99 * * * *"').errors[0], /invalid cron expression/);
	} else {
		assert.match(validatePeriod('cron:"0 9,13,18 * * *"').errors[0], NO_CRON);
	}
	assert.match(validatePeriod('cron:').errors[0], /needs an expression/);
});

test('--for: 1m to 48h', () => {
	assert.equal(validateFor('3h').ms, 3 * 36e5);
	assert.match(validateFor('49h').errors[0], /maximum is 48h/);
	assert.match(validateFor('0m').errors[0], /minimum is 1m/);
	assert.match(validateFor('soon').errors[0], /use <number>/);
});

test('arm: every bad flag value is reported at once', async () => {
	const r = await cli(['arm', '-p', '5x', '--on', 'agent,bogus,digest', '-d', 'verbose', '-t', 'custom:missing', '-w', 'ghost', '--for', '72h']);
	assert.equal(r.code, 2);
	for (const re of [/--period "5x"/, /--on "bogus": not a kind/, /--on "digest": not a kind/, /--detail "verbose"/, /no shape named "missing"/, /--webhook "ghost"/, /--for "72h": the maximum is 48h/]) assert.match(r.err, re);
	assert.equal(f.calls.length, 0);
});

test('arm accepts kinds and short names for --on, and a custom shape that exists', async () => {
	const r = await cli(['arm', '--on', 'agent-complete,question,tracker', '-t', 'custom:compact', '-d', 'details', '-w', 'my-webhook', '--for', '2h', '--dry-run']);
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, /would arm .* for 2h with .*"on":\["agent-complete","question","tracker-update"\]/);
});

test('send: kind must be valid and exactly one of --data / --file', async () => {
	assert.match((await cli(['send', 'nonsense', '--data', '{}'])).err, /unknown kind "nonsense"; valid kinds: agent-complete/);
	assert.match((await cli(['send', 'digest', '--data', '{}'])).err, /produced by the notifier itself/);
	assert.match((await cli(['send', 'custom'])).err, /exactly one of --data or --file/);
	assert.match((await cli(['send', 'custom', '--data', '{"markdown":"x"}', '--file', 'x.md'])).err, /exactly one of --data or --file/);
	assert.match((await cli(['send', 'custom', '--data', '{"markdown":"x"}', '--now', '--digest'])).err, /at most one of --now or --digest/);
});

test('send --data is checked against the kind contract (required fields, types, enums)', async () => {
	const r = await cli(['send', 'run-summary', '--data', '{"status":"DONE","blocks":[{"lines":"x"}],"committed":{"lines":[]},"reminders":[1]}']);
	assert.equal(r.code, 2);
	for (const re of [/data\.summary: required/, /data\.status: must be one of "ALL DONE", "PAUSED", "BLOCKED", "PARTIAL"/, /data\.blocks\[0\]\.lines: expected array, got string/, /data\.committed\.pushed: required/, /data\.reminders\[0\]: expected string, got number/]) assert.match(r.err, re);
	assert.match((await cli(['send', 'question', '--data', '[]'])).err, /expected a JSON object, got array/);
	assert.match((await cli(['send', 'tracker-update', '--data', 'not-json'])).err, /--data is not valid JSON/);
});

test('send --file: only custom, phase-report and run-summary; must exist and be at most 50 KB', async () => {
	const msgs = path.join(p.stateDir, 'messages');
	fs.mkdirSync(msgs, { recursive: true });
	const md = path.join(msgs, 'msg.md');
	fs.writeFileSync(md, '## 🧪 Hello\n`{{TS}}`\n\nbody');
	const big = path.join(msgs, 'big.md');
	fs.writeFileSync(big, 'x'.repeat(51 * 1024));
	assert.match((await cli(['send', 'tracker-update', '--file', md])).err, /--file is accepted for custom, phase-report, run-summary only/);
	assert.match((await cli(['send', 'custom', '--file', path.join(msgs, 'missing.md')])).err, /file not found/);
	assert.match((await cli(['send', 'custom', '--file', big])).err, /the limit is 51200/);
	const ok = await cli(['send', 'custom', '--file', md, '--dry-run']);
	assert.equal(ok.code, 0, ok.err);
	assert.match(ok.out, /## 🧪 Hello\\n`\d{4}-\d\d-\d\d \d\d:\d\d IST`/);
});

test('send --data @file reads JSON from a file', async () => {
	fs.mkdirSync(path.join(p.stateDir, 'messages'), { recursive: true });
	const file = path.join(p.stateDir, 'messages', 'data.json');
	fs.writeFileSync(file, JSON.stringify({ title: 'From a file', status: 'done' }));
	const r = await cli(['send', 'phase-report', '--data', `@${file}`, '--dry-run']);
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, /From a file/);
});

test('schedule: exactly one of --every, --cron, off, status; values validated', async () => {
	assert.match((await cli(['schedule'])).err, /exactly one of --every, --cron, off or status/);
	assert.match((await cli(['schedule', '--every', '15m', '--cron', '* * * * *'])).err, /exactly one/);
	assert.match((await cli(['schedule', 'later'])).err, /takes off or status, not "later"/);
	assert.match((await cli(['schedule', '--every', '2d'])).err, /--every "2d"/);
	await cli(['arm', '--no-test']);
	if (HAS_CRON) {
		assert.match((await cli(['schedule', '--cron', 'bad cron'])).err, /--cron: invalid cron expression/);
		assert.match((await cli(['schedule', '--cron', '0 9,13,18 * * *'])).out, /digest schedule set to cron 0 9,13,18 \* \* \*/);
		assert.match((await cli(['schedule', 'status'])).out, /digest: cron 0 9,13,18/);
	} else {
		assert.match((await cli(['schedule', '--cron', '0 9,13,18 * * *'])).err, NO_CRON);
	}
	assert.match((await cli(['schedule', 'off'])).out, /digest off/);
	await cli(['off']);
});

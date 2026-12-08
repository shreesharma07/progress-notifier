'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, basicBlock, fakeFetch, run, FAKE_URL, FAKE_URL_2 } = require('./helpers');
const state = require('../lib/state');
const { tick } = require('../lib/worker');
const { buildContext } = require('../lib/cli');

const hook = (payload, io) => run(['hook'], { ...io, stdinText: JSON.stringify(payload) });

test('an unarmed session sends nothing from hooks, even with a webhook configured', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		const r = await hook({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', session_id: 'sess-test-1', tool_input: { questions: [{ question: 'Go?', options: [{ label: 'Yes' }] }] } }, { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0);
		assert.equal(f.calls.length, 0);
	} finally {
		p.cleanup();
	}
});

test('arming sends one test message; a question then goes out at once', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		const a = await run(['arm', '-p', '15m', '--on', 'agent,question'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(a.code, 0, a.err);
		assert.equal(f.calls.length, 1);
		assert.match(f.calls[0].body.content, /Test: progress-notifier is set up/);
		assert.match(f.calls[0].url, /\?wait=true$/);
		await hook({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', session_id: 'sess-test-1', tool_input: { questions: [{ question: 'Go?', options: [{ label: 'Yes' }] }] } }, { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(f.calls.length, 2);
		assert.match(f.calls[1].body.content, /Question waiting for you/);
	} finally {
		p.cleanup();
	}
});

test('--on filters kinds: a needs-you notification is dropped when only agent,question are on', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		await run(['arm', '--on', 'agent,question', '--no-test'], { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission', session_id: 'sess-test-1' }, { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(f.calls.length, 0);
	} finally {
		p.cleanup();
	}
});

test('agent type filter: general-purpose posts now, Explore goes to the digest', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		await run(['arm', '--no-test'], { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'SubagentStop', session_id: 'sess-test-1', agent_type: 'general-purpose', agent_id: 'a1', last_assistant_message: 'Built it.' }, { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(f.calls.length, 1);
		assert.match(f.calls[0].body.content, /Agent finished: general-purpose/);
		await hook({ hook_event_name: 'SubagentStop', session_id: 'sess-test-1', agent_type: 'Explore', agent_id: 'a2', last_assistant_message: 'Found files.' }, { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(f.calls.length, 1);
		const q = fs.readFileSync(path.join(state.sessionDir(p.stateDir, 'sess-test-1'), 'queue.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
		assert.equal(q.filter((e) => !e.sentNow && e.kind === 'agent-complete').length, 1);
		assert.equal(q.filter((e) => e.sentNow).length, 1, 'the immediate one is recorded for the recap');
	} finally {
		p.cleanup();
	}
});

test('SubagentHandback and SubagentStop for one agent produce one message', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		await run(['arm', '--no-test'], { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'PostToolUse', tool_name: 'SubagentHandback', session_id: 'sess-test-1', agent_id: 'a9', tool_input: { message: 'Full report: everything built and committed.' } }, { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'SubagentStop', session_id: 'sess-test-1', agent_type: 'fork', agent_id: 'a9', last_assistant_message: 'done' }, { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(f.calls.length, 1);
		assert.match(f.calls[0].body.content, /Full report/);
	} finally {
		p.cleanup();
	}
});

test('stop_hook_active and unrelated hooks are ignored', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		await run(['arm', '--no-test'], { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'SubagentStop', stop_hook_active: true, session_id: 'sess-test-1', agent_type: 'fork', last_assistant_message: 'x' }, { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 'sess-test-1', tool_input: { command: 'ls' } }, { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'Notification', notification_type: 'auth_success', session_id: 'sess-test-1', message: 'ok' }, { env: p.env, fetchImpl: f.fetchImpl });
		const r = await hook('not json at all', { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0);
		assert.equal(f.calls.length, 0);
	} finally {
		p.cleanup();
	}
});

test('the kill switch stops hooks and commands', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		const env = { ...p.env, PROGRESS_NOTIFIER: 'off' };
		assert.equal((await run(['test'], { env, fetchImpl: f.fetchImpl })).code, 1);
		assert.equal((await hook({ hook_event_name: 'Stop', session_id: 'sess-test-1', last_assistant_message: 'x' }, { env, fetchImpl: f.fetchImpl })).code, 0);
		assert.equal(f.calls.length, 0);
	} finally {
		p.cleanup();
	}
});

test('digest: queued events are posted as one recap per webhook with already-sent lines', async () => {
	const block = basicBlock({ webhooks: { 'my-webhook': { url: FAKE_URL }, 'team-room': { url: FAKE_URL_2 } }, routes: { 'task-done': { delivery: 'digest', webhook: ['my-webhook', 'team-room'] } } });
	const p = makeProject(block);
	const f = fakeFetch();
	try {
		await run(['arm', '--no-test'], { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'TaskCompleted', session_id: 'sess-test-1', task_id: '7', task_subject: 'Write the renderer' }, { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'Stop', session_id: 'sess-test-1', last_assistant_message: 'Turn done.' }, { env: p.env, fetchImpl: f.fetchImpl });
		await run(['send', 'tracker-update', '--data', '{"title":"Renderer","item":"T-1","from":"OPEN","to":"DONE"}'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(f.calls.length, 1, 'only the tracker update went out at once');
		const r = await run(['flush'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0, r.err);
		const digests = f.calls.slice(1);
		assert.equal(digests.length, 2, 'one digest per webhook');
		const own = digests.find((c) => c.url.includes('123456789012345678'));
		assert.match(own.body.content, /Digest: 3 event\(s\)/);
		assert.match(own.body.content, /Tasks done \(1\)/);
		assert.match(own.body.content, /Already sent \(1\)/);
		const team = digests.find((c) => c.url.includes('223456789012345678'));
		assert.match(team.body.content, /Digest: 1 event\(s\)/);
		assert.equal((await run(['flush'], { env: p.env, fetchImpl: f.fetchImpl })).out, 'queue is empty; nothing to send');
	} finally {
		p.cleanup();
	}
});

test('SessionEnd flushes and disarms only that session', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		await run(['arm', '--no-test'], { env: p.env, fetchImpl: f.fetchImpl });
		await run(['arm', '--no-test'], { env: { ...p.env, CLAUDE_CODE_SESSION_ID: 'sess-other' }, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'Stop', session_id: 'sess-test-1', last_assistant_message: 'Turn done.' }, { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'SessionEnd', session_id: 'sess-test-1' }, { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(f.calls.length, 1);
		assert.match(f.calls[0].body.content, /Digest/);
		assert.equal(state.activeArming(p.stateDir, 'sess-test-1')?.sid === 'sess-test-1', false);
		assert.equal(state.activeArming(p.stateDir, 'sess-other').sid, 'sess-other');
	} finally {
		p.cleanup();
	}
});

test('worker tick posts a due digest and exits when nothing is armed', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		await run(['arm', '--no-test', '-p', '1m'], { env: p.env, fetchImpl: f.fetchImpl });
		await hook({ hook_event_name: 'TaskCompleted', session_id: 'sess-test-1', task_subject: 'one' }, { env: p.env, fetchImpl: f.fetchImpl });
		let clock = Date.now();
		const ctx = buildContext({ env: p.env, fetchImpl: f.fetchImpl, now: () => new Date(clock), noSpawn: true, sleepImpl: async () => {} });
		const counters = { emptyDueTicks: 0 };
		assert.equal(await tick(ctx, counters), 'continue');
		clock += 61000;
		assert.equal(await tick(ctx, counters), 'continue');
		assert.equal(f.calls.length, 1);
		assert.match(f.calls[0].body.content, /Tasks done \(1\)/);
		await run(['off'], { env: p.env });
		assert.equal(await tick(ctx, counters), 'exit');
	} finally {
		p.cleanup();
	}
});

test('429 is retried after retry_after and then succeeds', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch((_c, n) => (n === 1 ? { status: 429, body: { retry_after: 0.01 } } : { status: 200 }));
	try {
		const r = await run(['test'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0, r.err);
		assert.equal(f.calls.length, 2);
		assert.match(r.out, /sent my-webhook: HTTP 200/);
	} finally {
		p.cleanup();
	}
});

test('a 4xx failure exits 1 and is reported', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch(() => ({ status: 404, body: { message: 'Unknown Webhook' } }));
	try {
		const r = await run(['test'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 1);
		assert.match(r.out, /FAILED my-webhook: HTTP 404/);
	} finally {
		p.cleanup();
	}
});

test('--dry-run prints the payload with the URL masked and posts nothing', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		const r = await run(['send', 'plan-action', '--data', '{"title":"Push feature/login","action":"git push","touches":["remote"]}', '--dry-run'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0, r.err);
		assert.equal(f.calls.length, 0);
		assert.match(r.out, /\[dry-run\] my-webhook -> https:\/\/discord\.com\/api\/webhooks\/…5678\/\*\*\*\*/);
		assert.ok(!r.out.includes('TESTTOKEN'));
		assert.match(r.out, /Planned: Push feature\/login/);
	} finally {
		p.cleanup();
	}
});

test('slack shape on a Discord webhook posts to the /slack endpoint; webhook extras apply', async () => {
	const block = basicBlock({ webhooks: { 'my-webhook': { url: FAKE_URL, shape: 'slack', username: 'My Webhook', threadId: '987654321' } } });
	const p = makeProject(block);
	const f = fakeFetch();
	try {
		const r = await run(['test'], { env: p.env, fetchImpl: f.fetchImpl });
		assert.equal(r.code, 0, r.err);
		assert.match(f.calls[0].url, /\/slack\?thread_id=987654321$/);
		assert.equal(f.calls[0].body.username, 'My Webhook');
		assert.ok(f.calls[0].body.attachments.length);
	} finally {
		p.cleanup();
	}
});

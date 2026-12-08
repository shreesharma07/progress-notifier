'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { redactText, redactDeep, maskUrl } = require('../lib/redact');
const { makeProject, basicBlock, fakeFetch, run } = require('./helpers');

test('webhook URLs are redacted (Discord, discordapp, Slack)', () => {
	assert.equal(redactText('see https://discord.com/api/webhooks/1/abc_DEF-123 now'), 'see [redacted] now');
	assert.equal(redactText('https://discordapp.com/api/webhooks/9/x'), '[redacted]');
	assert.equal(redactText('https://hooks.slack.com/services/T0/B0/xyz'), '[redacted]');
});

test('JWT, Bearer tokens and the signature header are redacted', () => {
	const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
	assert.equal(redactText(`token ${jwt}`), 'token [redacted]');
	assert.equal(redactText('Authorization: Bearer abcdef123456.xyz'), 'Authorization: Bearer [redacted]');
	assert.equal(redactText('-H "x-acme-signature: s3cr3tvalue"'), '-H "x-acme-signature: [redacted]"');
	assert.equal(redactText('{"x-acme-signature":"abc123"}'), '{"x-acme-signature":"[redacted]"}');
});

test('NAME=value secrets with any prefix are redacted, including MCP_CLIENT_SECRET', () => {
	assert.equal(redactText('Bash(MCP_CLIENT_SECRET=abcdef0123 claude mcp:*)'), 'Bash(MCP_CLIENT_SECRET=[redacted] claude mcp:*)');
	assert.equal(redactText('DB_PASSWORD="hunter22" next'), 'DB_PASSWORD="[redacted]" next');
	assert.equal(redactText('GITHUB_TOKEN=ghp_xxx'), 'GITHUB_TOKEN=[redacted]');
	assert.equal(redactText('AWS_SECRET_ACCESS_KEY=abc/def+ghi'), 'AWS_SECRET_ACCESS_KEY=[redacted]');
	assert.equal(redactText('password=pw1 and secret=s2 and token=t3'), 'password=[redacted] and secret=[redacted] and token=[redacted]');
	assert.equal(redactText('{"clientSecret": "zzz"}'), '{"clientSecret": "[redacted]"}');
});

test('AWS keys, private keys and dotenvx values are redacted; ordinary text is not', () => {
	assert.equal(redactText('key AKIAABCDEFGHIJKLMNOP here'), 'key [redacted] here');
	assert.equal(redactText('-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----'), '[redacted]');
	assert.equal(redactText('X="encrypted:BAbcdefghijklmnopqrstuvwxyz"'), 'X="[redacted]"');
	const plain = 'Committed 4f2c9e1a on feature/login; 12 tests pass; tokens used: 120';
	assert.equal(redactText(plain), plain);
});

test('redactDeep covers nested payloads and literal secrets', () => {
	const out = redactDeep({ embeds: [{ fields: [{ value: 'url LITERALSECRET123' }] }] }, ['LITERALSECRET123']);
	assert.equal(out.embeds[0].fields[0].value, 'url [redacted]');
});

test('maskUrl keeps the host and the last 4 digits of the id only', () => {
	assert.equal(maskUrl('https://discord.com/api/webhooks/987654321098761234/tok'), 'https://discord.com/api/webhooks/…1234/****');
	assert.equal(maskUrl(''), '(none)');
});

test('a sent message never carries a secret from the data', async () => {
	const p = makeProject(basicBlock());
	const f = fakeFetch();
	try {
		await run(['send', 'custom', '--data', JSON.stringify({ markdown: 'leak MCP_CLIENT_SECRET=abc123 and https://discord.com/api/webhooks/1/zz and Bearer qwertyuiop' })], { env: p.env, fetchImpl: f.fetchImpl });
		const body = JSON.stringify(f.calls[0].body);
		assert.ok(!body.includes('abc123') && !body.includes('webhooks/1/zz') && !body.includes('qwertyuiop'));
	} finally {
		p.cleanup();
	}
});

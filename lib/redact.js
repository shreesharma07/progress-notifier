'use strict';

/**
 * One redaction pass for everything that leaves the machine or reaches the log, plus
 * mention neutralising. Both run on the message model before any chunking, clipping or
 * field splitting (so nothing can straddle a boundary), and redaction runs again on the
 * final payloads as a second pass.
 */

const REDACTED = '[redacted]';

/** @type {Array<[RegExp, string|((...args: string[]) => string)]>} */
const RULES = [
	// Webhook URLs (Discord, Slack).
	[/https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/[^\s"'<>)]+/gi, REDACTED],
	[/https?:\/\/hooks\.slack\.com\/[^\s"'<>)]+/gi, REDACTED],
	// Private key blocks, including an unterminated one (redacted to the end of the string).
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
	// JWTs.
	[/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
	// Bearer tokens.
	[/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_m, b) => `${b} ${REDACTED}`],
	// Signature, token, secret, key or auth request headers (x-<anything>-signature and the like),
	// as a header line, a JSON pair or a flag. Project-specific names can be added as patterns.
	[/(x-[a-z0-9-]*(?:signature|token|secret|api-key|auth)[a-z0-9-]*["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, (_m, k) => `${k}${REDACTED}`],
	// dotenvx encrypted values.
	[/\bencrypted:[A-Za-z0-9+/=_-]{16,}/g, REDACTED],
	// AWS access key ids.
	[/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
	// NAME=value where NAME contains SECRET, TOKEN, PASSWORD, PASSWD, PWD or KEY (any prefix).
	[/\b([A-Za-z0-9_.-]*(?:secret|token|password|passwd|pwd|api[_-]?key|_key|key)[A-Za-z0-9_.-]*)(\s*=\s*)(["']?)([^\s"'&;,)]+)\3/gi, (_m, name, eq, q) => `${name}${eq}${q}${REDACTED}${q}`],
	// "name": "value" JSON pairs with the same names.
	[/("[A-Za-z0-9_.-]*(?:secret|token|password|passwd|pwd|api[_-]?key|_key)[A-Za-z0-9_.-]*"\s*:\s*")([^"]+)(")/gi, (_m, a, _v, c) => `${a}${REDACTED}${c}`],
];

/**
 * Redact a string. Literal secrets (the configured webhook URLs) are replaced first, then the
 * built-in rules, then any extra patterns from config.
 * @param {string} text
 * @param {string[]} [literals]
 * @param {RegExp[]} [patterns]
 * @returns {string}
 */
function redactText(text, literals = [], patterns = []) {
	if (typeof text !== 'string' || !text) return text;
	let out = text;
	for (const lit of literals) {
		if (lit && lit.length >= 8) out = out.split(lit).join(REDACTED);
	}
	for (const [re, rep] of RULES) out = out.replace(re, rep);
	for (const re of patterns) out = out.replace(re, REDACTED);
	return out;
}

/**
 * Compile extra redaction patterns from config (regular expression sources).
 * @param {unknown} sources
 * @returns {{ patterns: RegExp[], problems: string[] }}
 */
function compilePatterns(sources) {
	const patterns = [];
	const problems = [];
	if (sources === undefined || sources === null) return { patterns, problems };
	if (!Array.isArray(sources)) return { patterns, problems: ['redact.patterns must be a list of regular expression strings'] };
	for (const s of sources) {
		try {
			patterns.push(new RegExp(String(s), 'gi'));
		} catch (e) {
			problems.push(`redact.patterns: "${s}" is not a valid regular expression (${e.message})`);
		}
	}
	return { patterns, problems };
}

/**
 * Neutralise mention syntax so text from data can never ping anyone.
 * Discord: @everyone, @here, <@id>, <@!id>, <@&role>, <#channel>.
 * Slack: <!everyone>, <!channel>, <!here>, <!subteam^...>, <@U...>, <#C...>.
 * A zero-width space breaks the syntax while the text reads the same.
 * @param {string} text
 * @returns {string}
 */
function neutralizeMentions(text) {
	if (typeof text !== 'string' || !text) return text;
	return text.replace(/@(everyone|here)\b/gi, '@​$1').replace(/<([@#!])/g, '<​$1');
}

/**
 * Apply a string function to every string in a value (objects and arrays are copied).
 * @param {unknown} value
 * @param {(s: string) => string} fn
 * @param {string[]} [skipKeys] object keys left untouched
 * @returns {any}
 */
function mapStrings(value, fn, skipKeys = []) {
	if (typeof value === 'string') return fn(value);
	if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn, skipKeys));
	if (value && typeof value === 'object') {
		const out = {};
		for (const [k, v] of Object.entries(value)) out[k] = skipKeys.includes(k) ? v : mapStrings(v, fn, skipKeys);
		return out;
	}
	return value;
}

/**
 * Redact every string inside a value.
 * @template T
 * @param {T} value
 * @param {string[]} [literals]
 * @param {RegExp[]} [patterns]
 * @returns {T}
 */
function redactDeep(value, literals = [], patterns = []) {
	return mapStrings(value, (s) => redactText(s, literals, patterns));
}

/**
 * Mask a webhook URL for display: keep the host and the webhook id's last 4 digits.
 * @param {string} url
 * @returns {string}
 */
function maskUrl(url) {
	if (!url) return '(none)';
	const m = String(url).match(/^(https?:\/\/[^/]+)\/api\/webhooks\/(\d+)\//);
	if (m) return `${m[1]}/api/webhooks/…${m[2].slice(-4)}/****`;
	const host = String(url).match(/^(https?:\/\/[^/]+)/);
	return host ? `${host[1]}/****` : '****';
}

module.exports = { redactText, redactDeep, maskUrl, compilePatterns, neutralizeMentions, mapStrings, REDACTED };

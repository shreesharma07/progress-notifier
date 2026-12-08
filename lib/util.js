'use strict';

/**
 * Small pure helpers shared by the notifier: durations, timestamps, field paths and text trimming.
 * Nothing here touches the disk or the network.
 */

const DURATION_UNITS = { s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3, m: 6e4, min: 6e4, mins: 6e4, minute: 6e4, minutes: 6e4, h: 36e5, hr: 36e5, hrs: 36e5, hour: 36e5, hours: 36e5, d: 864e5, day: 864e5, days: 864e5 };

/**
 * Parse "15m", "1h30m", "90s", "15 minutes" or a bare number of minutes into milliseconds.
 * @param {string|number|null|undefined} value
 * @returns {number|null} milliseconds, or null when the value is empty or unreadable
 */
function parseDuration(value) {
	if (value === null || value === undefined || value === '') return null;
	if (typeof value === 'number') return value > 0 ? value * 6e4 : null;
	const text = String(value).trim().toLowerCase();
	if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 6e4;
	const re = /(\d+(?:\.\d+)?)\s*([a-z]+)/g;
	let total = 0;
	let matched = false;
	let m = re.exec(text);
	while (m) {
		const unit = DURATION_UNITS[m[2]];
		if (!unit) return null;
		total += Number(m[1]) * unit;
		matched = true;
		m = re.exec(text);
	}
	return matched && total > 0 ? total : null;
}

/**
 * Human form of a duration, e.g. 900000 -> "15m".
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
	if (!ms || ms < 0) return '0m';
	const h = Math.floor(ms / 36e5);
	const m = Math.round((ms % 36e5) / 6e4);
	if (h && m) return `${h}h${m}m`;
	if (h) return `${h}h`;
	return `${m}m`;
}

const TZ_ABBREVIATIONS = { 'Asia/Kolkata': 'IST', 'Asia/Calcutta': 'IST', UTC: 'UTC', 'Etc/UTC': 'UTC' };

/**
 * "2026-12-08 21:30 IST" in the given IANA timezone.
 * @param {Date} date
 * @param {string} timezone
 * @returns {string}
 */
function formatTimestamp(date, timezone) {
	const tz = timezone || 'UTC';
	let parts;
	try {
		parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
	} catch {
		return `${date.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
	}
	const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
	const abbr = TZ_ABBREVIATIONS[tz] || tz;
	return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${abbr}`;
}

/**
 * Read a field path such as "questions[].options[].label" or "context.branch".
 * A "[]" segment flattens the array, so the result is an array whenever one appears.
 * @param {unknown} source
 * @param {string} path
 * @returns {unknown}
 */
function getPath(source, path) {
	if (!path) return source;
	const segments = path.split('.');
	let values = [source];
	let flattened = false;
	for (const raw of segments) {
		const spread = raw.endsWith('[]');
		const key = spread ? raw.slice(0, -2) : raw;
		const next = [];
		for (const v of values) {
			if (v === null || v === undefined) continue;
			const child = key ? v[key] : v;
			if (child === undefined || child === null) continue;
			if (spread && Array.isArray(child)) next.push(...child);
			else next.push(child);
		}
		if (spread) flattened = true;
		values = next;
	}
	if (flattened) return values;
	return values.length ? values[0] : undefined;
}

/**
 * Cut text to a limit on a word boundary, adding an ellipsis.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
function truncate(text, limit) {
	const s = String(text ?? '');
	if (!limit || s.length <= limit) return s;
	const cut = s.slice(0, Math.max(0, limit - 1));
	const space = cut.lastIndexOf(' ');
	return `${(space > limit * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The summary form of free text: the first paragraph, capped.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
function summarise(text, limit) {
	const s = String(text ?? '').trim();
	const first = s.split(/\n\s*\n/)[0] || '';
	const more = first.length < s.length;
	const out = truncate(first, limit);
	return more && !out.endsWith('…') ? `${out} …` : out;
}

/**
 * First non-empty line, stripped of markdown heading marks, capped.
 * @param {string} text
 * @param {number} [limit]
 * @returns {string}
 */
function firstLine(text, limit = 160) {
	const line = String(text ?? '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '';
	return truncate(line, limit);
}

/**
 * Replace {{path}} placeholders with values from data.
 * @param {string} template
 * @param {object} data
 * @returns {string}
 */
function fillPlaceholders(template, data) {
	return String(template ?? '').replace(/\{\{\s*([\w.[\]]+)\s*\}\}/g, (_m, key) => {
		const v = getPath(data, key);
		if (v === undefined || v === null) return '';
		return Array.isArray(v) ? v.join(', ') : String(v);
	});
}

/**
 * Parse JSON without throwing.
 * @param {string} text
 * @param {unknown} fallback
 * @returns {unknown}
 */
function safeJson(text, ...fallbackArg) {
	const fallback = fallbackArg.length ? fallbackArg[0] : null;
	try {
		return JSON.parse(text);
	} catch {
		return fallback;
	}
}

/**
 * Deep merge plain objects; arrays and scalars from later sources replace earlier ones.
 * @param {...object} sources
 * @returns {object}
 */
function deepMerge(...sources) {
	const out = {};
	for (const src of sources) {
		if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
		for (const [k, v] of Object.entries(src)) {
			if (v === undefined) continue;
			if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = deepMerge(out[k], v);
			else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = deepMerge(v);
			else out[k] = v;
		}
	}
	return out;
}

/**
 * Hex colour "#f1c40f" to the integer Discord embeds expect.
 * @param {string|number} color
 * @returns {number}
 */
function colorToInt(color) {
	if (typeof color === 'number') return color;
	const hex = String(color || '').replace('#', '');
	const n = Number.parseInt(hex, 16);
	return Number.isFinite(n) ? n : 0x5865f2;
}

module.exports = { parseDuration, formatDuration, formatTimestamp, getPath, truncate, summarise, firstLine, fillPlaceholders, safeJson, deepMerge, colorToInt };

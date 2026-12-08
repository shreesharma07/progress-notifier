'use strict';

/**
 * Validators for CLI values, templates, webhooks and shape names.
 * Each returns a list of problems (empty when valid) so callers can report them all at once.
 */

const { KINDS } = require('./kinds');

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\[\])?(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\[\])?)*$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const SIMPLE_DURATION = /^(\d+)(s|m|h)$/;

const SECTION_AS = Object.freeze(['text', 'paragraph', 'lines', 'bullets', 'code', 'kv', 'link']);
const BUILTIN_SHAPES = Object.freeze(['markdown', 'embed', 'slack']);
const PROVIDERS = Object.freeze(['discord', 'slack']);
const DETAILS = Object.freeze(['summary', 'details']);
const DELIVERIES = Object.freeze(['now', 'digest', 'off']);
const LAYOUTS = Object.freeze(['standard', 'headline']);
const DISCORD_HOSTS = Object.freeze(['discord.com', 'discordapp.com']);
const SLACK_HOSTS = Object.freeze(['hooks.slack.com']);

const UNIT_MS = { s: 1e3, m: 6e4, h: 36e5 };

/**
 * Parse a strict duration ("90s", "15m", "3h") to milliseconds, or null.
 * @param {string} value
 * @returns {number|null}
 */
function parseStrictDuration(value) {
	const m = SIMPLE_DURATION.exec(String(value ?? '').trim());
	if (!m) return null;
	return Number(m[1]) * UNIT_MS[m[2]];
}

/**
 * Validate a cron expression with the `cron` package from the project.
 * @param {string} expr
 * @param {(name: string) => unknown} [load]
 * @returns {string|null} a problem, or null when valid
 */
function cronProblem(expr, load = require) {
	let cron;
	try {
		cron = load('cron');
	} catch {
		return 'the `cron` package is not installed, so cron schedules are unavailable; use an interval such as 15m';
	}
	try {
		const result = cron.validateCronExpression ? cron.validateCronExpression(expr) : { valid: true };
		if (result && result.valid === false) return `invalid cron expression "${expr}": ${result.error?.message || 'rejected by cron'}`;
		new cron.CronTime(expr);
		return null;
	} catch (e) {
		return `invalid cron expression "${expr}": ${e && e.message ? e.message : 'rejected by cron'}`;
	}
}

/**
 * `-p/--period`: an interval between 1m and 24h, or cron:"<expr>".
 * @param {string} value
 * @param {(name: string) => unknown} [load]
 * @returns {{ errors: string[], period: { every?: string, cron?: string } | null }}
 */
function validatePeriod(value, load) {
	const v = String(value ?? '').trim();
	if (/^cron:/i.test(v)) {
		const expr = v.slice(5).trim().replace(/^["']|["']$/g, '');
		if (!expr) return { errors: ['--period cron: needs an expression, e.g. cron:"*/15 * * * *"'], period: null };
		const problem = cronProblem(expr, load);
		return problem ? { errors: [`--period: ${problem}`], period: null } : { errors: [], period: { cron: expr } };
	}
	const ms = parseStrictDuration(v);
	if (ms === null) return { errors: [`--period "${v}": use <number><s|m|h> (e.g. 15m, 1h) or cron:"<expr>"`], period: null };
	if (ms < 6e4) return { errors: [`--period "${v}": the minimum is 1m`], period: null };
	if (ms > 24 * 36e5) return { errors: [`--period "${v}": the maximum is 24h`], period: null };
	return { errors: [], period: { every: v } };
}

/**
 * `--for`: how long the session stays armed, 1m to 48h.
 * @param {string} value
 * @returns {{ errors: string[], ms: number|null }}
 */
function validateFor(value) {
	const v = String(value ?? '').trim();
	const ms = parseStrictDuration(v);
	if (ms === null) return { errors: [`--for "${v}": use <number><s|m|h>, e.g. 3h`], ms: null };
	if (ms < 6e4) return { errors: [`--for "${v}": the minimum is 1m`], ms: null };
	if (ms > 48 * 36e5) return { errors: [`--for "${v}": the maximum is 48h`], ms: null };
	return { errors: [], ms };
}

/**
 * A shape name: markdown, embed, slack, or custom:<name> where the shape exists.
 * @param {string} value
 * @param {string[]} customShapes names of loaded custom shapes
 * @param {string} flag flag name used in messages
 * @returns {string[]}
 */
function shapeProblems(value, customShapes, flag = '--style') {
	const v = String(value ?? '');
	if (BUILTIN_SHAPES.includes(v)) return [];
	if (v.startsWith('custom:')) {
		const name = v.slice(7);
		if (!KEBAB.test(name)) return [`${flag} "${v}": custom shape names are kebab-case`];
		if (!customShapes.includes(name)) return [`${flag} "${v}": no shape named "${name}"; available: ${customShapes.length ? customShapes.join(', ') : '(none)'}`];
		return [];
	}
	return [`${flag} "${v}": use one of ${BUILTIN_SHAPES.join(', ')} or custom:<shape>`];
}

/**
 * Validate one template definition.
 * @param {object} t
 * @param {string} where file name for messages
 * @returns {string[]}
 */
function templateProblems(t, where) {
	const errors = [];
	if (!t || typeof t !== 'object' || Array.isArray(t)) return [`${where}: must be a JSON object`];
	if (typeof t.name !== 'string' || !KEBAB.test(t.name)) errors.push(`${where}: "name" must be kebab-case`);
	if (!KINDS.includes(t.kind)) errors.push(`${where}: "kind" must be one of ${KINDS.join(', ')}`);
	if (t.extends !== undefined && (typeof t.extends !== 'string' || !KEBAB.test(t.extends))) errors.push(`${where}: "extends" must name a committed template (kebab-case)`);
	const inherits = t.extends !== undefined;
	if (!inherits || t.title !== undefined) {
		if (typeof t.title !== 'string' || !t.title.trim()) errors.push(`${where}: "title" must be a non-empty string`);
	}
	if (t.emoji !== undefined) {
		const ok = typeof t.emoji === 'string' || (t.emoji && typeof t.emoji === 'object' && !Array.isArray(t.emoji) && Object.values(t.emoji).every((e) => typeof e === 'string'));
		if (!ok) errors.push(`${where}: "emoji" must be a string or a map of status to string`);
	}
	if (t.color !== undefined && !(typeof t.color === 'string' && HEX_COLOR.test(t.color))) errors.push(`${where}: "color" must be #RRGGBB`);
	if (t.layout !== undefined && !LAYOUTS.includes(t.layout)) errors.push(`${where}: "layout" must be one of ${LAYOUTS.join(', ')}`);
	if (!inherits || t.sections !== undefined) {
		if (!Array.isArray(t.sections)) errors.push(`${where}: "sections" must be an array`);
		else
			t.sections.forEach((s, i) => {
				const at = `${where}: sections[${i}]`;
				if (!s || typeof s !== 'object') {
					errors.push(`${at} must be an object`);
					return;
				}
				if (!SECTION_AS.includes(s.as)) errors.push(`${at}.as must be one of ${SECTION_AS.join(', ')}`);
				if (typeof s.field !== 'string' || !FIELD_PATH.test(s.field)) errors.push(`${at}.field "${s.field}" is not a valid path (e.g. view.sections, questions[].options[].label)`);
				if (s.label !== undefined && typeof s.label !== 'string') errors.push(`${at}.label must be a string`);
				if (s.required !== undefined && typeof s.required !== 'boolean') errors.push(`${at}.required must be true or false`);
			});
	}
	return errors;
}

/**
 * Validate one webhook definition.
 * @param {string} name
 * @param {object} w
 * @param {string[]} customShapes
 * @param {(url: string) => string} mask
 * @returns {string[]}
 */
function webhookProblems(name, w, customShapes, mask) {
	const errors = [];
	const at = `webhook "${name}"`;
	if (!KEBAB.test(name)) errors.push(`${at}: the name must be kebab-case`);
	if (!w || typeof w !== 'object') return errors.concat(`${at}: must be an object`);
	const provider = w.provider || 'discord';
	if (!PROVIDERS.includes(provider)) errors.push(`${at}: provider must be one of ${PROVIDERS.join(', ')}`);
	let url = null;
	try {
		url = new URL(String(w.url || ''));
	} catch {
		errors.push(`${at}: url ${mask(w.url)} is not a valid URL`);
	}
	if (url) {
		if (url.protocol !== 'https:') errors.push(`${at}: url ${mask(w.url)} must use https`);
		const hosts = provider === 'slack' ? SLACK_HOSTS : DISCORD_HOSTS;
		if (!hosts.includes(url.hostname)) errors.push(`${at}: url ${mask(w.url)} must be on ${hosts.join(' or ')} for provider ${provider}`);
		if (provider === 'discord' && !/^\/api\/webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname)) errors.push(`${at}: url ${mask(w.url)} is not a Discord webhook URL (/api/webhooks/<id>/<token>)`);
	}
	const shape = w.shape ?? w.style;
	if (shape !== undefined) errors.push(...shapeProblems(shape, customShapes, `${at}: shape`));
	if (provider === 'slack' && shape && shape !== 'slack' && !String(shape).startsWith('custom:')) errors.push(`${at}: provider slack only accepts the slack shape or a custom shape`);
	if (w.detail !== undefined && !DETAILS.includes(w.detail)) errors.push(`${at}: detail must be one of ${DETAILS.join(', ')}`);
	if (w.username !== undefined && (typeof w.username !== 'string' || w.username.length > 80)) errors.push(`${at}: username must be a string of at most 80 characters`);
	if (w.avatarUrl !== undefined && !/^https:\/\//.test(String(w.avatarUrl))) errors.push(`${at}: avatarUrl must be an https URL`);
	if (w.threadId !== undefined && !/^\d+$/.test(String(w.threadId))) errors.push(`${at}: threadId must be a numeric Discord id`);
	if (w.threadName !== undefined && (typeof w.threadName !== 'string' || w.threadName.length > 100)) errors.push(`${at}: threadName must be a string of at most 100 characters`);
	if (w.mentions !== undefined && !(Array.isArray(w.mentions) && w.mentions.every((m) => /^<@&?\d+>$/.test(String(m))))) errors.push(`${at}: mentions must be a list like ["<@123>", "<@&456>"]`);
	return errors;
}

module.exports = { KEBAB, FIELD_PATH, SECTION_AS, BUILTIN_SHAPES, PROVIDERS, DETAILS, DELIVERIES, LAYOUTS, parseStrictDuration, validatePeriod, validateFor, shapeProblems, templateProblems, webhookProblems, cronProblem };

'use strict';

/**
 * Configuration: the skill's committed defaults, then the project's committed
 * .claude/progress-notifier.json (non-secret project defaults), then the developer's block in
 * .claude/settings.local.json (the `progressNotifier` key, or the documented `env` fallback),
 * then per-session overrides, then CLI flags.
 */

const fs = require('node:fs');
const path = require('node:path');
const { deepMerge, safeJson } = require('./util');
const { KINDS } = require('./kinds');
const { webhookProblems, validatePeriod, DELIVERIES, DETAILS, KEBAB, shapeProblems } = require('./validate');
const { maskUrl, compilePatterns } = require('./redact');
const { RENDER_BOUNDS } = require('./render');

const DEFAULTS_FILE = path.join(__dirname, '..', 'config', 'defaults.json');

/**
 * Read the developer's notifier block from a settings file.
 * Shape A: { "progressNotifier": { ... } }.
 * Shape B (fallback): { "env": { "PROGRESS_NOTIFIER_CONFIG": "<json>", "PROGRESS_NOTIFIER_WEBHOOK__MY_WEBHOOK": "<url>" } }.
 * @param {string|null} file
 * @returns {{ block: object|null, source: 'progressNotifier'|'env'|'none', problems: string[] }}
 */
function readLocalBlock(file) {
	if (!file) return { block: null, source: 'none', problems: [] };
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		return { block: null, source: 'none', problems: [`cannot read ${path.basename(file)}: ${e.message}`] };
	}
	const json = safeJson(text, undefined);
	if (json === undefined) return { block: null, source: 'none', problems: [`${path.basename(file)} is not valid JSON`] };
	if (json && json.progressNotifier && typeof json.progressNotifier === 'object') return { block: json.progressNotifier, source: 'progressNotifier', problems: [] };
	const env = json && json.env && typeof json.env === 'object' ? json.env : null;
	if (!env) return { block: null, source: 'none', problems: [] };
	const problems = [];
	let block = null;
	if (typeof env.PROGRESS_NOTIFIER_CONFIG === 'string') {
		block = safeJson(env.PROGRESS_NOTIFIER_CONFIG, undefined);
		if (block === undefined || typeof block !== 'object') {
			problems.push('env.PROGRESS_NOTIFIER_CONFIG is not a JSON object string');
			block = null;
		}
	}
	const webhooks = {};
	for (const [k, v] of Object.entries(env)) {
		const m = k.match(/^PROGRESS_NOTIFIER_WEBHOOK__([A-Z0-9_]+)$/);
		if (m) webhooks[m[1].toLowerCase().replace(/_/g, '-')] = { url: String(v) };
	}
	if (!block && !Object.keys(webhooks).length) return { block: null, source: 'none', problems };
	block = block || {};
	block.webhooks = deepMerge(block.webhooks || {}, webhooks);
	return { block, source: 'env', problems };
}

/**
 * Read the committed project file (.claude/progress-notifier.json). It holds non-secret
 * project defaults only; webhooks there are refused.
 * @param {string|null} file
 * @returns {{ block: object|null, problems: string[] }}
 */
function readProjectFile(file) {
	if (!file) return { block: null, problems: [] };
	let json;
	try {
		json = safeJson(fs.readFileSync(file, 'utf8'), undefined);
	} catch (e) {
		return { block: null, problems: [`cannot read ${path.basename(file)}: ${e.message}`] };
	}
	if (json === undefined) return { block: null, problems: [`${path.basename(file)} is not valid JSON`] };
	if (!json || typeof json !== "object" || Array.isArray(json)) return { block: null, problems: [`${path.basename(file)} is not a JSON object`] };
	const problems = [];
	const block = { ...json };
	if (block.webhooks !== undefined) {
		problems.push(`${path.basename(file)} is committed, so it may not define webhooks; put them in .claude/settings.local.json`);
		delete block.webhooks;
	}
	delete block.$schema;
	delete block.$comment;
	return { block, problems };
}

/**
 * Check a timezone name.
 * @param {string} tz
 * @returns {boolean}
 */
function validTimezone(tz) {
	try {
		new Intl.DateTimeFormat('en-GB', { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

/**
 * Load and validate the effective configuration (without session overrides).
 * @param {{ settingsFile: string|null, customShapes?: string[], templateNames?: string[] }} input
 * @returns {{ config: object, problems: string[], source: string, literals: string[], invalidWebhooks: string[] }}
 */
function loadConfig({ settingsFile, projectFile = null, customShapes = [], templateNames = [] }) {
	const defaults = safeJson(fs.readFileSync(DEFAULTS_FILE, 'utf8'), {});
	const project = readProjectFile(projectFile);
	const local = readLocalBlock(settingsFile);
	const config = deepMerge(defaults, project.block || {}, local.block || {});
	// Webhooks come only from the local block, never merged with defaults.
	config.webhooks = (local.block && local.block.webhooks) || {};
	const problems = [...project.problems, ...local.problems];
	if (!local.block) problems.push(settingsFile ? `no progressNotifier block (or env fallback) in ${path.basename(settingsFile)}; copy it from .claude/settings.local.example.json` : 'no .claude/settings.local.json found; copy .claude/settings.local.example.json and add a webhook');
	const invalidWebhooks = [];
	const literals = [];

	for (const [name, w] of Object.entries(config.webhooks)) {
		if (w && w.url) literals.push(String(w.url));
		const errs = webhookProblems(name, w, customShapes, maskUrl);
		if (errs.length) {
			problems.push(...errs);
			invalidWebhooks.push(name);
		}
	}
	for (const name of invalidWebhooks) delete config.webhooks[name];

	if (typeof config.enabled !== 'boolean') problems.push('"enabled" must be true or false');
	if (!validTimezone(config.timezone)) problems.push(`"timezone" "${config.timezone}" is not a valid IANA timezone`);
	if (config.defaultWebhook && !config.webhooks[config.defaultWebhook]) problems.push(`"defaultWebhook" "${config.defaultWebhook}" is not a defined (valid) webhook`);
	if (!config.defaultWebhook) {
		const names = Object.keys(config.webhooks);
		if (names.length === 1) config.defaultWebhook = names[0];
	}
	for (const [kind, route] of Object.entries(config.routes || {})) {
		if (!KINDS.includes(kind)) {
			problems.push(`routes: "${kind}" is not a kind; valid kinds: ${KINDS.join(', ')}`);
			continue;
		}
		if (route.delivery !== undefined && !DELIVERIES.includes(route.delivery)) problems.push(`routes.${kind}.delivery must be one of ${DELIVERIES.join(', ')}`);
		const hooks = route.webhook === undefined ? [] : Array.isArray(route.webhook) ? route.webhook : [route.webhook];
		for (const h of hooks) if (!config.webhooks[h]) problems.push(`routes.${kind}.webhook "${h}" is not a defined (valid) webhook`);
		if (route.template !== undefined && (!KEBAB.test(String(route.template)) || (templateNames.length && !templateNames.includes(route.template)))) problems.push(`routes.${kind}.template "${route.template}" is not a loaded template`);
		if (route.shape !== undefined) problems.push(...shapeProblems(route.shape, customShapes, `routes.${kind}.shape`));
		if (route.detail !== undefined && !DETAILS.includes(route.detail)) problems.push(`routes.${kind}.detail must be one of ${DETAILS.join(', ')}`);
	}
	if (config.digest) {
		if (config.digest.cron) {
			const r = validatePeriod(`cron:${config.digest.cron}`);
			problems.push(...r.errors.map((e) => `digest.cron: ${e}`));
		} else if (config.digest.every) {
			const r = validatePeriod(config.digest.every);
			problems.push(...r.errors.map((e) => `digest.every: ${e}`));
		}
	}
	// render.* sizes: an out-of-range value is reported and replaced by the default, so a bad
	// setting can never reach the chunker (a chunk size of 0 would loop forever).
	const defaultRender = { summaryChars: 600, summaryBullets: 8, markdownChunk: 1900, interChunkMs: 600, retries: 2 };
	if (config.render !== undefined && (typeof config.render !== 'object' || config.render === null || Array.isArray(config.render))) {
		problems.push('"render" must be an object');
		config.render = { ...defaultRender };
	}
	for (const [key, [min, max]] of Object.entries(RENDER_BOUNDS)) {
		const v = config.render?.[key];
		if (v === undefined) continue;
		if (!Number.isInteger(v) || v < min || v > max) {
			problems.push(`render.${key} must be an integer from ${min} to ${max}; using ${defaultRender[key]}`);
			config.render[key] = defaultRender[key];
		}
	}
	const compiled = compilePatterns(config.redact && config.redact.patterns);
	problems.push(...compiled.problems);
	return { config, problems, source: local.source, literals, invalidWebhooks, redactPatterns: compiled.patterns, projectSource: project.block ? projectFile : null };
}

/**
 * The config with secrets masked, for display.
 * @param {object} config
 * @returns {object}
 */
function maskedConfig(config) {
	const copy = JSON.parse(JSON.stringify(config));
	for (const w of Object.values(copy.webhooks || {})) if (w && w.url) w.url = maskUrl(w.url);
	return copy;
}

module.exports = { loadConfig, readLocalBlock, readProjectFile, maskedConfig, DEFAULTS_FILE };

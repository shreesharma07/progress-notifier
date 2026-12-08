'use strict';

/**
 * Loads templates and custom shapes from the committed skill folder and the developer's
 * private folder (.claude/.progress-notifier/), validates them, and resolves `extends`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { templateProblems, KEBAB } = require('./validate');
const { safeJson } = require('./util');

/**
 * Read every *.json file in a directory.
 * @param {string} dir
 * @returns {Array<{ file: string, json: unknown, parseError: string|null }>}
 */
function readJsonDir(dir) {
	let names = [];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
	} catch {
		return [];
	}
	return names.sort().map((n) => {
		const file = path.join(dir, n);
		let text = '';
		try {
			text = fs.readFileSync(file, 'utf8');
		} catch (e) {
			return { file, json: null, parseError: `cannot read: ${e.message}` };
		}
		const json = safeJson(text, undefined);
		return { file, json, parseError: json === undefined ? 'invalid JSON' : null };
	});
}

/**
 * Load and validate templates.
 * @param {{ committedDir: string, privateDir: string }} dirs
 * @returns {{ byName: Map<string, object>, committedByKind: Map<string, object>, problems: string[], sources: Array<{name: string, kind: string, source: string, file: string}> }}
 */
function loadTemplates(dirs) {
	const problems = [];
	const committed = new Map();
	const privates = new Map();
	const sources = [];
	for (const [source, dir, target] of [
		['committed', dirs.committedDir, committed],
		['private', dirs.privateDir, privates],
	]) {
		for (const { file, json, parseError } of readJsonDir(dir)) {
			const where = `${source} template ${path.basename(file)}`;
			if (parseError) {
				problems.push(`${where}: ${parseError}`);
				continue;
			}
			const errs = templateProblems(json, where);
			if (target.has(json?.name)) errs.push(`${where}: duplicate name "${json.name}" in ${source} templates`);
			if (errs.length) {
				problems.push(...errs);
				continue;
			}
			target.set(json.name, { ...json, source, file });
		}
	}
	// Resolve extends: a template may extend a committed template of the same kind.
	const resolve = (t) => {
		if (!t.extends) return t;
		const base = committed.get(t.extends);
		if (!base) {
			problems.push(`${t.source} template ${path.basename(t.file)}: extends "${t.extends}", which is not a committed template`);
			return null;
		}
		if (base.kind !== t.kind) {
			problems.push(`${t.source} template ${path.basename(t.file)}: extends "${t.extends}" of kind ${base.kind}, but declares kind ${t.kind}`);
			return null;
		}
		const parent = resolve(base) || base;
		return { ...parent, ...t, sections: t.sections ?? parent.sections, extends: t.extends };
	};
	const byName = new Map();
	for (const t of committed.values()) {
		const r = resolve(t);
		if (r) byName.set(r.name, r);
	}
	for (const t of privates.values()) {
		const r = resolve(t);
		if (r) byName.set(r.name, r); // a private template overrides the committed one of the same name
	}
	const committedByKind = new Map();
	for (const t of committed.values()) if (t.name === t.kind) committedByKind.set(t.kind, resolve(t) || t);
	for (const t of byName.values()) sources.push({ name: t.name, kind: t.kind, source: t.source, file: t.file });
	return { byName, committedByKind, problems, sources };
}

/**
 * Pick the template for a kind: a named one (must match the kind), else the one named after
 * the kind (private override first), else the committed default.
 * @param {ReturnType<typeof loadTemplates>} catalog
 * @param {string} kind
 * @param {string} [name]
 * @returns {object|null}
 */
function pickTemplate(catalog, kind, name) {
	if (name) {
		const t = catalog.byName.get(name);
		if (t && t.kind === kind) return t;
	}
	const own = catalog.byName.get(kind);
	if (own && own.kind === kind) return own;
	return catalog.committedByKind.get(kind) || null;
}

/**
 * Load custom shapes (JSON payload templates).
 * @param {{ committedDir: string, privateDir: string }} dirs
 * @returns {{ byName: Map<string, object>, problems: string[] }}
 */
function loadShapes(dirs) {
	const problems = [];
	const byName = new Map();
	for (const [source, dir] of [
		['committed', dirs.committedDir],
		['private', dirs.privateDir],
	]) {
		for (const { file, json, parseError } of readJsonDir(dir)) {
			const name = path.basename(file, '.json');
			const where = `${source} shape ${path.basename(file)}`;
			if (parseError) problems.push(`${where}: ${parseError}`);
			else if (!KEBAB.test(name)) problems.push(`${where}: file names are kebab-case`);
			else if (!json || typeof json !== 'object' || Array.isArray(json)) problems.push(`${where}: must be a JSON object payload template`);
			else byName.set(name, { name, source, file, payload: json });
		}
	}
	return { byName, problems };
}

module.exports = { loadTemplates, pickTemplate, loadShapes };

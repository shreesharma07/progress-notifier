'use strict';

/**
 * Input-file confinement for `send --file` and `--data @file`.
 *
 * A message file may only come from:
 *   (a) <state dir>/messages/  (the place to write message files)
 *   (b) a Claude Code scratchpad: a folder named `scratchpad` under <OS temp>/claude/, or the
 *       folder in PROGRESS_NOTIFIER_SCRATCH_DIR when that is set (then only that folder)
 *   (c) the project's docs/ tree
 * Paths are resolved with fs.realpathSync, so a symlink or junction that leads outside these
 * roots is rejected. Secret-looking names and dot segments are always rejected, as are files
 * over 50 KB. Errors name the rule that failed, never the file's contents.
 *
 * Hook mode never calls this: hooks do not read files named in their payload.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_INPUT_BYTES = 50 * 1024;
const MESSAGES_DIR = 'messages';

/** Name rules, applied to the basename of both the given path and its real path. */
const NAME_RULES = [
	[/^\.env/i, '.env files are never sent'],
	[/\.pem$/i, '*.pem files are never sent'],
	[/\.key$/i, '*.key files are never sent'],
	[/\.p12$/i, '*.p12 files are never sent'],
	[/\.pfx$/i, '*.pfx files are never sent'],
	[/^id_rsa/i, 'id_rsa* files are never sent'],
	[/credentials/i, '*credentials* files are never sent'],
	[/secret/i, '*secret* files are never sent'],
	[/^settings.*\.json$/i, 'settings*.json files are never sent'],
];

const WIN = process.platform === 'win32';

/**
 * Normalise a path for prefix comparison (case-insensitive on Windows).
 * @param {string} p
 * @returns {string}
 */
function norm(p) {
	const r = path.resolve(p);
	return WIN ? r.toLowerCase() : r;
}

/**
 * Real path of a directory, or its resolved path when it does not exist.
 * @param {string} dir
 * @returns {string}
 */
function realDir(dir) {
	try {
		return fs.realpathSync.native(dir);
	} catch {
		return path.resolve(dir);
	}
}

/**
 * The allowed roots, real paths. Creates the messages directory.
 * The temp root is not the whole OS temp dir: it is <tmp>/claude/, and a file under it must
 * sit inside a folder named `scratchpad` (checked in confineInputFile). An explicit
 * scratchDir replaces it with exactly that folder.
 * @param {{ stateDir: string, project: string, tmpDir?: string, scratchDir?: string }} opts
 * @returns {Array<{ name: string, dir: string }>}
 */
function allowedRoots({ stateDir, project, tmpDir, scratchDir }) {
	const messages = path.join(stateDir, MESSAGES_DIR);
	try {
		fs.mkdirSync(messages, { recursive: true });
	} catch {
		/* reported later as "outside the allowed folders" */
	}
	return [
		{ name: 'messages', dir: realDir(messages) },
		scratchDir ? { name: 'scratch', dir: realDir(scratchDir) } : { name: 'temp', dir: realDir(path.join(tmpDir || os.tmpdir(), 'claude')) },
		{ name: 'docs', dir: realDir(path.join(project, 'docs')) },
	];
}

/**
 * The root that contains a real path, with the part below it.
 * @param {string} real
 * @param {Array<{ name: string, dir: string }>} roots
 * @returns {{ name: string, rest: string }|null}
 */
function rootOf(real, roots) {
	const r = norm(real);
	for (const root of roots) {
		const d = norm(root.dir);
		if (r.startsWith(d + path.sep)) return { name: root.name, rest: path.resolve(real).slice(root.dir.length + 1) };
	}
	return null;
}

/**
 * Check one input file against the confinement rules.
 * @param {string} given the path as given on the command line
 * @param {{ stateDir: string, project: string, cwd?: string, tmpDir?: string }} opts
 * @returns {{ file: string|null, error: string|null }}
 */
function confineInputFile(given, opts) {
	const resolved = path.resolve(opts.cwd || process.cwd(), String(given));
	for (const [re, why] of NAME_RULES) {
		if (re.test(path.basename(resolved))) return { file: null, error: `rejected: ${why}` };
	}
	let real;
	try {
		real = fs.realpathSync.native(resolved);
	} catch {
		return { file: null, error: 'rejected: file not found' };
	}
	for (const [re, why] of NAME_RULES) {
		if (re.test(path.basename(real))) return { file: null, error: `rejected: ${why} (the path is a link to one)` };
	}
	const root = rootOf(real, allowedRoots(opts));
	if (!root) {
		return {
			file: null,
			error: 'rejected: files must be inside .claude/.progress-notifier/messages/, a Claude scratchpad folder or docs/; links leading outside them do not count',
		};
	}
	if (root.name === 'temp' && !root.rest.split(/[\\/]/).slice(0, -1).includes('scratchpad')) {
		return { file: null, error: 'rejected: in the temp dir only files inside a Claude scratchpad folder (<tmp>/claude/.../scratchpad/) are accepted' };
	}
	if (root.rest.split(/[\\/]/).some((seg) => seg.startsWith('.'))) {
		return { file: null, error: 'rejected: a folder or file name starting with "." is never sent' };
	}
	let st;
	try {
		st = fs.statSync(real);
	} catch {
		return { file: null, error: 'rejected: file not found' };
	}
	if (!st.isFile()) return { file: null, error: 'rejected: not a regular file' };
	if (st.size > MAX_INPUT_BYTES) return { file: null, error: `rejected: the file is ${st.size} bytes; the limit is ${MAX_INPUT_BYTES} (50 KB)` };
	try {
		fs.accessSync(real, fs.constants.R_OK);
	} catch {
		return { file: null, error: 'rejected: the file is not readable' };
	}
	return { file: real, error: null };
}

module.exports = { confineInputFile, allowedRoots, MAX_INPUT_BYTES, MESSAGES_DIR, NAME_RULES };

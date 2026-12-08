'use strict';

/**
 * Where things live: the project directory, the main checkout (for worktrees), the
 * live settings file, and the runtime state directory.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SKILL_DIR = path.resolve(__dirname, '..');

let gitBinary;

/**
 * Absolute path of the git executable, found on PATH only. A bare `git` would also be looked
 * up in the working directory on Windows, so a `git.exe` planted in a repository the hook runs
 * in could execute. Relative PATH entries and `.` are skipped for the same reason.
 * PROGRESS_NOTIFIER_GIT (an absolute path) overrides the search.
 * @param {object} [env]
 * @param {{ noCache?: boolean }} [opts] noCache searches again without touching the cache (tests)
 * @returns {string|null}
 */
function findGit(env = process.env, opts = {}) {
	if (!opts.noCache && gitBinary !== undefined) return gitBinary;
	const found = searchGit(env);
	if (!opts.noCache) gitBinary = found;
	return found;
}

/**
 * The search behind findGit, without the cache.
 * @param {object} env
 * @returns {string|null}
 */
function searchGit(env) {
	const override = env.PROGRESS_NOTIFIER_GIT;
	if (override && path.isAbsolute(override) && isFile(override)) return override;
	const isWin = process.platform === 'win32';
	const exts = isWin ? String(env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean).map((e) => e.toLowerCase()) : [''];
	for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
		if (!dir || !path.isAbsolute(dir)) continue;
		for (const ext of isWin ? ['.exe', ...exts.filter((e) => e !== '.exe')] : exts) {
			const candidate = path.join(dir, `git${ext}`);
			if (isFile(candidate)) return candidate;
		}
	}
	return null;
}

/**
 * @param {string} p
 * @returns {boolean}
 */
function isFile(p) {
	try {
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
}

/**
 * Run git and return trimmed stdout, or null on any failure (including git not being found).
 * fsmonitor is switched off so a repository's own config cannot start a command through it.
 * @param {string[]} args
 * @param {string} cwd
 * @returns {string|null}
 */
function git(args, cwd) {
	const bin = findGit();
	if (!bin) return null;
	try {
		return execFileSync(bin, ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true, shell: false }).trim();
	} catch {
		return null;
	}
}

/**
 * The project directory of the session: CLAUDE_PROJECT_DIR, else the git top level of cwd,
 * else the repository that holds this skill.
 * @param {object} [env]
 * @param {string} [cwd]
 * @returns {string}
 */
function projectDir(env = process.env, cwd = process.cwd()) {
	if (env.PROGRESS_NOTIFIER_PROJECT_DIR) return path.resolve(env.PROGRESS_NOTIFIER_PROJECT_DIR);
	if (env.CLAUDE_PROJECT_DIR) return path.resolve(env.CLAUDE_PROJECT_DIR);
	const top = git(['rev-parse', '--show-toplevel'], cwd);
	if (top) return path.resolve(top);
	return path.resolve(SKILL_DIR, '..', '..', '..');
}

/**
 * The main checkout for a project directory. In a worktree this is the directory that owns
 * the shared git dir; otherwise it is the project directory itself.
 * @param {string} dir
 * @returns {string}
 */
function mainCheckout(dir) {
	const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir);
	if (!common) return dir;
	const resolved = path.resolve(dir, common);
	if (path.basename(resolved) === '.git') return path.dirname(resolved);
	return dir;
}

/**
 * Resolve every path the notifier needs.
 * @param {object} [env]
 * @param {string} [cwd]
 * @returns {{ project: string, main: string, settingsFile: string|null, projectFile: string|null, stateDir: string, skillDir: string }}
 */
function resolvePaths(env = process.env, cwd = process.cwd()) {
	const project = projectDir(env, cwd);
	const main = mainCheckout(project);
	const candidates = [path.join(project, '.claude', 'settings.local.json'), path.join(main, '.claude', 'settings.local.json')];
	const settingsFile = candidates.find((f) => fs.existsSync(f)) || null;
	const projectCandidates = [path.join(project, '.claude', 'progress-notifier.json'), path.join(main, '.claude', 'progress-notifier.json')];
	const projectFile = projectCandidates.find((f) => fs.existsSync(f)) || null;
	const stateDir = env.PROGRESS_NOTIFIER_STATE_DIR ? path.resolve(env.PROGRESS_NOTIFIER_STATE_DIR) : path.join(main, '.claude', '.progress-notifier');
	return { project, main, settingsFile, projectFile, stateDir, skillDir: SKILL_DIR };
}

/**
 * Current branch for a directory, or null.
 * @param {string} dir
 * @returns {string|null}
 */
function currentBranch(dir) {
	return git(['rev-parse', '--abbrev-ref', 'HEAD'], dir);
}

module.exports = { resolvePaths, currentBranch, SKILL_DIR, git, findGit };

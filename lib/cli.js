'use strict';

/**
 * Command implementations. `main(argv, io)` returns an exit code: 0 success, 1 runtime
 * failure (send failed, invalid config), 2 usage or validation error. Hook mode always 0.
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolvePaths, currentBranch, git } = require('./paths');
const { createLogger } = require('./log');
const { loadConfig, maskedConfig } = require('./config');
const { loadTemplates, loadShapes } = require('./catalog');
const { parseArgs, usage, COMMANDS } = require('./args');
const { KINDS, FILE_KINDS, INTERNAL_KINDS, resolveKind, validateData } = require('./kinds');
const { validatePeriod, validateFor, shapeProblems, DETAILS, parseStrictDuration, cronProblem } = require('./validate');
const { fromHook } = require('./events');
const dispatch = require('./dispatch');
const state = require('./state');
const { runWorker } = require('./worker');
const { maskUrl } = require('./redact');
const { safeJson, formatDuration } = require('./util');
const { confineInputFile, MAX_INPUT_BYTES } = require('./files');


/**
 * Load everything a command needs.
 * @param {{ env?: object, cwd?: string, dryRun?: boolean, fetchImpl?: typeof fetch, now?: () => Date, noSpawn?: boolean, sleepImpl?: Function }} [opts]
 * @returns {object} ctx
 */
function buildContext(opts = {}) {
	const env = opts.env || process.env;
	const paths = resolvePaths(env, opts.cwd || process.cwd());
	const templates = loadTemplates({ committedDir: path.join(paths.skillDir, 'templates'), privateDir: path.join(paths.stateDir, 'templates') });
	const shapes = loadShapes({ committedDir: path.join(paths.skillDir, 'shapes'), privateDir: path.join(paths.stateDir, 'shapes') });
	const loaded = loadConfig({ settingsFile: paths.settingsFile, projectFile: paths.projectFile, customShapes: [...shapes.byName.keys()], templateNames: [...templates.byName.keys()] });
	const log = createLogger(paths.stateDir, loaded.literals);
	const developer = loaded.config.developer || git(['config', 'user.name'], paths.project) || '';
	return {
		env,
		paths,
		stateDir: paths.stateDir,
		config: loaded.config,
		configProblems: loaded.problems,
		configSource: loaded.source,
		literals: loaded.literals,
		redactPatterns: loaded.redactPatterns,
		projectSource: loaded.projectSource,
		catalog: templates,
		shapes,
		log,
		meta: { developer, repo: path.basename(paths.main), branch: currentBranch(opts.cwd || paths.project) || '' },
		dryRun: Boolean(opts.dryRun),
		fetchImpl: opts.fetchImpl,
		now: opts.now,
		noSpawn: opts.noSpawn,
		sleepImpl: opts.sleepImpl,
		tickMs: Number(env.PROGRESS_NOTIFIER_TICK_MS) || 30000,
		sessionId: env.CLAUDE_CODE_SESSION_ID || null,
		cwd: opts.cwd || process.cwd(),
	};
}

/**
 * Validate the shared flags (-p, --on, -d, -t, -w, --for) and convert them.
 * @param {object} flags
 * @param {object} ctx
 * @returns {{ errors: string[], values: object }}
 */
function validateCommonFlags(flags, ctx) {
	const errors = [];
	const values = {};
	if (flags.period !== undefined) {
		const r = validatePeriod(flags.period);
		errors.push(...r.errors);
		values.period = r.period;
	}
	if (flags.on !== undefined) {
		const kinds = [];
		for (const raw of String(flags.on).split(',').map((s) => s.trim()).filter(Boolean)) {
			const k = resolveKind(raw);
			if (!k || INTERNAL_KINDS.includes(k)) errors.push(`--on "${raw}": not a kind; valid kinds: ${KINDS.filter((x) => !INTERNAL_KINDS.includes(x)).join(', ')} (short names: agent, question, needs, turn, task, created, tracker, plan, phase, summary)`);
			else if (!kinds.includes(k)) kinds.push(k);
		}
		if (!kinds.length && !errors.length) errors.push('--on needs at least one kind');
		values.on = kinds;
	}
	if (flags.detail !== undefined) {
		if (!DETAILS.includes(flags.detail)) errors.push(`--detail "${flags.detail}": use ${DETAILS.join(' or ')}`);
		values.detail = flags.detail;
	}
	if (flags.shape !== undefined) {
		errors.push(...shapeProblems(flags.shape, [...ctx.shapes.byName.keys()], '--style'));
		values.shape = flags.shape;
	}
	if (flags.webhook !== undefined) {
		if (!ctx.config.webhooks[flags.webhook]) errors.push(`--webhook "${flags.webhook}": no valid webhook by that name; defined: ${Object.keys(ctx.config.webhooks).join(', ') || '(none)'}`);
		values.webhook = flags.webhook;
	}
	if (flags.for !== undefined) {
		const r = validateFor(flags.for);
		errors.push(...r.errors);
		values.forMs = r.ms;
	}
	return { errors, values };
}

/**
 * Print a result list from deliver().
 * @param {object[]} results
 * @param {(s: string) => void} out
 * @returns {boolean} all ok
 */
function printResults(results, out) {
	let ok = true;
	for (const r of results || []) {
		if (r.dryRun) {
			out(`[dry-run] ${r.webhook} -> ${r.dryRun.url} (template ${r.dryRun.template}, ${r.dryRun.shape}, ${r.dryRun.detail})`);
			out(JSON.stringify(r.dryRun.payloads, null, 2));
		} else out(`${r.ok ? 'sent' : 'FAILED'} ${r.webhook}: HTTP ${r.statuses.join(', ') || '-'}`);
		for (const p of r.problems || []) out(`  ! ${p}`);
		if (!r.ok) ok = false;
	}
	return ok;
}

/**
 * Read a --data value: inline JSON, or @path to a JSON file inside the allowed folders.
 * @param {string} raw
 * @param {string[]} errors
 * @param {object} ctx
 * @returns {unknown}
 */
function readDataArg(raw, errors, ctx) {
	let text = String(raw);
	if (text.startsWith('@')) {
		const r = checkInputFile(text.slice(1), ctx);
		if (r.error) {
			errors.push(`--data @file ${r.error}`);
			return undefined;
		}
		text = fs.readFileSync(r.file, 'utf8');
	}
	const data = safeJson(text, undefined);
	if (data === undefined) errors.push('--data is not valid JSON');
	return data;
}

/**
 * Confine an input file (see lib/files.js).
 * @param {string} given
 * @param {object} ctx
 * @returns {{ file: string|null, error: string|null }}
 */
function checkInputFile(given, ctx) {
	return confineInputFile(given, { stateDir: ctx.stateDir, project: ctx.paths.project, cwd: ctx.cwd, scratchDir: ctx.env.PROGRESS_NOTIFIER_SCRATCH_DIR || undefined });
}

/**
 * Read stdin fully, with a timeout.
 * @param {NodeJS.ReadStream} stdin
 * @param {number} ms
 * @returns {Promise<string>}
 */
function readStdin(stdin, ms = 3000) {
	return new Promise((resolve) => {
		let buf = '';
		const done = () => resolve(buf);
		const t = setTimeout(done, ms);
		stdin.setEncoding('utf8');
		stdin.on('data', (c) => {
			buf += c;
		});
		stdin.on('end', () => {
			clearTimeout(t);
			done();
		});
		stdin.on('error', () => {
			clearTimeout(t);
			done();
		});
	});
}

/**
 * Hook mode: never throws, always exits 0, only logs.
 * @param {object} io
 * @returns {Promise<number>}
 */
async function runHook(io) {
	let ctx;
	try {
		if (String(io.env.PROGRESS_NOTIFIER || '').toLowerCase() === 'off') return 0;
		const raw = io.stdinText !== undefined ? io.stdinText : await readStdin(io.stdin);
		const payload = safeJson(raw, null);
		if (!payload) return 0;
		ctx = buildContext({ env: io.env, cwd: payload.cwd || io.cwd, fetchImpl: io.fetchImpl, now: io.now, noSpawn: io.noSpawn, sleepImpl: io.sleepImpl });
		if (!ctx.config.enabled || !Object.keys(ctx.config.webhooks).length) return 0;
		for (const p of ctx.configProblems) ctx.log.error(`config: ${p}`);
		for (const p of ctx.catalog.problems) ctx.log.error(`template skipped: ${p}`);
		const ev = fromHook(payload, ctx.config);
		if (!ev) return 0;
		if (ev.sessionEnd) {
			const arming = state.activeArming(ctx.stateDir, ev.sessionId);
			if (arming && arming.sid !== state.CHECKOUT_SID) {
				await dispatch.flushSession(ctx, arming.sid);
				state.disarm(ctx.stateDir, arming.sid);
				ctx.log.info(`session ${String(arming.sid).slice(0, 8)} ended: flushed and disarmed`);
			}
			return 0;
		}
		const r = await dispatch.handleEvent(ev, ctx, { requireArmed: true });
		if (r.action !== 'skip') ctx.log.info(`hook ${payload.hook_event_name} -> ${ev.kind}: ${r.action}`);
	} catch (e) {
		try {
			if (ctx) ctx.log.error(`hook failed: ${e && e.stack ? e.stack : e}`);
		} catch {
			// nothing else to do
		}
	}
	return 0;
}

/**
 * Validate a command's arguments beyond parsing. Returns every problem plus the prepared
 * values the command runs with.
 * @param {string} command
 * @param {string[]} positionals
 * @param {object} flags
 * @param {object} ctx
 * @returns {{ errors: string[], prep: object }}
 */
function prepareCommand(command, positionals, flags, ctx) {
	const errors = [];
	const prep = {};
	const needsWebhook = () => {
		if (!Object.keys(ctx.config.webhooks).length) errors.push('no valid webhook is configured; see progress-notifier config');
	};
	if (command === 'arm' || command === 'test' || command === 'send') {
		const common = validateCommonFlags(flags, ctx);
		errors.push(...common.errors);
		prep.values = common.values;
		needsWebhook();
	}
	if (command === 'send') {
		const kind = positionals[0];
		prep.kind = kind;
		if (kind !== undefined && !KINDS.includes(kind)) errors.push(`unknown kind "${kind}"; valid kinds: ${KINDS.join(', ')}`);
		else if (INTERNAL_KINDS.includes(kind)) errors.push(`${kind} is produced by the notifier itself; use progress-notifier flush`);
		const hasData = flags.data !== undefined;
		const hasFile = flags.file !== undefined;
		if (hasData === hasFile) errors.push('give exactly one of --data or --file');
		if (flags.now && flags.digest) errors.push('give at most one of --now or --digest');
		if (hasFile) {
			if (KINDS.includes(kind) && !FILE_KINDS.includes(kind)) errors.push(`--file is accepted for ${FILE_KINDS.join(', ')} only; use --data for ${kind}`);
			const r = checkInputFile(String(flags.file), ctx);
			if (r.error) errors.push(`--file ${r.error}`);
			else {
				const markdown = fs.readFileSync(r.file, 'utf8');
				const heading = markdown.split('\n').find((l) => /^#+\s/.test(l));
				prep.data = { markdown, __file: true, title: heading ? heading.replace(/^#+\s*/, '').trim() : undefined };
			}
		}
		if (hasData) {
			prep.data = readDataArg(flags.data, errors, ctx);
			if (prep.data !== undefined && KINDS.includes(kind)) errors.push(...validateData(kind, prep.data));
		}
		prep.forced = flags.now ? 'now' : flags.digest ? 'digest' : undefined;
	}
	if (command === 'schedule') {
		const sub = positionals[0];
		prep.sub = sub;
		if (sub && sub !== 'off' && sub !== 'status') errors.push(`schedule takes off or status, not "${sub}"`);
		const given = [sub, flags.every, flags.cron].filter((x) => x !== undefined);
		if (given.length !== 1) errors.push('give exactly one of --every, --cron, off or status');
		if (flags.every !== undefined) {
			const r = validatePeriod(flags.every);
			errors.push(...r.errors.map((e) => e.replace('--period', '--every')));
			prep.period = r.period;
		}
		if (flags.cron !== undefined) {
			const p = cronProblem(String(flags.cron));
			if (p) errors.push(`--cron: ${p}`);
			else prep.period = { cron: String(flags.cron) };
		}
	}
	return { errors, prep };
}

/**
 * Main entry.
 * @param {string[]} argv arguments after the script
 * @param {{ env?: object, cwd?: string, stdin?: NodeJS.ReadStream, stdinText?: string, out?: (s: string) => void, err?: (s: string) => void, fetchImpl?: typeof fetch, now?: () => Date, noSpawn?: boolean, sleepImpl?: Function }} [io]
 * @returns {Promise<number>}
 */
async function main(argv, io = {}) {
	const env = io.env || process.env;
	const out = io.out || ((s) => process.stdout.write(`${s}\n`));
	const err = io.err || ((s) => process.stderr.write(`${s}\n`));
	const parsed = parseArgs(argv);
	const known = Boolean(COMMANDS[parsed.command]);
	const fail = (errors, cmd) => {
		for (const e of errors) err(`error: ${e}`);
		err('');
		err(usage(cmd));
		return 2;
	};
	if (parsed.command === 'hook' && !parsed.errors.length) return runHook({ ...io, env, cwd: io.cwd || process.cwd(), stdin: io.stdin || process.stdin });
	if (!known || parsed.command === 'help' || parsed.command === 'hook' || parsed.command === 'worker') {
		if (parsed.errors.length) return fail(parsed.errors, known ? parsed.command : undefined);
	}
	const { command, positionals, flags } = parsed;
	if (command === 'help') {
		const target = positionals[0];
		if (target && !COMMANDS[target]) return fail([`unknown command "${target}"`]);
		out(usage(target));
		return 0;
	}
	if (String(env.PROGRESS_NOTIFIER || '').toLowerCase() === 'off' && !['config', 'status', 'templates'].includes(command)) {
		err('progress-notifier is switched off (PROGRESS_NOTIFIER=off)');
		return 1;
	}
	const ctx = buildContext({ env, cwd: io.cwd, dryRun: Boolean(flags.dryRun), fetchImpl: io.fetchImpl, now: io.now, noSpawn: io.noSpawn, sleepImpl: io.sleepImpl });
	const sid = ctx.sessionId;
	const { errors: semantic, prep } = prepareCommand(command, positionals, flags, ctx);
	const allErrors = parsed.errors.concat(semantic);
	if (allErrors.length) return fail(allErrors, command);

	switch (command) {
		case 'worker': {
			await runWorker(ctx);
			return 0;
		}
		case 'config': {
			out(`settings file: ${ctx.paths.settingsFile || '(none found)'}`);
			out(`config source: ${ctx.configSource}`);
			out(`project file: ${ctx.projectSource || '(none)'}`);
			out(`state dir: ${ctx.stateDir}`);
			out(JSON.stringify(maskedConfig(ctx.config), null, 2));
			const problems = ctx.configProblems.concat(ctx.shapes.problems);
			if (problems.length) {
				out(`\n${problems.length} problem(s):`);
				for (const p of problems) out(`  - ${p}`);
				return 1;
			}
			out('\nno problems found');
			return 0;
		}
		case 'templates': {
			for (const t of ctx.catalog.sources.sort((a, b) => a.name.localeCompare(b.name))) out(`${t.name.padEnd(18)} kind ${t.kind.padEnd(15)} ${t.source.padEnd(9)} ${path.relative(ctx.paths.project, t.file)}`);
			for (const s of ctx.shapes.byName.values()) out(`shape custom:${s.name.padEnd(11)} ${s.source.padEnd(9)} ${path.relative(ctx.paths.project, s.file)}`);
			const problems = ctx.catalog.problems.concat(ctx.shapes.problems);
			if (problems.length) {
				out(`\n${problems.length} problem(s):`);
				for (const p of problems) out(`  - ${p}`);
				return 1;
			}
			out('\nall templates and shapes are valid');
			return 0;
		}
		case 'status': {
			const arming = state.activeArming(ctx.stateDir, sid);
			const worker = state.workerStatus(ctx.stateDir, Math.max(120000, ctx.tickMs * 4));
			out(`session: ${sid || '(no CLAUDE_CODE_SESSION_ID; checkout level)'}`);
			if (arming) {
				out(`armed: yes (${arming.sid === state.CHECKOUT_SID ? 'checkout level' : 'this session'}) until ${arming.armedUntil}`);
				out(`overrides: ${JSON.stringify(arming.overrides)}`);
				const ds = state.readDigestState(ctx.stateDir, arming.sid);
				out(`queued for digest: ${state.queueSize(ctx.stateDir, arming.sid)}${ds.nextAt ? `, next digest ${ds.nextAt}` : ''}`);
			} else out('armed: no (hooks send nothing for this session)');
			out(`worker: ${worker.alive ? `running, pid ${worker.record.pid}, heartbeat ${worker.record.heartbeat}` : worker.record ? `stale record for pid ${worker.record.pid}` : 'not running'}`);
			out(`config source: ${ctx.configSource}; enabled: ${ctx.config.enabled}`);
			for (const [n, w] of Object.entries(ctx.config.webhooks)) out(`webhook ${n}${n === ctx.config.defaultWebhook ? ' (default)' : ''}: ${w.label || n}, ${w.provider || 'discord'}, ${maskUrl(w.url)}`);
			if (ctx.configProblems.length) out(`config problems: ${ctx.configProblems.length} (run progress-notifier config)`);
			return 0;
		}
		case 'off': {
			const arming = state.activeArming(ctx.stateDir, sid);
			if (!arming) {
				out('not armed; nothing to do');
				return 0;
			}
			state.disarm(ctx.stateDir, arming.sid);
			out(`disarmed (${arming.sid === state.CHECKOUT_SID ? 'checkout level' : 'this session'}); any queued events go out once with the next worker tick`);
			return 0;
		}
		case 'arm': {
			const values = prep.values;
			const forMs = values.forMs || parseStrictDuration(ctx.config.arming?.defaultFor) || 12 * 36e5;
			const overrides = {};
			for (const k of ['period', 'on', 'detail', 'shape', 'webhook']) if (values[k] !== undefined) overrides[k] = values[k];
			if (ctx.dryRun) out(`[dry-run] would arm ${sid ? `session ${sid}` : 'the checkout'} for ${formatDuration(forMs)} with ${JSON.stringify(overrides)}`);
			else {
				const rec = state.arm(ctx.stateDir, sid, overrides, forMs);
				state.writeDigestState(ctx.stateDir, rec.sid, {});
				out(`armed ${rec.sid === state.CHECKOUT_SID ? 'at checkout level (no CLAUDE_CODE_SESSION_ID)' : `session ${rec.sid}`} until ${rec.armedUntil}`);
				dispatch.ensureWorker(ctx);
			}
			if (flags.noTest) return 0;
			const d = ctx.config.digest || {};
			const settings = {
				webhook: values.webhook || ctx.config.defaultWebhook,
				digest: values.period ? (values.period.every ? `every ${values.period.every}` : `cron ${values.period.cron}`) : d.cron ? `cron ${d.cron}` : `every ${d.every}`,
				on: (values.on || ['all kinds']).join(', '),
				detail: values.detail || 'per webhook',
				shape: values.shape || 'per webhook',
				'armed for': formatDuration(forMs),
			};
			const r = await dispatch.handleEvent({ kind: 'test', data: { settings }, sessionId: sid }, ctx, { forced: 'now', flags: values });
			return printResults(r.results, out) ? 0 : 1;
		}
		case 'test': {
			const settings = { webhook: prep.values.webhook || ctx.config.defaultWebhook, 'config source': ctx.configSource, developer: ctx.meta.developer };
			const r = await dispatch.handleEvent({ kind: 'test', data: { settings }, sessionId: sid }, ctx, { forced: 'now', flags: prep.values });
			if (r.action === 'skip') {
				err(`not sent: ${r.reason}`);
				return 1;
			}
			return printResults(r.results, out) ? 0 : 1;
		}
		case 'send': {
			const r = await dispatch.handleEvent({ kind: prep.kind, data: prep.data, sessionId: sid }, ctx, { forced: prep.forced, flags: prep.values });
			if (r.action === 'skip') {
				err(`not sent: ${r.reason}`);
				return 1;
			}
			if (r.action === 'digest') {
				out(ctx.dryRun ? '[dry-run] would queue for the digest' : 'queued for the digest');
				return 0;
			}
			return printResults(r.results, out) ? 0 : 1;
		}
		case 'flush': {
			const arming = state.activeArming(ctx.stateDir, sid);
			const target = arming ? arming.sid : sid || state.CHECKOUT_SID;
			const r = await dispatch.flushSession(ctx, target);
			if (!r.count) {
				out('queue is empty; nothing to send');
				return 0;
			}
			out(`${ctx.dryRun ? '[dry-run] digest of' : 'flushed'} ${r.count} event(s)`);
			return printResults(r.results, out) ? 0 : 1;
		}
		case 'schedule': {
			const arming = state.activeArming(ctx.stateDir, sid);
			if (prep.sub === 'status') {
				if (!arming) out('not armed');
				else {
					const ds = state.readDigestState(ctx.stateDir, arming.sid);
					const p = arming.overrides.period || (ctx.config.digest?.cron ? { cron: ctx.config.digest.cron } : { every: ctx.config.digest?.every });
					out(`digest: ${arming.overrides.digestOff ? 'off' : p.cron ? `cron ${p.cron}` : `every ${p.every}`}${ds.nextAt ? `, next ${ds.nextAt}` : ''}`);
				}
				return 0;
			}
			if (!arming) {
				err('not armed; run progress-notifier arm first');
				return 1;
			}
			if (prep.sub === 'off') {
				const on = (arming.overrides.on || KINDS.filter((k) => !INTERNAL_KINDS.includes(k))).filter((k) => !['turn-complete', 'task-done', 'task-created'].includes(k));
				state.updateOverrides(ctx.stateDir, arming.sid, { on, digestOff: true });
				out('digest off: the digest-only kinds (turn-complete, task-done, task-created) are disabled; immediate kinds still send');
				return 0;
			}
			state.updateOverrides(ctx.stateDir, arming.sid, { period: prep.period, digestOff: false });
			state.writeDigestState(ctx.stateDir, arming.sid, {});
			out(`digest schedule set to ${prep.period.cron ? `cron ${prep.period.cron}` : `every ${prep.period.every}`}`);
			dispatch.ensureWorker(ctx);
			return 0;
		}
		default:
			return fail([`unknown command "${command}"`]);
	}
}

module.exports = { main, buildContext, validateCommonFlags, prepareCommand, runHook };

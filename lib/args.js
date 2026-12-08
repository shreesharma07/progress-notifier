'use strict';

/**
 * Strict argument parsing for the CLI. Every command declares its flags; unknown commands
 * and flags are errors, and all problems are collected before reporting.
 */

/** Flag specs per command. `type`: 'value' takes a value, 'bool' does not. */
const COMMON_SHAPE = { '--style': { type: 'value', key: 'shape' }, '--template': { type: 'value', key: 'shape' }, '-t': { type: 'value', key: 'shape' } };
const COMMON_HOOK = { '--webhook': { type: 'value', key: 'webhook' }, '-w': { type: 'value', key: 'webhook' } };
const COMMON_DETAIL = { '--detail': { type: 'value', key: 'detail' }, '-d': { type: 'value', key: 'detail' } };

const COMMANDS = Object.freeze({
	help: { positional: [0, 1], flags: {}, usage: 'progress-notifier help [command]', about: 'Print usage for every command, or for one.' },
	hook: { positional: [0, 0], flags: {}, usage: 'progress-notifier hook  < hook-json', about: 'Read a Claude Code hook payload on stdin. Used by .claude/settings.json only; always exits 0.' },
	arm: {
		positional: [0, 0],
		flags: { '--period': { type: 'value', key: 'period' }, '-p': { type: 'value', key: 'period' }, '--on': { type: 'value', key: 'on' }, '--for': { type: 'value', key: 'for' }, '--no-test': { type: 'bool', key: 'noTest' }, '--dry-run': { type: 'bool', key: 'dryRun' }, ...COMMON_DETAIL, ...COMMON_SHAPE, ...COMMON_HOOK },
		usage: 'progress-notifier arm [-p 15m|cron:"<expr>"] [--on kinds] [-d summary|details] [-t markdown|embed|slack|custom:<shape>] [-w <webhook>] [--for 12h] [--no-test] [--dry-run]',
		about: 'Arm this session: hooks start sending. Sends a test message confirming the settings unless --no-test.',
	},
	off: { positional: [0, 0], flags: {}, usage: 'progress-notifier off', about: 'Disarm this session. Queued digest events are sent by the worker once.' },
	send: {
		positional: [1, 1],
		flags: { '--data': { type: 'value', key: 'data' }, '--file': { type: 'value', key: 'file' }, '--now': { type: 'bool', key: 'now' }, '--digest': { type: 'bool', key: 'digest' }, '--dry-run': { type: 'bool', key: 'dryRun' }, ...COMMON_DETAIL, ...COMMON_SHAPE, ...COMMON_HOOK },
		usage: 'progress-notifier send <kind> (--data <json>|--data @file.json | --file msg.md) [-w <webhook>] [-t <shape>] [-d summary|details] [--now|--digest] [--dry-run]',
		about: 'Send one message of a kind. --file is accepted for custom, phase-report and run-summary only.',
	},
	test: { positional: [0, 0], flags: { '--dry-run': { type: 'bool', key: 'dryRun' }, ...COMMON_SHAPE, ...COMMON_HOOK }, usage: 'progress-notifier test [-w <webhook>] [-t <shape>] [--dry-run]', about: 'Send the test message.' },
	schedule: {
		positional: [0, 1],
		flags: { '--every': { type: 'value', key: 'every' }, '--cron': { type: 'value', key: 'cron' } },
		usage: 'progress-notifier schedule (--every 15m | --cron "<expr>" | off | status)',
		about: "Change this session's digest schedule, turn the digest off, or show it.",
	},
	flush: { positional: [0, 0], flags: { '--dry-run': { type: 'bool', key: 'dryRun' } }, usage: 'progress-notifier flush [--dry-run]', about: "Post this session's digest now." },
	config: { positional: [0, 0], flags: {}, usage: 'progress-notifier config', about: 'Print the resolved configuration with webhook URLs masked, and every problem found.' },
	templates: { positional: [0, 0], flags: {}, usage: 'progress-notifier templates', about: 'List templates and shapes with their source, and report every invalid one.' },
	status: { positional: [0, 0], flags: {}, usage: 'progress-notifier status', about: 'Show arming, queue size, worker and webhooks for this session.' },
	worker: { positional: [0, 0], flags: {}, usage: 'progress-notifier worker', about: 'Internal: the detached digest worker.', hidden: true },
});

/**
 * Parse argv (without node and script) into a command, positionals and flags.
 * @param {string[]} argv
 * @returns {{ command: string|null, positionals: string[], flags: Record<string, string|boolean>, errors: string[] }}
 */
function parseArgs(argv) {
	const errors = [];
	const [command, ...rest] = argv;
	if (!command) return { command: null, positionals: [], flags: {}, errors: ['no command given'] };
	const spec = COMMANDS[command];
	if (!spec) return { command, positionals: [], flags: {}, errors: [`unknown command "${command}"; commands: ${Object.keys(COMMANDS).filter((c) => !COMMANDS[c].hidden).join(', ')}`] };
	const positionals = [];
	const flags = {};
	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i];
		if (arg.startsWith('-') && arg !== '-') {
			const eq = arg.indexOf('=');
			const name = eq > 0 && arg.startsWith('--') ? arg.slice(0, eq) : arg;
			const f = spec.flags[name];
			if (!f) {
				errors.push(`unknown flag "${name}" for ${command}`);
				continue;
			}
			if (f.type === 'bool') {
				if (eq > 0) errors.push(`flag ${name} takes no value`);
				flags[f.key] = true;
				continue;
			}
			let value;
			if (eq > 0) value = arg.slice(eq + 1);
			else {
				value = rest[i + 1];
				if (value === undefined || (value.startsWith('-') && value.length > 1 && !/^-\d/.test(value))) {
					errors.push(`flag ${name} needs a value`);
					continue;
				}
				i += 1;
			}
			if (flags[f.key] !== undefined) errors.push(`flag ${name} given more than once`);
			flags[f.key] = value;
		} else positionals.push(arg);
	}
	const [min, max] = spec.positional;
	if (positionals.length < min) errors.push(`${command} needs ${min} argument(s)`);
	if (positionals.length > max) errors.push(`${command} takes at most ${max} argument(s); got ${positionals.join(' ')}`);
	return { command, positionals, flags, errors };
}

/**
 * Usage text for one command or all.
 * @param {string} [command]
 * @returns {string}
 */
function usage(command) {
	if (command && COMMANDS[command]) return `${COMMANDS[command].usage}\n  ${COMMANDS[command].about}`;
	const lines = ['Usage: node .claude/skills/progress-notifier/bin/progress-notifier.js <command> [flags]   (or a package.json script alias, e.g. npm run -s progress-notifier -- <command>)', ''];
	for (const [name, s] of Object.entries(COMMANDS)) if (!s.hidden) lines.push(`  ${s.usage}`, `      ${s.about}`);
	return lines.join('\n');
}

module.exports = { COMMANDS, parseArgs, usage };

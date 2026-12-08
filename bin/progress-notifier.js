#!/usr/bin/env node
'use strict';

/**
 * progress-notifier CLI and Claude Code hook entry point.
 * Run `node .claude/skills/progress-notifier/bin/progress-notifier.js help` for usage.
 */

const { main } = require('../lib/cli');

main(process.argv.slice(2)).then(
	(code) => {
		process.exitCode = code;
	},
	(e) => {
		// Hook mode never reaches here (it catches everything); a CLI bug exits 1.
		process.stderr.write(`progress-notifier: unexpected error: ${e && e.message ? e.message : e}\n`);
		process.exitCode = process.argv[2] === 'hook' ? 0 : 1;
	},
);

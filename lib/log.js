'use strict';

/**
 * Append-only log in the state directory. Every line is redacted. Never throws.
 */

const fs = require('node:fs');
const path = require('node:path');
const { redactText } = require('./redact');

const MAX_BYTES = 1024 * 1024;

/**
 * Create a logger bound to a state directory.
 * @param {string} stateDir
 * @param {string[]} [literals] secrets to scrub (configured webhook URLs)
 * @returns {{ info: (msg: string) => void, error: (msg: string) => void, file: string }}
 */
function createLogger(stateDir, literals = []) {
	const file = path.join(stateDir, 'progress-notifier.log');
	const write = (level, msg) => {
		try {
			fs.mkdirSync(stateDir, { recursive: true });
			try {
				if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
			} catch {
				// no log yet
			}
			fs.appendFileSync(file, `${new Date().toISOString()} ${level} [${process.pid}] ${redactText(String(msg), literals)}\n`);
		} catch {
			// logging must never break a hook
		}
	};
	return { info: (m) => write('INFO', m), error: (m) => write('ERROR', m), file };
}

module.exports = { createLogger };

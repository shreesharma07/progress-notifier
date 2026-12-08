'use strict';

/**
 * Runtime state under .claude/.progress-notifier/: per-session arming, the digest queue, agent
 * de-duplication, and the digest worker's pid and heartbeat.
 */

const fs = require('node:fs');
const path = require('node:path');
const { safeJson } = require('./util');

/** Arming written without a session id applies to every session of the checkout. */
const CHECKOUT_SID = '_checkout';

/**
 * Directory for one session.
 * @param {string} stateDir
 * @param {string} sid
 * @returns {string}
 */
function sessionDir(stateDir, sid) {
	const safe = String(sid || CHECKOUT_SID).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
	return path.join(stateDir, 'sessions', safe);
}

/**
 * Read a JSON file or return the fallback.
 * @param {string} file
 * @param {unknown} fallback
 * @returns {any}
 */
function readJson(file, fallback = null) {
	try {
		return safeJson(fs.readFileSync(file, 'utf8'), fallback);
	} catch {
		return fallback;
	}
}

/**
 * Write a JSON file atomically (write then rename).
 * @param {string} file
 * @param {unknown} value
 */
function writeJson(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, '\t'));
	fs.renameSync(tmp, file);
}

/**
 * Arm a session.
 * @param {string} stateDir
 * @param {string|null} sid
 * @param {object} overrides flags chosen at invocation
 * @param {number} forMs
 * @param {Date} [now]
 * @returns {object} the armed record
 */
function arm(stateDir, sid, overrides, forMs, now = new Date()) {
	const record = { sid: sid || CHECKOUT_SID, armedAt: now.toISOString(), armedUntil: new Date(now.getTime() + forMs).toISOString(), overrides: overrides || {} };
	writeJson(path.join(sessionDir(stateDir, sid), 'armed.json'), record);
	return record;
}

/**
 * Disarm a session (the queue is left for a final flush).
 * @param {string} stateDir
 * @param {string|null} sid
 * @returns {boolean} whether it was armed
 */
function disarm(stateDir, sid) {
	const file = path.join(sessionDir(stateDir, sid), 'armed.json');
	try {
		fs.renameSync(file, `${file}.off`);
		return true;
	} catch {
		return false;
	}
}

/**
 * The active arming for a session: its own record, else the checkout-level one.
 * @param {string} stateDir
 * @param {string|null} sid
 * @param {Date} [now]
 * @returns {object|null}
 */
function activeArming(stateDir, sid, now = new Date()) {
	const candidates = sid && sid !== CHECKOUT_SID ? [sid, CHECKOUT_SID] : [CHECKOUT_SID];
	for (const s of candidates) {
		const rec = readJson(path.join(sessionDir(stateDir, s), 'armed.json'));
		if (rec && Date.parse(rec.armedUntil) > now.getTime()) return rec;
	}
	return null;
}

/**
 * Update the overrides of an armed session.
 * @param {string} stateDir
 * @param {string} sid the armed record's sid
 * @param {object} patch
 * @returns {object|null}
 */
function updateOverrides(stateDir, sid, patch) {
	const file = path.join(sessionDir(stateDir, sid), 'armed.json');
	const rec = readJson(file);
	if (!rec) return null;
	rec.overrides = { ...(rec.overrides || {}), ...patch };
	writeJson(file, rec);
	return rec;
}

/**
 * Append an event to a session's digest queue.
 * @param {string} stateDir
 * @param {string} sid
 * @param {object} entry
 */
function enqueue(stateDir, sid, entry) {
	const dir = sessionDir(stateDir, sid);
	fs.mkdirSync(dir, { recursive: true });
	fs.appendFileSync(path.join(dir, 'queue.jsonl'), `${JSON.stringify(entry)}\n`);
}

/**
 * Take every queued event of a session. The file is renamed first, so events appended
 * while draining land in a fresh queue.
 * @param {string} stateDir
 * @param {string} sid
 * @returns {object[]}
 */
function drain(stateDir, sid) {
	const dir = sessionDir(stateDir, sid);
	const file = path.join(dir, 'queue.jsonl');
	const taken = path.join(dir, `queue.draining.${Date.now()}.${process.pid}.jsonl`);
	try {
		fs.renameSync(file, taken);
	} catch {
		return [];
	}
	let text = '';
	try {
		text = fs.readFileSync(taken, 'utf8');
		fs.unlinkSync(taken);
	} catch {
		// keep going with what was read
	}
	return text
		.split('\n')
		.filter(Boolean)
		.map((l) => safeJson(l, null))
		.filter(Boolean);
}

/**
 * Number of queued events for a session.
 * @param {string} stateDir
 * @param {string} sid
 * @returns {number}
 */
function queueSize(stateDir, sid) {
	try {
		return fs.readFileSync(path.join(sessionDir(stateDir, sid), 'queue.jsonl'), 'utf8').split('\n').filter(Boolean).length;
	} catch {
		return 0;
	}
}

/**
 * Agent de-duplication: record a delivery and decide whether a later one is a duplicate.
 * A SubagentHandback report wins; a SubagentStop for the same agent (or, when either side
 * has no agent id, any agent) within the window is dropped.
 * @param {string} stateDir
 * @param {string} sid
 * @param {{ agentId?: string, source: 'handback'|'stop' }} ev
 * @param {number} windowMs
 * @param {Date} [now]
 * @returns {boolean} true when this event should be dropped
 */
function isDuplicateAgent(stateDir, sid, ev, windowMs, now = new Date()) {
	const file = path.join(sessionDir(stateDir, sid), 'agents.json');
	const recent = (readJson(file, []) || []).filter((r) => now.getTime() - Date.parse(r.at) < Math.max(windowMs, 60000) * 4);
	let dup = false;
	if (ev.source === 'stop') {
		dup = recent.some((r) => r.source === 'handback' && now.getTime() - Date.parse(r.at) <= windowMs && (!ev.agentId || !r.agentId || r.agentId === ev.agentId));
	}
	if (!dup) recent.push({ agentId: ev.agentId || null, source: ev.source, at: now.toISOString() });
	try {
		writeJson(file, recent.slice(-50));
	} catch {
		// best effort
	}
	return dup;
}

/**
 * Sessions that have a directory.
 * @param {string} stateDir
 * @returns {string[]}
 */
function listSessions(stateDir) {
	try {
		return fs.readdirSync(path.join(stateDir, 'sessions'));
	} catch {
		return [];
	}
}

/**
 * Digest schedule state for a session.
 * @param {string} stateDir
 * @param {string} sid
 * @returns {{ nextAt?: string, lastAt?: string }}
 */
function readDigestState(stateDir, sid) {
	return readJson(path.join(sessionDir(stateDir, sid), 'digest.json'), {}) || {};
}

/**
 * @param {string} stateDir
 * @param {string} sid
 * @param {object} value
 */
function writeDigestState(stateDir, sid, value) {
	writeJson(path.join(sessionDir(stateDir, sid), 'digest.json'), value);
}

const WORKER_FILE = 'worker.json';

/**
 * The worker record, with whether it looks alive.
 * @param {string} stateDir
 * @param {number} staleMs heartbeat age after which the worker counts as dead
 * @param {Date} [now]
 * @returns {{ record: object|null, alive: boolean }}
 */
function workerStatus(stateDir, staleMs, now = new Date()) {
	const record = readJson(path.join(stateDir, WORKER_FILE));
	if (!record || !record.pid) return { record: null, alive: false };
	let running = false;
	try {
		process.kill(record.pid, 0);
		running = true;
	} catch {
		running = false;
	}
	const fresh = record.heartbeat && now.getTime() - Date.parse(record.heartbeat) < staleMs;
	return { record, alive: running && Boolean(fresh) };
}

/**
 * @param {string} stateDir
 * @param {object} record
 */
function writeWorker(stateDir, record) {
	writeJson(path.join(stateDir, WORKER_FILE), record);
}

/**
 * Remove the worker record if it belongs to this process.
 * @param {string} stateDir
 * @param {number} pid
 */
function clearWorker(stateDir, pid) {
	const file = path.join(stateDir, WORKER_FILE);
	const rec = readJson(file);
	if (rec && rec.pid === pid) {
		try {
			fs.unlinkSync(file);
		} catch {
			// already gone
		}
	}
}

module.exports = { CHECKOUT_SID, sessionDir, readJson, writeJson, arm, disarm, activeArming, updateOverrides, enqueue, drain, queueSize, isDuplicateAgent, listSessions, readDigestState, writeDigestState, workerStatus, writeWorker, clearWorker };

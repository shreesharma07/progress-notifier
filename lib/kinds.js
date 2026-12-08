'use strict';

/**
 * The closed set of message kinds, their data contracts, and how each kind's data is
 * prepared for templates (the `view` object) and summarised in one line for digests.
 */

const { firstLine, truncate } = require('./util');

/** Every valid kind. Anything else is an error. */
const KINDS = Object.freeze(['agent-complete', 'question', 'needs-you', 'turn-complete', 'task-done', 'task-created', 'tracker-update', 'plan-action', 'phase-report', 'run-summary', 'digest', 'test', 'custom']);

/** Kinds raised by Claude Code hooks. */
const AUTOMATIC_KINDS = Object.freeze(['agent-complete', 'question', 'needs-you', 'turn-complete', 'task-done', 'task-created']);

/** Kinds `send --file` accepts (a ready-written markdown body). */
const FILE_KINDS = Object.freeze(['custom', 'phase-report', 'run-summary']);

/** Kinds that only the notifier itself produces. */
const INTERNAL_KINDS = Object.freeze(['digest']);

/** Short names accepted by `--on`, mapped to kinds. */
const KIND_ALIASES = Object.freeze({
	agent: 'agent-complete',
	agents: 'agent-complete',
	question: 'question',
	questions: 'question',
	needs: 'needs-you',
	turn: 'turn-complete',
	task: 'task-done',
	tasks: 'task-done',
	created: 'task-created',
	tracker: 'tracker-update',
	plan: 'plan-action',
	phase: 'phase-report',
	summary: 'run-summary',
	custom: 'custom',
});

const PHASE_STATUSES = ['done', 'staged', 'partial', 'blocked', 'paused'];
const RUN_STATUSES = ['ALL DONE', 'PAUSED', 'BLOCKED', 'PARTIAL'];

const bulletItem = { type: ['string', 'object'], object: { text: { type: 'string', required: true }, sub: { type: 'array', items: { type: 'string' } } } };
const stringList = { type: 'array', items: { type: 'string' } };
const bulletList = { type: 'array', items: bulletItem };

/**
 * Data contracts. Field spec: type (string or list of types), required, enum, items (array
 * element spec), object (nested field specs for objects).
 */
const CONTRACTS = Object.freeze({
	'agent-complete': { agentType: { type: 'string' }, agentId: { type: 'string' }, summary: { type: 'string', required: true } },
	question: {
		questions: {
			type: 'array',
			required: true,
			items: { type: 'object', object: { question: { type: 'string', required: true }, header: { type: 'string' }, multiSelect: { type: 'boolean' }, options: { type: 'array', items: { type: 'object', object: { label: { type: 'string', required: true }, description: { type: 'string' } } } } } },
		},
	},
	'needs-you': { message: { type: 'string', required: true }, title: { type: 'string' }, notificationType: { type: 'string' } },
	'turn-complete': { summary: { type: 'string', required: true } },
	'task-done': { subject: { type: 'string', required: true }, taskId: { type: 'string' }, description: { type: 'string' } },
	'task-created': { subject: { type: 'string', required: true }, taskId: { type: 'string' }, description: { type: 'string' } },
	'tracker-update': { title: { type: 'string', required: true }, tracker: { type: 'string' }, item: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, evidence: bulletList, commits: stringList, next: stringList },
	'plan-action': { title: { type: 'string', required: true }, action: { type: 'string' }, why: { type: 'string' }, steps: bulletList, touches: stringList, revert: { type: 'string' } },
	'phase-report': {
		title: { type: 'string', required: true },
		status: { type: 'string', enum: PHASE_STATUSES },
		sections: { type: 'array', items: { type: 'object', object: { label: { type: 'string', required: true }, bullets: bulletList } } },
		findings: stringList,
		gates: stringList,
		open: stringList,
		filesChanged: { type: ['object', 'string'] },
		next: stringList,
	},
	'run-summary': {
		status: { type: 'string', required: true, enum: RUN_STATUSES },
		summary: { type: 'string', required: true },
		blocks: { type: 'array', items: { type: 'object', object: { lead: { type: 'string' }, lines: { type: 'array', required: true, items: { type: 'string' } } } } },
		committed: { type: 'object', object: { pushed: { type: 'boolean', required: true }, note: { type: 'string' }, lines: stringList } },
		upcoming: { type: 'object', object: { lead: { type: 'string', required: true }, lines: { type: 'array', required: true, items: { type: 'string' } } } },
		reminders: stringList,
	},
	digest: { since: { type: 'string' }, until: { type: 'string' }, count: { type: 'number' }, groups: { type: 'array' }, sent: stringList },
	test: { settings: { type: 'object' } },
	custom: { markdown: { type: 'string', required: true }, title: { type: 'string' } },
});

/**
 * Type name of a value, matching the contract vocabulary.
 * @param {unknown} v
 * @returns {string}
 */
function typeOf(v) {
	if (Array.isArray(v)) return 'array';
	if (v === null) return 'null';
	return typeof v;
}

/**
 * Validate a value against a field spec, pushing every problem into errors.
 * @param {unknown} value
 * @param {object} spec
 * @param {string} where
 * @param {string[]} errors
 */
function checkField(value, spec, where, errors) {
	const types = Array.isArray(spec.type) ? spec.type : [spec.type];
	const t = typeOf(value);
	if (!types.includes(t)) {
		errors.push(`${where}: expected ${types.join(' or ')}, got ${t}`);
		return;
	}
	if (spec.enum && !spec.enum.includes(value)) errors.push(`${where}: must be one of ${spec.enum.map((e) => JSON.stringify(e)).join(', ')}`);
	if (t === 'array' && spec.items) value.forEach((item, i) => checkField(item, spec.items, `${where}[${i}]`, errors));
	if (t === 'object' && spec.object) checkObject(value, spec.object, where, errors);
}

/**
 * Validate an object against a map of field specs.
 * @param {object} obj
 * @param {object} fields
 * @param {string} where
 * @param {string[]} errors
 */
function checkObject(obj, fields, where, errors) {
	for (const [name, spec] of Object.entries(fields)) {
		const v = obj[name];
		if (v === undefined || v === null || v === '') {
			if (spec.required) errors.push(`${where}.${name}: required`);
			continue;
		}
		checkField(v, spec, `${where}.${name}`, errors);
	}
}

/**
 * Validate data for a kind. Returns every problem found.
 * @param {string} kind
 * @param {unknown} data
 * @returns {string[]}
 */
function validateData(kind, data) {
	const errors = [];
	if (!KINDS.includes(kind)) return [`unknown kind "${kind}"; valid kinds: ${KINDS.join(', ')}`];
	if (typeOf(data) !== 'object') return [`data for ${kind}: expected a JSON object, got ${typeOf(data)}`];
	checkObject(data, CONTRACTS[kind], 'data', errors);
	return errors;
}

/**
 * Resolve a kind or one of the `--on` aliases.
 * @param {string} name
 * @returns {string|null}
 */
function resolveKind(name) {
	const n = String(name || '').trim().toLowerCase();
	if (KINDS.includes(n)) return n;
	return KIND_ALIASES[n] || null;
}

/**
 * Normalise one bullet item to { text, sub }.
 * @param {string|{text: string, sub?: string[]}} b
 * @returns {{text: string, sub: string[]}}
 */
function bullet(b) {
	if (typeof b === 'string') return { text: b, sub: [] };
	return { text: String(b?.text ?? ''), sub: Array.isArray(b?.sub) ? b.sub.map(String) : [] };
}

/**
 * Build the `view` object templates read from. Groups are arrays of { label, items }.
 * @param {string} kind
 * @param {object} data
 * @returns {object}
 */
function prepareView(kind, data) {
	const d = data || {};
	switch (kind) {
		case 'question':
			return {
				questions: (d.questions || []).map((q) => ({
					label: q.header ? `${q.header}: ${q.question}` : q.question,
					items: (q.options || []).map((o) => (o.description ? `**${o.label}**: ${o.description}` : `**${o.label}**`)).concat(q.multiSelect ? ['(more than one can be picked)'] : []),
				})),
			};
		case 'tracker-update':
			return { transition: d.from || d.to ? `${d.from || '?'} → ${d.to || '?'}` : '', evidence: (d.evidence || []).map(bullet) };
		case 'plan-action':
			return { steps: (d.steps || []).map(bullet) };
		case 'phase-report':
			return {
				sections: (d.sections || []).map((s) => ({ label: s.label, items: (s.bullets || []).map(bullet) })),
				findings: (d.findings || []).map((f) => `🔎 ${f}`),
				filesChanged: typeof d.filesChanged === 'string' ? [['', d.filesChanged]] : Object.entries(d.filesChanged || {}),
			};
		case 'run-summary': {
			const committed = d.committed ? { label: `${d.committed.pushed ? 'Committed and pushed' : 'Committed, not pushed'}${d.committed.note ? ` (${d.committed.note})` : ''}`, items: d.committed.lines || [] } : null;
			const closing = [];
			if (d.upcoming) closing.push(`${d.upcoming.lead}: ${(d.upcoming.lines || []).join(' ')}`);
			for (const r of d.reminders || []) closing.push(`Reminder: ${r}`);
			return {
				blocks: (d.blocks || []).map((b) => ({ label: b.lead || '', items: b.lines || [] })),
				committed: committed ? [committed] : [],
				closing,
			};
		}
		case 'digest':
			return { groups: d.groups || [], sent: d.sent || [] };
		case 'test':
			return { settings: Object.entries(d.settings || {}) };
		default:
			return {};
	}
}

/**
 * One line describing an event, used in digests and the "already sent" list.
 * @param {string} kind
 * @param {object} data
 * @returns {string}
 */
function oneLine(kind, data) {
	const d = data || {};
	switch (kind) {
		case 'agent-complete':
			return `${d.agentType || 'agent'}: ${firstLine(d.summary, 140)}`;
		case 'question':
			return firstLine(d.questions?.[0]?.question, 160);
		case 'needs-you':
			return firstLine(d.message, 160);
		case 'turn-complete':
			return firstLine(d.summary, 160);
		case 'task-done':
		case 'task-created':
			return truncate(d.subject, 160);
		case 'tracker-update':
			return `${d.item ? `${d.item} ` : ''}${d.title}${d.to ? ` → ${d.to}` : ''}`;
		case 'plan-action':
		case 'phase-report':
			return truncate(d.title, 160);
		case 'run-summary':
			return `${d.status}: ${truncate(d.summary, 140)}`;
		case 'custom':
			return firstLine(d.title || d.markdown, 160);
		default:
			return kind;
	}
}

/** Group headings in a digest, per kind. */
const GROUP_LABELS = Object.freeze({
	'agent-complete': 'Agents finished',
	question: 'Questions asked',
	'needs-you': 'Waited for you',
	'turn-complete': 'Turns finished',
	'task-done': 'Tasks done',
	'task-created': 'Tasks created',
	'tracker-update': 'Tracker updates',
	'plan-action': 'Planned actions',
	'phase-report': 'Phase reports',
	'run-summary': 'Run summaries',
	custom: 'Messages',
	test: 'Tests',
});

module.exports = { KINDS, AUTOMATIC_KINDS, FILE_KINDS, INTERNAL_KINDS, KIND_ALIASES, PHASE_STATUSES, RUN_STATUSES, CONTRACTS, GROUP_LABELS, validateData, resolveKind, prepareView, oneLine, bullet };

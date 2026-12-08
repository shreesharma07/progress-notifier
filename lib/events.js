'use strict';

/**
 * Turns a Claude Code hook payload (stdin JSON) into a notifier event.
 * Fields follow https://code.claude.com/docs/en/hooks (checked 2026-12-08).
 */

/**
 * @typedef {object} NotifyEvent
 * @property {string} kind
 * @property {object} data
 * @property {string|null} sessionId
 * @property {{ source?: 'handback'|'stop', agentId?: string }} [agent]
 * @property {boolean} [sessionEnd]
 */

/**
 * Map one hook payload to an event, or null when it is not one the notifier reports.
 * @param {object} p hook payload
 * @param {{ notificationTypes: string[] }} config
 * @returns {NotifyEvent|null}
 */
function fromHook(p, config) {
	if (!p || typeof p !== 'object') return null;
	const sessionId = typeof p.session_id === 'string' ? p.session_id : null;
	const name = p.hook_event_name;
	const toolInput = p.tool_input && typeof p.tool_input === 'object' ? p.tool_input : {};
	switch (name) {
		case 'SubagentStop': {
			if (p.stop_hook_active) return null;
			const summary = String(p.last_assistant_message || '').trim();
			return { kind: 'agent-complete', sessionId, data: { agentType: p.agent_type || 'agent', agentId: p.agent_id || undefined, summary: summary || '(no closing message)' }, agent: { source: 'stop', agentId: p.agent_id || undefined } };
		}
		case 'PostToolUse': {
			if (p.tool_name === 'SubagentHandback') {
				const summary = String(toolInput.message || toolInput.report || '').trim();
				if (!summary) return null;
				const agentType = p.agent_type || toolInput.agent_type || toolInput.subagent_type || undefined;
				return { kind: 'agent-complete', sessionId, data: { agentType: agentType || 'agent', agentId: p.agent_id || undefined, summary }, agent: { source: 'handback', agentId: p.agent_id || undefined, typeKnown: Boolean(agentType) } };
			}
			return null;
		}
		case 'PreToolUse': {
			if (p.tool_name !== 'AskUserQuestion') return null;
			const questions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
			if (!questions.length) return null;
			return {
				kind: 'question',
				sessionId,
				data: {
					questions: questions.map((q) => ({
						question: String(q.question || ''),
						header: q.header ? String(q.header) : undefined,
						multiSelect: Boolean(q.multiSelect),
						options: (Array.isArray(q.options) ? q.options : []).map((o) => ({ label: String(o.label || ''), description: o.description ? String(o.description) : undefined })),
					})),
				},
			};
		}
		case 'Notification': {
			const type = p.notification_type || '';
			if (!(config.notificationTypes || []).includes(type)) return null;
			return { kind: 'needs-you', sessionId, data: { message: String(p.message || 'Claude needs you'), title: p.title ? String(p.title) : undefined, notificationType: type } };
		}
		case 'Stop': {
			if (p.stop_hook_active) return null;
			const summary = String(p.last_assistant_message || '').trim();
			if (!summary) return null;
			return { kind: 'turn-complete', sessionId, data: { summary } };
		}
		case 'TaskCompleted':
		case 'TaskCreated':
			return { kind: name === 'TaskCompleted' ? 'task-done' : 'task-created', sessionId, data: { subject: String(p.task_subject || p.task_id || 'task'), taskId: p.task_id ? String(p.task_id) : undefined, description: p.task_description ? String(p.task_description) : undefined } };
		case 'SessionEnd':
			return { kind: 'session-end', sessionId, data: {}, sessionEnd: true };
		default:
			return null;
	}
}

module.exports = { fromHook };

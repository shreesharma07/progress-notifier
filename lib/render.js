'use strict';

/**
 * Rendering: template + data -> a message model -> payloads for one shape
 * (markdown, embed, slack, or a custom JSON shape), then validated against Discord or
 * Slack limits so nothing is ever rejected for size.
 */

const { getPath, summarise, truncate, fillPlaceholders, colorToInt, formatTimestamp } = require('./util');
const { prepareView } = require('./kinds');
const { redactText, neutralizeMentions, mapStrings } = require('./redact');

/** Discord limits. */
const LIMITS = Object.freeze({ content: 2000, username: 80, embeds: 10, title: 256, description: 4096, fields: 25, fieldName: 256, fieldValue: 1024, embedTotal: 6000, footer: 2048 });

const DEFAULT_RENDER = Object.freeze({ summaryChars: 600, summaryBullets: 8, markdownChunk: 1900 });
/** Inclusive integer bounds for the `render` settings; config validation reports values outside them. */
const RENDER_BOUNDS = Object.freeze({ summaryChars: [50, 4000], summaryBullets: [1, 50], markdownChunk: [100, 1900], interChunkMs: [0, 10000], retries: [0, 5] });

/**
 * Pick the emoji for a message: a string, or a status-keyed map with a "default".
 * @param {string|object} emoji
 * @param {object} data
 * @returns {string}
 */
function pickEmoji(emoji, data) {
	if (!emoji) return '';
	if (typeof emoji === 'string') return emoji;
	const status = data && typeof data.status === 'string' ? data.status : '';
	return emoji[status] || emoji[status.toLowerCase()] || emoji.default || '';
}

/**
 * True when a value is a list of { label, items } groups.
 * @param {unknown} v
 * @returns {boolean}
 */
function isGroups(v) {
	return Array.isArray(v) && v.length > 0 && v.every((g) => g && typeof g === 'object' && !Array.isArray(g) && Array.isArray(g.items));
}

/**
 * Turn a section value into block items for its `as`.
 * @param {string} as
 * @param {unknown} value
 * @param {'summary'|'details'} detail
 * @param {object} opts
 * @returns {Array<unknown>}
 */
function toItems(as, value, detail, opts) {
	const list = Array.isArray(value) ? value : [value];
	const clean = list.filter((x) => x !== undefined && x !== null && x !== '');
	const capText = (s) => (detail === 'summary' ? summarise(String(s), opts.summaryChars) : String(s));
	switch (as) {
		case 'text':
			return clean.length ? [capText(clean.map(String).join('\n\n'))] : [];
		case 'paragraph':
		case 'lines':
			return clean.map((s) => (detail === 'summary' ? truncate(String(s), opts.summaryChars) : String(s)));
		case 'bullets': {
			const items = clean.map((b) => (typeof b === 'string' ? { text: b, sub: [] } : { text: String(b.text ?? ''), sub: Array.isArray(b.sub) ? b.sub.map(String) : [] }));
			if (detail === 'summary' && items.length > opts.summaryBullets) {
				const more = items.length - opts.summaryBullets;
				return items.slice(0, opts.summaryBullets).concat({ text: `… and ${more} more`, sub: [] });
			}
			return items;
		}
		case 'code':
			return clean.map(String);
		case 'kv': {
			const pairs = clean.length === 1 && clean[0] && typeof clean[0] === 'object' && !Array.isArray(clean[0]) ? Object.entries(clean[0]) : clean;
			return pairs.filter((p) => Array.isArray(p) && p.length === 2).map(([k, v]) => [String(k), String(v)]);
		}
		case 'link':
			return clean.map((l) => (typeof l === 'string' ? { text: l, url: l } : { text: String(l.text ?? l.url), url: String(l.url) }));
		default:
			return [];
	}
}

/**
 * Build the message model from a template and data.
 * @param {{ kind: string, data: object, template: object, ctx: { developer?: string, repo?: string, branch?: string, timezone?: string, now?: Date }, detail?: 'summary'|'details', render?: object }} input
 * @returns {{ message: object, problems: string[] }}
 */
function buildMessage({ kind, data, template, ctx, detail = 'summary', render = {} }) {
	const opts = { ...DEFAULT_RENDER, ...render };
	const now = ctx.now || new Date();
	const view = prepareView(kind, data);
	const scope = { ...data, view, context: ctx };
	const problems = [];
	const blocks = [];
	if (!(typeof data?.markdown === 'string' && (kind === 'custom' || data.__file))) {
		for (const s of template.sections || []) {
			const value = getPath(scope, s.field);
			const empty = value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
			if (empty) {
				if (s.required) problems.push(`template ${template.name}: required field "${s.field}" is empty`);
				continue;
			}
			if (isGroups(value)) {
				for (const g of value) {
					const items = toItems(s.as, g.items, detail, opts);
					if (items.length) blocks.push({ label: g.label || '', as: s.as, items });
				}
				continue;
			}
			const items = toItems(s.as, value, detail, opts);
			if (items.length) blocks.push({ label: s.label || '', as: s.as, items });
		}
	}
	const footerParts = [ctx.developer, ctx.repo, ctx.branch].filter(Boolean);
	const message = {
		kind,
		layout: template.layout || 'standard',
		title: fillPlaceholders(data?.__file && data.title ? data.title : template.title, scope).trim() || kind,
		emoji: pickEmoji(template.emoji, data),
		color: template.color || '#5865F2',
		timestamp: formatTimestamp(now, ctx.timezone),
		iso: now.toISOString(),
		blocks,
		footer: footerParts.join(' · '),
		markdownOverride: typeof data?.markdown === 'string' && (kind === 'custom' || data.__file) ? String(data.markdown).replace(/\{\{TS\}\}/g, formatTimestamp(now, ctx.timezone)) : null,
		context: { developer: ctx.developer || '', repo: ctx.repo || '', branch: ctx.branch || '' },
	};
	return { message, problems };
}

/**
 * Markdown body of one block, without its label.
 * @param {object} b
 * @returns {string}
 */
function blockBody(b) {
	switch (b.as) {
		case 'bullets':
			return b.items.map((i) => [`• ${i.text}`, ...i.sub.map((s) => `  ◦ ${s}`)].join('\n')).join('\n');
		case 'code':
			return b.items.map((c) => `\`${c}\``).join(' · ');
		case 'kv':
			return b.items.map(([k, v]) => (k ? `${k} ${v}` : v)).join(' · ');
		case 'link':
			return b.items.map((l) => (l.text === l.url ? l.url : `[${l.text}](${l.url})`)).join(' · ');
		default:
			return b.items.join('\n');
	}
}

/**
 * Markdown for one block, label included, in the overnight-run shape.
 * @param {object} b
 * @returns {string}
 */
function blockMarkdown(b) {
	const body = blockBody(b);
	if (!b.label) return body;
	switch (b.as) {
		case 'paragraph':
			return `${b.label.endsWith(':') ? b.label : `${b.label}:`}\n${body}`;
		case 'lines': {
			const joined = b.items.join('; ');
			return joined.length <= 300 && !joined.includes('\n') ? `**${b.label}:** ${joined}` : `**${b.label}:**\n${body}`;
		}
		case 'code':
		case 'kv':
		case 'link':
			return `**${b.label}:** ${body}`;
		default:
			return `**${b.label}**\n${body}`;
	}
}

/**
 * The whole message as one markdown string.
 * @param {object} m
 * @returns {string}
 */
function toMarkdown(m) {
	if (m.markdownOverride) return m.markdownOverride.trim();
	const parts = [];
	if (m.layout === 'headline') {
		parts.push(`**${m.title} (${m.timestamp})**`);
		for (const b of m.blocks) parts.push(blockMarkdown(b));
		return parts.join('\n\n');
	}
	parts.push(`## ${m.emoji ? `${m.emoji} ` : ''}${m.title}\n\`${m.timestamp}\``);
	for (const b of m.blocks) parts.push(blockMarkdown(b));
	if (m.footer) parts.push(`-# ${m.footer}`);
	return parts.join('\n\n');
}

/**
 * Split markdown into chunks no longer than limit, on blank lines, then lines, then characters.
 * @param {string} text
 * @param {number} limit
 * @returns {string[]}
 */
function chunkMarkdown(text, limit) {
	// A bad limit (0, negative, NaN) would loop forever below; fall back to the default.
	limit = Number.isInteger(limit) && limit >= 1 ? limit : DEFAULT_RENDER.markdownChunk;
	const out = [];
	let current = '';
	const push = (piece, sep) => {
		const next = current ? current + sep + piece : piece;
		if (next.length <= limit) {
			current = next;
			return true;
		}
		return false;
	};
	for (const block of String(text).split(/\n\n/)) {
		if (push(block, '\n\n')) continue;
		if (current) out.push(current);
		current = '';
		if (block.length <= limit) {
			current = block;
			continue;
		}
		for (const line of block.split('\n')) {
			if (push(line, '\n')) continue;
			if (current) out.push(current);
			current = '';
			let rest = line;
			while (rest.length > limit) {
				out.push(rest.slice(0, limit));
				rest = rest.slice(limit);
			}
			current = rest;
		}
	}
	if (current) out.push(current);
	return out.length ? out : [''];
}

/**
 * Fields for embed and slack shapes: unlabelled leading text goes to the description.
 * @param {object} m
 * @returns {{ description: string, fields: Array<{ name: string, value: string }> }}
 */
function toFields(m) {
	if (m.markdownOverride) return { description: m.markdownOverride.trim(), fields: [] };
	const desc = [];
	const fields = [];
	for (const b of m.blocks) {
		if (!b.label && !fields.length) desc.push(blockBody(b));
		else fields.push({ name: b.label || '​', value: blockBody(b) });
	}
	return { description: desc.join('\n\n'), fields };
}

/**
 * Cut text to n characters with an ellipsis marker.
 * @param {string} s
 * @param {number} n
 * @returns {string}
 */
function clip(s, n) {
	const t = String(s ?? '');
	return t.length <= n ? t : `${t.slice(0, Math.max(0, n - 2))} …`;
}

/**
 * Render Discord embed payloads.
 * @param {object} m
 * @returns {object[]}
 */
function toEmbedPayloads(m) {
	const { description, fields } = toFields(m);
	const title = clip(`${m.emoji ? `${m.emoji} ` : ''}${m.title}`, LIMITS.title);
	const base = () => ({ title, color: colorToInt(m.color), timestamp: m.iso, footer: m.footer ? { text: clip(m.footer, LIMITS.footer) } : undefined, fields: [] });
	const embeds = [];
	let embed = base();
	const descChunks = description ? chunkMarkdown(description, LIMITS.description) : [];
	embed.description = descChunks.shift();
	for (const d of descChunks) {
		embeds.push(embed);
		embed = { ...base(), title: clip(`${title} (cont.)`, LIMITS.title), description: d };
	}
	for (const f of fields) {
		const field = { name: clip(f.name, LIMITS.fieldName), value: clip(f.value || '​', LIMITS.fieldValue), inline: false };
		if (embed.fields.length >= LIMITS.fields || embedSize(embed) + field.name.length + field.value.length > LIMITS.embedTotal) {
			embeds.push(embed);
			embed = { ...base(), title: clip(`${title} (cont.)`, LIMITS.title) };
		}
		embed.fields.push(field);
	}
	embeds.push(embed);
	return embeds.map((e) => ({ embeds: [e] }));
}

/**
 * Characters counted towards Discord's 6000 limit for one embed.
 * @param {object} e
 * @returns {number}
 */
function embedSize(e) {
	let n = (e.title || '').length + (e.description || '').length + (e.footer?.text || '').length + (e.author?.name || '').length;
	for (const f of e.fields || []) n += (f.name || '').length + (f.value || '').length;
	return n;
}

/**
 * Slack-style attachment payloads (Slack incoming webhooks, or Discord's /slack endpoint).
 * @param {object} m
 * @returns {object[]}
 */
function toSlackPayloads(m) {
	const slackMd = (s) => String(s).replace(/\*\*(.+?)\*\*/g, '*$1*');
	const { description, fields } = toFields(m);
	const title = `${m.emoji ? `${m.emoji} ` : ''}${m.title}`;
	const groups = [];
	for (let i = 0; i < Math.max(fields.length, 1); i += LIMITS.fields) groups.push(fields.slice(i, i + LIMITS.fields));
	return groups.map((g, i) => ({
		text: clip(i === 0 ? title : `${title} (cont.)`, LIMITS.title),
		attachments: [
			{
				color: m.color,
				title: clip(title, LIMITS.title),
				text: i === 0 ? clip(slackMd(description), LIMITS.description) : undefined,
				fields: g.map((f) => ({ title: clip(f.name, LIMITS.fieldName), value: clip(slackMd(f.value), LIMITS.fieldValue), short: false })),
				footer: m.footer ? `${m.footer} · ${m.timestamp}` : m.timestamp,
				ts: Math.floor(Date.parse(m.iso) / 1000),
				mrkdwn_in: ['text', 'fields'],
			},
		],
	}));
}

/**
 * Fill a custom JSON shape. A string that is exactly "{{fields}}" becomes the fields array and
 * exactly "{{color}}" becomes the integer colour; other placeholders are interpolated.
 * @param {unknown} node
 * @param {object} vars
 * @returns {unknown}
 */
function fillShape(node, vars) {
	if (typeof node === 'string') {
		const whole = node.match(/^\{\{\s*(\w+)\s*\}\}$/);
		if (whole && (whole[1] === 'fields' || whole[1] === 'color')) return vars[whole[1]];
		return node.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k) => (vars[k] === undefined ? '' : typeof vars[k] === 'object' ? JSON.stringify(vars[k]) : String(vars[k])));
	}
	if (Array.isArray(node)) return node.map((n) => fillShape(n, vars));
	if (node && typeof node === 'object') {
		const out = {};
		for (const [k, v] of Object.entries(node)) out[k] = fillShape(v, vars);
		return out;
	}
	return node;
}

/**
 * Render a custom shape: one payload per markdown chunk when the shape uses {{markdown}}.
 * @param {object} m
 * @param {object} shape loaded shape ({ payload })
 * @param {number} chunk
 * @returns {object[]}
 */
function toCustomPayloads(m, shape, chunk) {
	const usesMarkdown = JSON.stringify(shape.payload).includes('{{markdown}}');
	const chunks = usesMarkdown ? chunkMarkdown(toMarkdown(m), chunk) : [''];
	const { fields } = toFields(m);
	return chunks.map((c) =>
		fillShape(shape.payload, {
			markdown: c,
			title: m.title,
			emoji: m.emoji,
			color: colorToInt(m.color),
			timestamp: m.timestamp,
			iso: m.iso,
			fields: fields.map((f) => ({ name: clip(f.name, LIMITS.fieldName), value: clip(f.value || '​', LIMITS.fieldValue), inline: false })),
			developer: m.context.developer,
			branch: m.context.branch,
			repo: m.context.repo,
			kind: m.kind,
		}),
	);
}

/**
 * Make a Discord payload fit every limit; report what was changed.
 * @param {object} payload
 * @returns {{ payload: object, problems: string[], fixes: string[] }}
 */
function fitDiscordPayload(payload) {
	const p = JSON.parse(JSON.stringify(payload));
	const fixes = [];
	const problems = [];
	if (typeof p.content === 'string' && p.content.length > LIMITS.content) {
		p.content = clip(p.content, LIMITS.content);
		fixes.push('content truncated to 2000');
	}
	if (typeof p.username === 'string' && p.username.length > LIMITS.username) {
		p.username = p.username.slice(0, LIMITS.username);
		fixes.push('username truncated to 80');
	}
	if (Array.isArray(p.embeds)) {
		if (p.embeds.length > LIMITS.embeds) {
			p.embeds = p.embeds.slice(0, LIMITS.embeds);
			fixes.push('embeds cut to 10');
		}
		for (const e of p.embeds) {
			if (e.title && e.title.length > LIMITS.title) e.title = clip(e.title, LIMITS.title);
			if (e.description && e.description.length > LIMITS.description) e.description = clip(e.description, LIMITS.description);
			if (Array.isArray(e.fields)) {
				if (e.fields.length > LIMITS.fields) {
					e.fields = e.fields.slice(0, LIMITS.fields);
					fixes.push('fields cut to 25');
				}
				for (const f of e.fields) {
					f.name = clip(f.name || '​', LIMITS.fieldName);
					f.value = clip(f.value || '​', LIMITS.fieldValue);
				}
			}
			while (embedSize(e) > LIMITS.embedTotal) {
				if (e.fields && e.fields.length) e.fields.pop();
				else if (e.description) e.description = clip(e.description, Math.max(0, e.description.length - (embedSize(e) - LIMITS.embedTotal) - 4));
				else break;
				fixes.push('embed trimmed to 6000 characters');
			}
		}
	}
	const hasBody = (typeof p.content === 'string' && p.content.trim()) || (Array.isArray(p.embeds) && p.embeds.length) || (Array.isArray(p.attachments) && p.attachments.length);
	if (!hasBody) problems.push('payload has no content, embeds or attachments');
	return { payload: p, problems, fixes };
}

/**
 * Check a Slack payload.
 * @param {object} payload
 * @returns {{ payload: object, problems: string[], fixes: string[] }}
 */
function fitSlackPayload(payload) {
	const problems = [];
	const ok = (typeof payload.text === 'string' && payload.text.trim()) || (Array.isArray(payload.blocks) && payload.blocks.length) || (Array.isArray(payload.attachments) && payload.attachments.length);
	if (!ok) problems.push('slack payload needs text, blocks or attachments');
	return { payload, problems, fixes: [] };
}

/**
 * Render a message into final, limit-checked payloads for a webhook.
 * @param {object} m message model
 * @param {{ shape: string, provider: string, customShape?: object, webhook?: object, attention?: boolean, chunk?: number }} opts
 * @returns {{ payloads: object[], problems: string[], fixes: string[], endpoint: 'json'|'slack' }}
 */
/**
 * Redact and neutralise every string of the message model. Runs before any chunking,
 * clipping or field splitting, so a secret or a mention can never straddle a boundary.
 * @param {object} m
 * @param {string[]} literals
 * @param {RegExp[]} patterns
 * @returns {object}
 */
function sanitizeModel(m, literals = [], patterns = []) {
	return mapStrings(m, (s) => neutralizeMentions(redactText(s, literals, patterns)), ['iso', 'color', 'kind', 'layout']);
}

function renderPayloads(m0, opts) {
	const chunk = Number.isInteger(opts.chunk) && opts.chunk >= RENDER_BOUNDS.markdownChunk[0] && opts.chunk <= RENDER_BOUNDS.markdownChunk[1] ? opts.chunk : DEFAULT_RENDER.markdownChunk;
	const w = opts.webhook || {};
	const m = sanitizeModel(m0, opts.literals, opts.patterns);
	const discordHost = (opts.provider || 'discord') === 'discord';
	let payloads;
	let family = 'discord';
	let endpoint = 'json';
	if (opts.shape === 'embed') payloads = toEmbedPayloads(m);
	else if (opts.shape === 'slack') {
		payloads = toSlackPayloads(m);
		family = 'slack';
		endpoint = discordHost ? 'slack' : 'json';
	} else if (String(opts.shape).startsWith('custom:')) {
		// The shape's own literal text is neutralised too: only configured mentions may ping.
		payloads = toCustomPayloads(m, opts.customShape, chunk).map((p) => mapStrings(p, neutralizeMentions));
		family = discordHost ? 'discord' : 'slack';
	} else payloads = chunkMarkdown(toMarkdown(m), chunk).map((c) => ({ content: c }));

	const mentions = Array.isArray(w.mentions) ? w.mentions : [];
	payloads = payloads.map((p, i) => {
		const out = { ...p };
		if (discordHost) {
			if (w.username && out.username === undefined) out.username = w.username;
			if (w.avatarUrl && out.avatar_url === undefined) out.avatar_url = w.avatarUrl;
			if (w.threadName && out.thread_name === undefined && i === 0) out.thread_name = w.threadName;
			if (opts.attention && mentions.length && i === 0) {
				if (family === 'slack') out.text = `${mentions.join(' ')} ${out.text || ''}`.trim();
				else out.content = `${mentions.join(' ')} ${out.content || ''}`.trim();
			}
			// Every payload to a Discord host, the /slack endpoint and custom shapes included,
			// may ping only the configured mentions.
			out.allowed_mentions = {
				parse: [],
				users: mentions.filter((x) => /^<@\d+>$/.test(x)).map((x) => x.replace(/\D/g, '')),
				roles: mentions.filter((x) => /^<@&\d+>$/.test(x)).map((x) => x.replace(/\D/g, '')),
			};
		} else if (w.username && out.username === undefined) out.username = w.username;
		return out;
	});

	const problems = [];
	const fixes = [];
	const fitted = payloads.map((p) => {
		const r = family === 'slack' ? fitSlackPayload(p) : fitDiscordPayload(p);
		problems.push(...r.problems);
		fixes.push(...r.fixes);
		return r.payload;
	});
	return { payloads: fitted, problems, fixes, endpoint };
}

module.exports = { LIMITS, RENDER_BOUNDS, sanitizeModel, buildMessage, toMarkdown, chunkMarkdown, toEmbedPayloads, toSlackPayloads, toCustomPayloads, renderPayloads, fitDiscordPayload, fitSlackPayload, embedSize, fillShape };

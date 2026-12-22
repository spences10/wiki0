import type { RendererExtension } from 'marked';
import { escape_html } from './html.js';

// Directives are data, not component names to import. Only fixed tags and
// validated attributes go into the document's HTML.
export const pfm_renderers: RendererExtension[] = [
	{
		name: 'pfm_script',
		renderer({ sup, tokens = [] }) {
			const text = this.parser.parseInline(tokens);
			return sup
				? '<sup>' + text + '</sup>'
				: '<sub>' + text + '</sub>';
		},
	},
	{
		name: 'pfm_literal',
		renderer({ raw }) {
			return `<code>${escape_html(raw)}</code>`;
		},
	},
	{
		name: 'pfm_directive',
		renderer({ form, name, args, raw, tokens = [] }) {
			if (form === 'directive_inline') {
				const label = this.parser.parseInline(tokens);
				if (name === 'key') return `<kbd>${label}</kbd>`;
				if (name === 'status')
					return `<span class="wiki0-status">${label}</span>`;
			}
			if (form === 'directive_container') {
				const body = this.parser.parse(tokens);
				if (name === 'callout') {
					const kind = ['info', 'tip', 'warning', 'danger'].includes(
						args.kind,
					)
						? args.kind
						: 'info';
					return `<aside class="wiki0-callout" data-kind="${kind}"><strong>${kind}</strong>${body}</aside>`;
				}
				return `<div><code>${escape_html(raw.split('\n')[0])}</code>${body}<code>:::</code></div>`;
			}
			if (form === 'directive_leaf' && name === 'progress') {
				const value = Number(args.value);
				const max = Number(args.max ?? 100);
				if (
					Number.isFinite(value) &&
					Number.isFinite(max) &&
					value >= 0 &&
					value <= max &&
					max > 0
				) {
					const label = escape_html(String(args.label ?? 'Progress'));
					return `<label>${label} <progress value="${value}" max="${max}"></progress> ${value}/${max}</label>`;
				}
			}
			return `<code>${escape_html(raw)}</code>`;
		},
	},
];

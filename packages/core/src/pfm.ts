import { parse_markdown_svelte } from '@mdsvex/parse';
import { kind_to_string } from '@mdsvex/parse/utils';
import type { Token, Tokens } from 'marked';
import type { Block } from './chunks.js';
import { create_wikilink_pattern } from './links.js';

// Adapt PFM's source ranges to the same blocks used for chunking, links
// and rendering. No compiler, user plugins or component imports run here.
export function pfm_blocks(
	content: string,
	line_offset: number,
): Block[] {
	const { nodes, source } = parse_markdown_svelte(content);
	const starts = [0];
	for (const match of source.matchAll(/\n/gu))
		starts.push(match.index + 1);
	function line_at(offset: number): number {
		let low = 0;
		let high = starts.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (starts[mid] <= offset) low = mid + 1;
			else high = mid;
		}
		return line_offset + low;
	}

	const kind = (i: number) => kind_to_string(nodes.kind_at(i));
	const raw_at = (i: number) =>
		source.slice(nodes.start_at(i), nodes.end_at(i));
	function children(i: number): number[] {
		const result: number[] = [];
		for (
			let c = nodes.first_child_at(i);
			c < nodes.size;
			c = nodes.next_at(c)
		) {
			if (kind(c) !== 'line_break') result.push(c);
		}
		return result;
	}

	// The parser may split a wikilink across several adjacent text nodes.
	// Never scan through a code span or into a component's attributes.
	function inline(ids: number[], depth: number): Token[] {
		const result: Token[] = [];
		for (let k = 0; k < ids.length; k++) {
			const id = ids[k];
			if (kind(id) !== 'text') {
				result.push(convert(id, depth));
				continue;
			}
			const start = nodes.start_at(id);
			let end = nodes.end_at(id);
			while (
				k + 1 < ids.length &&
				kind(ids[k + 1]) === 'text' &&
				nodes.start_at(ids[k + 1]) === end
			) {
				end = nodes.end_at(ids[++k]);
			}
			const text = source.slice(start, end);
			let cursor = 0;
			function plain(until: number) {
				const raw = text.slice(cursor, until);
				if (raw) result.push({ type: 'text', raw, text: raw });
			}
			for (const match of text.matchAll(create_wikilink_pattern())) {
				plain(match.index);
				const [raw, embed, target, alias] = match;
				result.push({
					type: 'wikilink',
					raw,
					embed: Boolean(embed),
					target: target.trim(),
					alias: alias?.trim() ?? null,
					text: alias ?? target,
					source_line: line_at(start + match.index),
				});
				cursor = match.index + raw.length;
			}
			plain(text.length);
		}
		return result;
	}

	function convert(i: number, depth: number): Token {
		const raw = raw_at(i);
		const text = source.slice(
			nodes.value_start_at(i),
			nodes.value_end_at(i),
		);
		const meta = nodes.metadata_at(i) ?? {};
		const name = kind(i);
		const nested = () => inline(children(i), depth + 1);
		const blocks = () =>
			children(i).map((c) => convert(c, depth + 1));
		const literal = { type: 'pfm_literal', raw, text: raw };
		if (depth > 96) return literal;
		switch (name) {
			case 'heading':
				return {
					type: 'heading',
					raw,
					depth: nodes.extra_at(i),
					text,
					tokens: nested(),
				};
			case 'paragraph':
				return {
					type: 'paragraph',
					raw,
					text: raw,
					tokens: nested(),
				};
			case 'strong_emphasis':
				return { type: 'strong', raw, text, tokens: nested() };
			case 'emphasis':
				return { type: 'em', raw, text, tokens: nested() };
			case 'superscript':
			case 'subscript':
				return {
					type: 'pfm_script',
					raw,
					text,
					sup: name === 'superscript',
					tokens: nested(),
				};
			case 'strikethrough':
				return { type: 'del', raw, text, tokens: nested() };
			case 'text':
			case 'soft_break':
				return { type: 'text', raw, text: raw };
			case 'hard_break':
				return { type: 'br', raw };
			case 'thematic_break':
				return { type: 'hr', raw };
			case 'code_span':
				return { type: 'codespan', raw, text };
			case 'code_fence':
				return {
					type: 'code',
					raw,
					text,
					lang: source.slice(meta.info_start, meta.info_end).trim(),
				};
			case 'definition':
				return {
					type: 'def',
					raw,
					tag: text,
					href: meta.href,
					title: meta.title ?? '',
				};
			case 'link':
			case 'image': {
				const href = name === 'link' ? meta.href : meta.src;
				if (typeof href !== 'string')
					return { type: 'text', raw, text: raw };
				return {
					type: name,
					raw,
					text,
					href,
					title: meta.title ?? null,
					tokens: nested(),
					source_line: line_at(nodes.start_at(i)),
				};
			}
			case 'block_quote':
				return {
					type: 'blockquote',
					raw,
					text: raw,
					tokens: blocks(),
				};
			case 'list': {
				const loose = !meta.tight;
				const items = children(i).map((item): Tokens.ListItem => {
					const checked = nodes.metadata_at(item)?.checked;
					const task = typeof checked === 'boolean';
					// Tight lists have bare inline children followed by any
					// nested blocks. Marked expects blocks for every list item.
					const ids = children(item);
					const split = ids.findIndex((c) =>
						[
							'paragraph',
							'list',
							'block_quote',
							'code_fence',
							'heading',
							'table',
							'thematic_break',
							'directive_container',
							'directive_leaf',
						].includes(kind(c)),
					);
					const count = split === -1 ? ids.length : split;
					const tokens = ids
						.slice(count)
						.map((c) => convert(c, depth + 1));
					if (count || (task && tokens[0]?.type !== 'paragraph')) {
						tokens.unshift({
							type: 'paragraph',
							raw: raw_at(item),
							text: '',
							tokens: inline(ids.slice(0, count), depth + 1),
						});
					}
					if (task && 'tokens' in tokens[0])
						tokens[0].tokens?.unshift({
							type: 'checkbox',
							raw: '',
							checked,
						});
					return {
						type: 'list_item',
						raw: raw_at(item),
						text: raw_at(item),
						loose,
						checked,
						task,
						tokens,
					};
				});
				return {
					type: 'list',
					raw,
					ordered: meta.ordered,
					start: meta.ordered ? meta.start : '',
					loose,
					items,
				};
			}
			case 'table': {
				const align = meta.alignments.map((a: string) =>
					a === 'none' ? null : a,
				);
				const [header, ...rows] = children(i).map((row, r) =>
					children(row).map((cell, c) => ({
						text: raw_at(cell),
						tokens: inline(children(cell), depth + 1),
						header: r === 0,
						align: align[c],
					})),
				);
				return { type: 'table', raw, align, header, rows };
			}
			case 'directive_label':
				return { type: 'paragraph', raw, text, tokens: nested() };
			case 'directive_inline':
			case 'directive_leaf':
			case 'directive_container':
				return {
					type: 'pfm_directive',
					raw,
					form: name,
					name: meta.name,
					args: meta.args ?? {},
					text,
					tokens: name === 'directive_inline' ? nested() : blocks(),
				};
			default:
				return literal;
		}
	}

	return children(0).map((i) => {
		const token = convert(i, 0);
		const start_line = line_at(nodes.start_at(i));
		const end_line = Math.max(
			start_line,
			line_at(nodes.end_at(i) - 1),
		);
		return { token, raw: token.raw, start_line, end_line };
	});
}

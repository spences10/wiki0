import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import {
	chunk_blocks,
	chunk_plain_text,
	lex_blocks,
	type DocumentChunk,
} from './chunks.js';
import { read_config } from './config.js';
import { document_kind, parse_document } from './documents.js';
import {
	list_all_project_files,
	list_project_files,
} from './files.js';
import {
	numbered_references,
	read_header_lifecycle,
	type HeaderLifecycle,
} from './lifecycle.js';
import {
	anchors_from_blocks,
	link_resolver,
	links_from_blocks,
	type Anchor,
	type ExtractedLink,
} from './links.js';
import { parse_markdown } from './markdown.js';
import { pfm_blocks } from './pfm.js';
import { index_schema_version } from './schema.js';
import {
	open_index,
	open_index_readonly,
	resolve_index,
	resolve_project_root,
	type WikiDatabase,
} from './storage.js';
import type {
	IndexResult,
	IndexStatus,
	WikiFrontmatter,
} from './types.js';

export const current_index_schema_version = index_schema_version;
export const current_index_package_version = read_package_version();

type DocumentMeta = {
	status: string | null;
	doc_type: string | null;
	doc_date: string | null;
	priority: number;
	aliases: string[];
	tags: string[];
	supersedes: string[];
	superseded_by: string | null;
	// Paths this document partly replaces (from body headers such as
	// `Supersedes:` or `Amends:`).
	amends: string[];
};

type IndexedDocument = {
	path: string;
	kind: string;
	title: string;
	text: string;
	content_hash: string;
	modified_at: string;
	line_count: number;
	meta: DocumentMeta;
	chunks: DocumentChunk[];
	links: ExtractedLink[];
	anchors: Anchor[];
	header: HeaderLifecycle;
};

export async function index_wiki(root = '.'): Promise<IndexResult> {
	const project_root = resolve_project_root(root);
	const config = read_config(project_root);
	const warnings: string[] = [];
	const documents: IndexedDocument[] = [];
	for (const path of list_project_files(project_root, config)) {
		const document = await read_project_document(
			project_root,
			path,
			warnings,
			config.pfm,
		);
		if (document) documents.push(document);
	}

	const resolve_link = link_resolver(
		documents.map((document) => ({
			path: document.path,
			title: document.title,
			aliases: document.meta.aliases,
			anchors: document.anchors,
			line_count: document.line_count,
		})),
		list_all_project_files(project_root),
	);
	apply_header_lifecycle(documents, resolve_link);

	const db_path = resolve_index(project_root).index_path;
	const db = open_index(project_root);
	const indexed_at = new Date().toISOString();
	let link_count = 0;
	let chunk_count = 0;
	db.exec('BEGIN');
	try {
		// The index is a cache, so each run rebuilds it from the files.
		db.exec(
			'DELETE FROM fts_chunks; DELETE FROM page_chunks; DELETE FROM links; DELETE FROM anchors; DELETE FROM pages;',
		);
		const insert_page = db.prepare(`
			INSERT INTO pages (
				path, title, body, content_hash, modified_at, line_count,
				kind, status, doc_type, doc_date, priority, aliases, tags,
				supersedes, superseded_by, amends
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		const insert_link = db.prepare(`
			INSERT INTO links (
				from_page_id, from_path, line, kind, raw_text, target, alias,
				to_path, to_anchor, status, quality, candidates
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		const insert_anchor = db.prepare(`
			INSERT INTO anchors (page_id, path, kind, slug, text, depth, line)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`);
		const insert_chunk = db.prepare(`
			INSERT INTO page_chunks (
				page_id, path, title, heading, depth, breadcrumb, body,
				start_line, end_line, sequence, page_priority, page_status,
				page_tags
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		const insert_chunk_fts = db.prepare(
			'INSERT INTO fts_chunks (chunk_id, path, title, heading, breadcrumb, aliases, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
		);

		for (const document of documents) {
			const { meta } = document;
			const page_id = insert_page.run(
				document.path,
				document.title,
				document.text,
				document.content_hash,
				document.modified_at,
				document.line_count,
				document.kind,
				meta.status,
				meta.doc_type,
				meta.doc_date,
				meta.priority,
				JSON.stringify(meta.aliases),
				JSON.stringify(meta.tags),
				JSON.stringify(meta.supersedes),
				meta.superseded_by,
				JSON.stringify(meta.amends),
			).lastInsertRowid;

			for (const link of document.links) {
				const resolved = resolve_link(document.path, link);
				if (resolved.status === 'external') continue;
				insert_link.run(
					page_id,
					document.path,
					resolved.line,
					resolved.kind,
					resolved.raw,
					resolved.target,
					resolved.alias,
					resolved.to_path,
					resolved.to_anchor,
					resolved.status,
					resolved.quality,
					JSON.stringify(resolved.candidates),
				);
				link_count += 1;
			}
			for (const anchor of document.anchors) {
				insert_anchor.run(
					page_id,
					document.path,
					anchor.kind,
					anchor.slug,
					anchor.text,
					anchor.depth,
					anchor.line,
				);
			}

			for (const chunk of document.chunks) {
				const breadcrumb = chunk.breadcrumb.join(' > ');
				const chunk_id = insert_chunk.run(
					page_id,
					document.path,
					document.title,
					chunk.heading,
					chunk.depth,
					breadcrumb,
					chunk.body,
					chunk.start_line,
					chunk.end_line,
					chunk.sequence,
					meta.priority,
					meta.status,
					JSON.stringify(meta.tags),
				).lastInsertRowid;
				insert_chunk_fts.run(
					chunk_id,
					document.path,
					document.title,
					chunk.heading,
					breadcrumb,
					meta.aliases.join(' '),
					chunk.body,
				);
				chunk_count += 1;
			}
		}

		set_meta(db, 'indexed_at', indexed_at);
		set_meta(db, 'schema_version', String(index_schema_version));
		set_meta(db, 'package_version', current_index_package_version);
		set_meta(db, 'warnings', JSON.stringify(warnings));
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	} finally {
		db.close();
	}

	return {
		root: project_root,
		db_path,
		page_count: documents.length,
		chunk_count,
		link_count,
		warnings,
		indexed_at,
		schema_version: index_schema_version,
		package_version: current_index_package_version,
	};
}

async function read_project_document(
	root: string,
	path: string,
	warnings: string[],
	pfm: string[],
): Promise<IndexedDocument | null> {
	const kind = document_kind(path, pfm);
	if (kind === 'unsupported') {
		warnings.push(`${path}: unsupported file type, skipped`);
		return null;
	}
	const absolute_path = join(root, path);
	const bytes = readFileSync(absolute_path);
	const content_hash = createHash('sha256')
		.update(bytes)
		.digest('hex');
	const modified_at = statSync(absolute_path).mtime.toISOString();
	const fallback_title = basename(path, extname(path));

	if (kind === 'markdown' || kind === 'pfm') {
		const source = bytes.toString('utf-8').replace(/\r\n?/gu, '\n');
		let frontmatter: WikiFrontmatter = {};
		let content = source;
		try {
			const parsed = parse_markdown(source);
			frontmatter = parsed.frontmatter;
			content = parsed.content;
		} catch (error) {
			warnings.push(`${path}: ${(error as Error).message}`);
			const block = source.match(/^---\n[\s\S]*?\n---[ \t]*\n?/u);
			if (block) content = source.slice(block[0].length);
		}
		const line_offset = count_lines_before(source, content);
		const blocks =
			kind === 'pfm'
				? pfm_blocks(content, line_offset)
				: lex_blocks(content, line_offset);
		const anchors = anchors_from_blocks(blocks);
		const title =
			string_value(frontmatter.title) ??
			(kind === 'pfm'
				? anchors.find((a) => a.kind === 'heading' && a.depth === 1)
						?.text
				: first_h1(chunk_blocks(content, '', line_offset, blocks))) ??
			fallback_title;
		const header = read_header_lifecycle(content, line_offset);
		const meta = document_meta(frontmatter);
		meta.status ??= header.status;
		return {
			path,
			kind,
			title,
			text: content,
			content_hash,
			modified_at,
			line_count: source.split('\n').length,
			meta,
			chunks: chunk_blocks(content, title, line_offset, blocks),
			links: links_from_blocks(blocks, frontmatter),
			anchors,
			header,
		};
	}

	const parsed = await parse_document(absolute_path);
	warnings.push(
		...parsed.warnings.map((warning) => `${path}: ${warning}`),
	);
	const title = parsed.title ?? fallback_title;
	return {
		path,
		kind,
		title,
		text: parsed.text,
		content_hash,
		modified_at,
		line_count: parsed.text.split('\n').length,
		meta: document_meta({}),
		chunks: chunk_plain_text(parsed.text, title),
		links: [],
		anchors: [],
		header: { status: null, references: [] },
	};
}

// Turns body header references into lifecycle links between indexed
// documents. `Superseded by` on the old doc is a full replacement;
// `Supersedes`/`Amends` on the new doc may cover only part of the old
// one, so they count as amendments.
function apply_header_lifecycle(
	documents: IndexedDocument[],
	resolve_link: ReturnType<typeof link_resolver>,
): void {
	const by_path = new Map(
		documents.map((document) => [document.path, document]),
	);
	const paths = [...by_path.keys()];
	for (const document of documents) {
		for (const reference of document.header.references) {
			const targets = new Set<string>();
			for (const link of document.links) {
				if (link.line !== reference.line) continue;
				const resolved = resolve_link(document.path, link);
				if (resolved.to_path && by_path.has(resolved.to_path)) {
					targets.add(resolved.to_path);
				}
			}
			for (const path of numbered_references(
				reference.text,
				document.path,
				paths,
			)) {
				targets.add(path);
			}
			targets.delete(document.path);
			for (const target of targets) {
				if (reference.relation === 'superseded_by') {
					document.meta.superseded_by ??= target;
				} else if (reference.relation === 'amended_by') {
					by_path.get(target)?.meta.amends.push(document.path);
				} else {
					document.meta.amends.push(target);
				}
			}
		}
		document.meta.amends = [...new Set(document.meta.amends)];
	}
}

function document_meta(frontmatter: WikiFrontmatter): DocumentMeta {
	return {
		status: string_value(frontmatter.status)?.toLowerCase() ?? null,
		doc_type: string_value(frontmatter.type)?.toLowerCase() ?? null,
		doc_date: string_value(frontmatter.date),
		priority:
			typeof frontmatter.priority === 'number' &&
			Number.isFinite(frontmatter.priority)
				? frontmatter.priority
				: 0,
		aliases: string_list(frontmatter.aliases),
		tags: string_list(frontmatter.tags),
		supersedes: string_list(frontmatter.supersedes),
		superseded_by: string_value(frontmatter.superseded_by),
		amends: [],
	};
}

function first_h1(chunks: DocumentChunk[]): string | null {
	return chunks.find((chunk) => chunk.depth === 1)?.heading ?? null;
}

function count_lines_before(source: string, content: string): number {
	const prefix = source.slice(0, source.length - content.length);
	return prefix.split('\n').length - 1;
}

function string_value(value: unknown): string | null {
	return typeof value === 'string' && value.trim().length > 0
		? value.trim()
		: null;
}

function string_list(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.filter(
			(item): item is string =>
				typeof item === 'string' && item.trim().length > 0,
		);
	}
	const single = string_value(value);
	return single ? [single] : [];
}

function set_meta(
	db: WikiDatabase,
	key: string,
	value: string,
): void {
	db.prepare(
		`INSERT INTO wiki_meta (key, value, updated_at)
		VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET
			value = excluded.value,
			updated_at = datetime('now')`,
	).run(key, value);
}

export function index_status(root = '.'): IndexStatus {
	const project_root = resolve_project_root(root);
	const db_path = resolve_index(project_root).index_path;
	const config = read_config(project_root);
	const file_paths = list_project_files(project_root, config).filter(
		(path) => document_kind(path) !== 'unsupported',
	);
	const db = open_index_readonly(project_root);
	if (!db) {
		return {
			root: project_root,
			db_path,
			exists: existsSync(db_path),
			indexed_at: null,
			schema_version: null,
			current_schema_version: index_schema_version,
			package_version: null,
			current_package_version: current_index_package_version,
			page_count: file_paths.length,
			indexed_page_count: 0,
			stale: true,
			reasons: [
				existsSync(db_path)
					? 'schema-version-mismatch'
					: 'missing-index',
			],
			changes: { new: file_paths, modified: [], deleted: [] },
			warnings: [],
		};
	}

	const meta = new Map(
		(
			db.prepare('SELECT key, value FROM wiki_meta').all() as {
				key: string;
				value: string;
			}[]
		).map((row) => [row.key, row.value]),
	);
	const indexed_hashes = new Map(
		(
			db
				.prepare('SELECT path, kind, content_hash FROM pages')
				.all() as {
				path: string;
				content_hash: string;
				kind: string;
			}[]
		).map((row) => [row.path, row]),
	);
	db.close();

	const indexed_at = meta.get('indexed_at') ?? null;
	const package_version = meta.get('package_version') ?? null;
	const reasons: string[] = [];
	if (!indexed_at) reasons.push('never-indexed');
	if (package_version !== current_index_package_version) {
		reasons.push('package-version-mismatch');
	}
	const current_paths = new Set(file_paths);
	const changes: IndexStatus['changes'] = {
		new: [],
		modified: [],
		deleted: [],
	};
	for (const path of indexed_hashes.keys()) {
		if (!current_paths.has(path)) changes.deleted.push(path);
	}
	for (const path of file_paths) {
		const indexed_hash = indexed_hashes.get(path);
		if (!indexed_hash) {
			changes.new.push(path);
			continue;
		}
		const current_hash = createHash('sha256')
			.update(readFileSync(join(project_root, path)))
			.digest('hex');
		if (
			current_hash !== indexed_hash.content_hash ||
			document_kind(path, config.pfm) !== indexed_hash.kind
		)
			changes.modified.push(path);
	}
	if (changes.new.length > 0) reasons.push('new-pages');
	if (changes.modified.length > 0) reasons.push('modified-pages');
	if (changes.deleted.length > 0) reasons.push('deleted-pages');

	return {
		root: project_root,
		db_path,
		exists: true,
		indexed_at,
		schema_version: index_schema_version,
		current_schema_version: index_schema_version,
		package_version,
		current_package_version: current_index_package_version,
		page_count: file_paths.length,
		indexed_page_count: indexed_hashes.size,
		stale: reasons.length > 0,
		reasons,
		changes,
		// Warnings from the last index run (bad frontmatter, skipped files).
		warnings: JSON.parse(meta.get('warnings') ?? '[]') as string[],
	};
}

function read_package_version(): string {
	try {
		const package_json = JSON.parse(
			readFileSync(
				new URL('../package.json', import.meta.url),
				'utf-8',
			),
		) as { version?: string };
		return package_json.version ?? '0.0.0';
	} catch {
		return '0.0.0';
	}
}

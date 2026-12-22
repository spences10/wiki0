import { expect, it } from 'vite-plus/test';
import {
	list_documents,
	list_links,
	read_document,
} from './catalog.js';
import { index_status, index_wiki } from './indexer.js';
import { search } from './search.js';
import { make_wiki_root, write_doc } from './test-utils.js';

it('only parses included PFM files and explicitly selected Markdown as PFM', async () => {
	const root = make_wiki_root();
	const source =
		'# *First*\n\nIndented\n===\n\n    [see](../guide.svx#setup)';
	write_doc(root, 'posts/intro.md', source);
	write_doc(root, 'plain.md', source);
	write_doc(
		root,
		'guide.svx',
		'---\ntitle: Guide\n---\n\n# Guide\n\n## *Setup*\n\n:::callout(kind=tip)\nSee [[plain.md]] and [intro](posts/intro.md).\n:::\n\n```txt\n# Fake\n[[missing]]\n```\n',
	);
	expect((await index_wiki(root)).page_count).toBe(2);
	const include = 'include = ["**/*.md", "**/*.svx"]\n';
	write_doc(root, 'wiki0.toml', include + 'pfm = ["posts/**/*.md"]');
	expect((await index_wiki(root)).page_count).toBe(3);
	expect(index_status(root).stale).toBe(false);
	expect(read_document('plain.md', root)?.pfm_blocks).toBeUndefined();
	expect(read_document('posts/intro.md', root)).toMatchObject({
		kind: 'pfm',
		source,
	});
	expect(list_links('plain.md', root)).toEqual([]);
	expect(list_links('posts/intro.md', root)).toMatchObject([
		{
			line: 6,
			to: 'guide.svx',
			to_anchor: 'setup',
			link_status: 'resolved',
		},
	]);
	const guide = read_document('guide.svx', root)!;
	expect(guide.body_start_line).toBe(5);
	expect(guide.frontmatter).toEqual({ title: 'Guide' });
	expect(
		list_documents(root).find((doc) => doc.path === 'guide.svx')
			?.headings,
	).toMatchObject([
		{ line: 5, slug: 'guide' },
		{ line: 7, slug: 'setup' },
	]);
	expect(list_links('guide.svx', root)).toMatchObject([
		{ line: 10, to: 'plain.md' },
		{ line: 10, to: 'posts/intro.md' },
	]);
	expect(search('callout', root).results[0]?.path).toBe('guide.svx');
	write_doc(root, 'wiki0.toml', include);
	expect(index_status(root).changes.modified).toEqual([
		'posts/intro.md',
	]);
});

it('resolves extensionless PFM targets only when included, preferring .md', async () => {
	const root = make_wiki_root();
	write_doc(root, 'index.md', '[[guide]] and [guide](guide)');
	write_doc(
		root,
		'guide.pfm',
		'# *Read me*\n\n## Next\n\nRead this.',
	);
	await index_wiki(root);
	expect(
		list_links('index.md', root)?.map((l) => l.link_status),
	).toEqual(['missing-file', 'missing-file']);
	write_doc(root, 'wiki0.toml', 'include = ["**/*.md", "**/*.pfm"]');
	await index_wiki(root);
	expect(read_document('guide', root)).toMatchObject({
		path: 'guide.pfm',
		title: 'Read me',
	});
	expect(list_links('index.md', root)?.map((l) => l.to)).toEqual([
		'guide.pfm',
		'guide.pfm',
	]);
	write_doc(root, 'guide.md', '# Plain');
	await index_wiki(root);
	expect(read_document('guide', root)?.path).toBe('guide.md');
	expect(list_links('index.md', root)?.map((l) => l.to)).toEqual([
		'guide.md',
		'guide.md',
	]);
});

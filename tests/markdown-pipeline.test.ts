import { describe, expect, it } from 'vitest';
import { transformMarkdownInbound, transformMarkdownOutbound } from '../src/transforms/markdown-pipeline';

describe('markdown and static-site transform pipeline', () => {
	it('rewrites wikilinks, nested asset embeds, multiline comments, and callouts with inline code while preserving code fences', () => {
		const input = [
			'---',
			'title: Demo',
			'---',
			'See [[guides/Install Guide|Install]], ![[charts/diagram.png|600]], and ![[logo.png]].',
			'Keep inline `[[NotALink]]` intact.',
			'%%multiline',
			'hidden comment%%',
			'> [!tip] Run `npm run check` first',
			'> Works cleanly.',
			'````md',
			'```',
			'[[InsideFence]] and ![[ignored.png]]',
			'```',
			'````',
		].join('\n');

		const out = transformMarkdownOutbound(input, {
			profile: 'github-commonmark',
			noteRelativePath: 'blog/post.md',
			assetRemoteDir: 'assets',
		});

		expect(out.rewrittenLinks).toBe(1);
		expect(out.rewrittenEmbeds).toBe(2);
		expect(out.referencedAssets).toEqual(['charts/diagram.png', 'logo.png']);
		expect(out.content).toContain('[Install](../guides/Install%20Guide.md)');
		expect(out.content).toContain('![diagram.png](../charts/diagram.png)');
		expect(out.content).toContain('![logo.png](../assets/logo.png)');
		expect(out.content).toContain('`[[NotALink]]`');
		expect(out.content).not.toContain('hidden comment');
		expect(out.content).toContain('> [!TIP]\n> **Run `npm run check` first**');
		expect(out.content).toContain('[[InsideFence]] and ![[ignored.png]]');
	});

	it('reverses routed remote assets on inbound pull while leaving frontmatter, custom alt/subfolders, and inline code untouched', () => {
		const remote = [
			'---',
			'cover: ![cover](../assets/cover.png)',
			'---',
			'Look at ![logo.png](../assets/logo.png), ![Architecture](../assets/charts/diagram.png), `![code](../assets/code.png)`, and ![ext](https://example.com/a.png).',
		].join('\n');
		const back = transformMarkdownInbound(remote, {
			profile: 'quartz-astro',
			noteRelativePath: 'blog/post.md',
			assetRemoteDir: 'assets',
		});
		expect(back).toContain('cover: ![cover](../assets/cover.png)');
		expect(back).toContain('![[assets/logo.png]]');
		expect(back).toContain('![Architecture](../assets/charts/diagram.png)');
		expect(back).toContain('`![code](../assets/code.png)`');
		expect(back).toContain('![ext](https://example.com/a.png)');
	});

	it('returns raw content untouched when profile is none', () => {
		const raw = '[[Link]] ![[pic.png]] %%keep%%';
		const out = transformMarkdownOutbound(raw, {
			profile: 'none',
			noteRelativePath: 'note.md',
			assetRemoteDir: 'assets',
		});
		expect(out.content).toBe(raw);
		expect(out.rewrittenLinks).toBe(0);
	});
});

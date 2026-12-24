const EXECUTABLE_FENCE_LANG_RE =
	/^(?:dataview(?:js)?|templater|customjs|meta-bind[\w-]*|execute-[\w-]+|buttons|tasks|run-[\w-]+)$/i;

/**
 * Escapes inline Markdown control characters in untrusted remote metadata
 * (commit messages, author names, issue titles, labels).
 */
export function escapeInlineMarkdownText(input: string): string {
	return input
		.replace(/[\r\n\t]+/g, ' ')
		.replace(/[^\S ]+/g, '')
		.replace(/([\\`[\]<>|])/g, '\\$1')
		.trim();
}

/**
 * Neutralizes executable Obsidian plugin directives and remote tracking images
 * inside untrusted remote Markdown (e.g. GitHub/GitLab/Forgejo issue bodies).
 */
export function sanitizeUntrustedRemoteMarkdown(markdown: string): string {
	const normalized = markdown.replace(/\r\n/g, '\n');
	const lines = normalized.split('\n');
	const out: string[] = [];
	let fenceChar: '`' | '~' | null = null;
	let fenceLen = 0;

	for (const line of lines) {
		if (fenceChar !== null) {
			const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
			if (closeMatch) {
				const marker = closeMatch[1] ?? '';
				const ch = marker[0] === '~' ? '~' : '`';
				if (ch === fenceChar && marker.length >= fenceLen) {
					fenceChar = null;
					fenceLen = 0;
				}
			}
			out.push(line);
			continue;
		}

		const openMatch = /^([ ]{0,3})(`{3,}|~{3,})([ \t]*)(\S+)?(.*)$/.exec(line);
		if (openMatch) {
			const indent = openMatch[1] ?? '';
			const marker = openMatch[2] ?? '';
			const rest = `${openMatch[3] ?? ''}${openMatch[4] ?? ''}${openMatch[5] ?? ''}`;
			const ch = marker[0] === '~' ? '~' : '`';
			if (!(ch === '`' && rest.includes('`'))) {
				fenceChar = ch;
				fenceLen = marker.length;
				const lang = (openMatch[4] ?? '').trim();
				if (lang && EXECUTABLE_FENCE_LANG_RE.test(lang)) {
					out.push(`${indent}${marker}text`);
				} else {
					out.push(line);
				}
				continue;
			}
		}

		// Neutralize inline Dataview JS (`$=...`) and Templater (`<%`) directives.
		let safeLine = line.replace(/`(\$=[^`]*)`/g, '`\\$1`');
		safeLine = safeLine.replace(/<%/g, '&lt;%');
		// Convert remote HTTP(S) image embeds to non-auto-loading links to avoid tracking pixels.
		safeLine = safeLine.replace(
			/!\[([^\]]*)\]\((https?:\/\/[^)\s]+(?:\s+"[^"]*")?)\)/gi,
			(_m, alt: string, url: string) => {
				const cleanAlt = alt.trim() || 'external image';
				return `[Image: ${cleanAlt}](${url})`;
			},
		);
		// Neutralize raw HTML <img> tags pointing to remote hosts.
		safeLine = safeLine.replace(/<img\b[^>]*>/gi, '[External image removed]');
		out.push(safeLine);
	}

	return out.join('\n');
}

/** What a commit message by GitWeave says about files that lost their path. */
export interface CommitClaim {
	/** The commit deleted files, or may have done so. */
	deletes: boolean;
	renames: boolean;
}

/** Reads the summary in a commit message that GitWeave wrote. `null` for any other commit. */
export function readCommitClaim(message: string, template: string): CommitClaim | null {
	const start = template.indexOf('{{summary}}');
	if (start === -1) {
		return null;
	}
	const toPattern = (text: string): string =>
		text
			.split(/\{\{(?:mapping|timestamp|summary)\}\}/)
			.map((fixed) => fixed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
			.join('.*');
	const part = '(?:->|[+~-]|merge )\\d+';
	const pattern = new RegExp(
		`^${toPattern(template.slice(0, start))}(${part}(?:, ${part})*)${toPattern(template.slice(start + '{{summary}}'.length))}$`,
	);
	const summary = pattern.exec(message.trim())?.[1];
	if (summary === undefined) {
		return null;
	}
	const parts = summary.split(', ');
	return {
		// Up to version 0.1.3, a file that was deleted to resolve a conflict counted only as merged.
		deletes: parts.some((item) => /^(?:-|merge )\d/.test(item)),
		renames: parts.some((item) => item.startsWith('->')),
	};
}

/** Whether a file can have lost its path in a commit, by deletion or renaming, as far as the message tells. */
export function mayRemovePaths(message: string, template: string): boolean {
	const claim = readCommitClaim(message, template);
	return !claim || claim.deletes || claim.renames;
}

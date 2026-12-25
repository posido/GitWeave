import { getLanguage } from 'obsidian';
import type { LocalePreference, PlannedOperationKind } from '../types';
import { de } from './de';
import { en, type TranslationKey } from './en';

export type { TranslationKey };

export function resolveActiveLocale(preference: LocalePreference): 'en' | 'de' {
	if (preference === 'de') {
		return 'de';
	}
	if (preference === 'en') {
		return 'en';
	}
	const appLang = (getLanguage() || 'en').toLowerCase();
	return appLang.startsWith('de') ? 'de' : 'en';
}

export function translate(
	preference: LocalePreference,
	key: TranslationKey,
	vars?: Record<string, string | number>,
): string {
	const locale = resolveActiveLocale(preference);
	const dict = locale === 'de' ? de : en;
	const text: string = dict[key];
	if (!vars) {
		return text;
	}
	// Single pass, so a value that itself contains `{{name}}` is never substituted again.
	return text.replace(/\{\{(\w+)\}\}/g, (placeholder, varName: string) =>
		Object.prototype.hasOwnProperty.call(vars, varName) ? String(vars[varName]) : placeholder,
	);
}

export function getOperationBadgeLabel(locale: LocalePreference, kind: PlannedOperationKind): string {
	switch (kind) {
		case 'push-create':
		case 'pull-create':
			return translate(locale, 'badgeCreate');
		case 'push-update':
		case 'pull-update':
			return translate(locale, 'badgeUpdate');
		case 'push-delete':
		case 'pull-delete':
			return translate(locale, 'badgeDelete');
		case 'push-rename':
		case 'pull-rename':
			return translate(locale, 'badgeRename');
		case 'three-way-merge':
			return translate(locale, 'badgeMerge');
		case 'conflict':
			return translate(locale, 'badgeConflict');
		case 'excluded-by-gate':
			return translate(locale, 'badgeExcluded');
		case 'blocked-by-secret':
			return translate(locale, 'badgeSecret');
		case 'unstaged-skip':
			return translate(locale, 'badgeUnstaged');
		case 'unchanged':
			return '';
	}
}

function parseDate(input: Date | string): Date | null {
	const parsed = input instanceof Date ? input : new Date(input);
	return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function formatLocalTime(input: Date | string, preference: LocalePreference): string {
	const parsed = parseDate(input);
	if (!parsed) {
		return typeof input === 'string' ? input.slice(11, 16) : '';
	}
	const loc = resolveActiveLocale(preference) === 'de' ? 'de-DE' : 'en-US';
	return new Intl.DateTimeFormat(loc, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(parsed);
}

export function formatLocalDate(input: Date | string, preference: LocalePreference): string {
	const parsed = parseDate(input);
	if (!parsed) {
		return typeof input === 'string' ? input.slice(0, 10) : '';
	}
	const loc = resolveActiveLocale(preference) === 'de' ? 'de-DE' : 'en-US';
	return new Intl.DateTimeFormat(loc, { year: 'numeric', month: '2-digit', day: '2-digit' }).format(parsed);
}

export function formatLocalDateTime(input: Date | string, preference: LocalePreference): string {
	const parsed = parseDate(input);
	if (!parsed) {
		return typeof input === 'string' ? input.slice(0, 16).replace('T', ' ') : '';
	}
	const loc = resolveActiveLocale(preference) === 'de' ? 'de-DE' : 'en-US';
	return new Intl.DateTimeFormat(loc, {
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	}).format(parsed);
}

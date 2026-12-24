import obsidianmd from 'eslint-plugin-obsidianmd';
import { globalIgnores, defineConfig } from 'eslint/config';

export default defineConfig(
	globalIgnores([
		'node_modules',
		'dist',
		'esbuild.config.mjs',
		'versions.json',
		'main.js',
		'package-lock.json',
		'tsconfig.json',
		'.100x',
		'verify',
		'coverage',
		'scripts/**',
	]),
	{
		files: ['**/*.{ts,mts,cts,tsx}'],
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ['eslint.config.mts'],
				},
				tsconfigRootDir: import.meta.dirname,
			},
		},
	},
	...obsidianmd.configs.recommendedWithLocalesEn,
	{
		files: ['manifest.json'],
		rules: {
			'obsidianmd/validate-manifest': ['error', { checkId: true }],
		},
	},
	{
		files: ['src/i18n/en.ts'],
		rules: {
			'obsidianmd/ui/sentence-case-locale-module': 'error',
		},
	},
);

# Contributing to GitWeave

Contributions, bug reports, and provider improvements are welcome once the repository is public under the MIT license.

## Local setup

Requirements: Node.js 22 or newer and npm.

```sh
npm install
npm run check
```

Every pull request must pass `npm run check` with zero warnings and zero `npm audit` vulnerabilities:

- `npm run lint` (`eslint-plugin-obsidianmd` at `--max-warnings=0`)
- `npm run lint:css` (`stylelint-config-obsidianmd` at `--max-warnings=0`)
- `npm test` (Vitest unit and integration tests)
- `npm run build` (TypeScript type check and deterministic `esbuild` output)
- `npm run audit:scorecard` (reproducible `main.js` SHA-256 and zero forbidden capability tokens)
- `npm run verify:properties` (formal explicit-state models in `scripts/verify/`)

## Coding constraints for Obsidian Scorecard compliance

- Keep runtime `dependencies` in `package.json` empty.
- Never import Node built-in modules (`fs`, `path`, `os`, `child_process`, `http`, `crypto`) inside `src/`.
- Never call `atob`, `btoa`, `localStorage`, `sessionStorage`, `navigator.clipboard`, `console.log`, `vault.delete`, `eval`, or `new Function` inside `src/`.
- Keep `GitWeaveSettingTab` declarative with `getSettingDefinitions()` only (`minAppVersion: 1.13.0`).
- Keep English locale strings in `src/i18n/en.ts` in Sentence case and German locale strings in `src/i18n/de.ts` natural and factual.
- Avoid `!important`, `:has()`, named colors, and duplicate declarations in `styles.css`.

## Release and Obsidian Community checklist

Before publishing a public release and submitting to `obsidianmd/obsidian-releases`:

1. Make the GitHub repository public under the MIT license, then run `npm run repo:protect`. This activates `Protect main` (squash PRs, linear history, required `verify` check, CodeQL) and `Protect release tags`.
2. Verify that `fundingUrl` in `manifest.json` (`https://github.com/sponsors/posido`) returns HTTP 200. Remove `fundingUrl` before submission if GitHub Sponsors is not active yet.
3. Tag releases with bare semver matching `manifest.json` (for example `0.1.0`, never `v0.1.0`). `.github/workflows/release.yml` validates tag and manifest alignment and creates a draft release. It attaches `actions/attest@v4` provenance for `main.js`, `manifest.json`, and `styles.css`, and uploads only those three files.

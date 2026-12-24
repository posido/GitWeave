# GitWeave

GitWeave syncs your entire Obsidian vault or selected folders with GitHub, GitLab, and Forgejo/Gitea repositories over HTTPS. It works on desktop and mobile with zero local `git` binary, zero external runtime dependencies, and zero shell or raw filesystem access.

## Features

- Whole vault or multi-folder mappings: sync one folder, several independent folders, or your full vault across multiple repositories and branches. Per-folder exclude rules live in an optional `gitweave.ignore` file inside each mapped folder.
- Atomic single-commit sync: GitWeave uses the GitHub Git Data API, GitLab batch commits API, and Forgejo/Gitea 1.18+ batch contents API. Each sync lands as one commit with rename detection.
- Sidebar source control and dry-run diff preview: stage or unstage individual notes and switch mappings or targets. Enter commit messages, inspect unified diffs before upload, and review recent activity.
- Note history without a `.git` folder: browse remote commit history per note on desktop and mobile. Compare any revision against your buffer, then restore with a backup snapshot or save a copy.
- Pre-push secret guard and privacy gate: GitWeave scans staged outbound notes for leaked tokens, API keys, and PEM private keys before upload. Frontmatter gates (`sync: false`, `private: true`, optional `publish: true`) exclude private notes, and private blocks (`%%private ... %%` or `<!-- gitweave:private -->...<!-- /gitweave:private -->`) strip on push while local files stay untouched.
- Crash-safe sync journal and 3-way merge: GitWeave persists transaction phases across mobile suspensions or network drops and saves pre-apply snapshots under `_gitweave-backups/`. Expired snapshots move to Obsidian trash via `FileManager.trashFile`. Non-overlapping edits merge automatically, while overlapping edits open an interactive conflict modal.
- Optional client-side end-to-end encryption: GitWeave encrypts mapped files locally with WebCrypto PBKDF2-SHA-256 (600,000 iterations) and AES-256-GCM. Each `GWV2` envelope embeds its random salt, iteration count, and IV while binding the relative path into GCM AAD. A second device only needs the same passphrase.
- Draft branch and pull/merge request mode: push changes to a working branch from Obsidian. GitWeave creates or updates the matching GitHub pull request, GitLab merge request, or Forgejo pull request.
- Markdown and static-site pipeline: optionally rewrite wikilinks, embeds, callouts, and routed asset paths for GitHub CommonMark or Quartz/Astro static sites without changing local Obsidian syntax.
- English and German interface: GitWeave detects the Obsidian language via `getLanguage()` and supports manual override in settings.

## Permissions and network disclosures

GitWeave follows Obsidian Developer Policies and Community Scorecard rules:

- Network access: GitWeave calls Obsidian `requestUrl` only against the provider endpoints you configure (`https://api.github.com`, `https://gitlab.com/api/v4`, or your self-hosted Forgejo/Gitea/GitLab HTTPS API URL). It sends no telemetry, analytics, or third-party requests.
- Credential storage: GitWeave stores personal access tokens and E2EE passphrases per device in the operating system keychain through Obsidian `SecretStorage` (`minAppVersion: 1.13.0`). It never writes secrets to `data.json` or vault files.
- Vault access: GitWeave reads and writes files only through Obsidian `Vault` and `FileManager` APIs inside your mappings and `_gitweave-backups/`. Expired backups and pulled deletions use `FileManager.trashFile()`.
- Zero system execution: GitWeave avoids `child_process`, Node `fs`, `eval`, `new Function`, `localStorage`, `atob`, `btoa`, and clipboard APIs.

## Setup

1. Install GitWeave in Obsidian 1.13.0 or newer.
2. Open **Settings -> GitWeave -> Forge accounts** and add a GitHub, GitLab, or Forgejo account. Use a fine-grained personal access token with `Contents: Read and write` (plus `Pull requests: Read and write` for pull request mode).
3. Click **Test connection** and save.
4. Under **Folder mappings**, add a mapping and leave **Vault folder** empty for whole-vault sync. Load repositories and branches or enter them manually, then pick direction, privacy gate, and E2EE options.
5. Open **Source control** from the ribbon or command palette, click **Refresh** or **Preview diff**, and click **Sync now**.

## Development and verification

```sh
npm install
npm run check
```

`npm run check` executes six gates:

1. `npm run lint` (`eslint . --max-warnings=0` with `eslint-plugin-obsidianmd`, manifest, license, dependency, and English sentence-case rules)
2. `npm run lint:css` (`stylelint "styles.css" --max-warnings=0` with `stylelint-config-obsidianmd`)
3. `npm test` (Vitest unit and two-device integration tests)
4. `npm run build` (`tsc --noEmit` and deterministic `esbuild` output `main.js`)
5. `npm run audit:scorecard` (byte-for-byte reproducibility, zero forbidden APIs, zero `npm audit` vulnerabilities, and hygiene checks)
6. `npm run verify:properties` (explicit-state formal property checks for reconciler safety, privacy/secret gating, crash-journal recovery, and cross-block seams)

Launch the local interactive UI preview workbench with:

```sh
npm run preview
```

## Funding

GitWeave is MIT licensed open source. You can support maintenance through [GitHub Sponsors](https://github.com/sponsors/posido).

## License

[MIT](./LICENSE)

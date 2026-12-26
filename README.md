<div align="center">

<p>
  <img src="docs/assets/logo.png" alt="GitWeave logo" width="96" height="96" />
</p>

<h1>GitWeave</h1>

<p><strong>Atomic multi-forge Git sync for Obsidian desktop and mobile over pure HTTPS.</strong></p>

<p>
  <a href="docs/QUICKSTART.md">Quickstart</a> &middot;
  <a href="docs/FEATURES.md">Features</a> &middot;
  <a href="#installation">Install</a> &middot;
  <a href="#permissions-and-network-disclosures">Security &amp; Scorecard</a> &middot;
  <a href="SECURITY.md">Security Policy</a> &middot;
  <a href="https://github.com/sponsors/posido">Sponsor</a>
</p>

<p>
  Deutsch:
  <a href="docs/QUICKSTART.de.md">Schnellstart</a> &middot;
  <a href="docs/FEATURES.de.md">Funktionen</a>
</p>

<p>
  <img src="https://img.shields.io/badge/Obsidian-1.13%2B-7c3aed?logo=obsidian&logoColor=white" alt="Obsidian 1.13+" />
  <img src="https://img.shields.io/badge/Desktop_%26_Mobile-HTTPS_only-2563eb" alt="Desktop and Mobile" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white" alt="TypeScript strict" />
  <img src="https://img.shields.io/badge/Runtime_Deps-0-0f172a" alt="Zero runtime dependencies" />
  <img src="https://img.shields.io/badge/Scorecard-0_Cautions-22c55e" alt="0 Scorecard Cautions" />
  <a href="https://github.com/posido/GitWeave/actions/workflows/ci.yml"><img src="https://github.com/posido/GitWeave/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/posido/GitWeave/actions/workflows/codeql.yml"><img src="https://github.com/posido/GitWeave/actions/workflows/codeql.yml/badge.svg" alt="CodeQL" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2563eb" alt="MIT License" /></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-38d591" alt="PRs welcome" /></a>
  <a href="https://github.com/sponsors/posido"><img src="https://img.shields.io/badge/Sponsor-posido-db61a2?logo=githubsponsors&logoColor=white" alt="Sponsor posido" /></a>
</p>

<p>
  <img height="32" src="https://img.shields.io/badge/GitHub-Git_Data_API-181717?style=for-the-badge&logo=github&logoColor=white" alt="GitHub Git Data API" />&nbsp;&nbsp;
  <img height="32" src="https://img.shields.io/badge/GitLab-Commits_API-fc6d26?style=for-the-badge&logo=gitlab&logoColor=white" alt="GitLab Commits API" />&nbsp;&nbsp;
  <img height="32" src="https://img.shields.io/badge/Forgejo_%2F_Gitea-Batch_API-609926?style=for-the-badge&logo=forgejo&logoColor=white" alt="Forgejo and Gitea Batch API" />
</p>

</div>

GitWeave syncs your entire Obsidian vault or selected folders with GitHub, GitLab, and Forgejo/Gitea repositories over HTTPS. It works on desktop and mobile with zero local `git` binary, zero external runtime dependencies, and zero shell or raw filesystem access.

## Features

See [docs/FEATURES.md](docs/FEATURES.md) for the complete reference of every feature and workflow.

- Private-first repository creation and public-repo safety lock: create private repositories directly inside Obsidian (default private, danger warning for public). Every new mapping enables `Require private repository` by default and aborts outbound sync if the target repo is public.
- Multi-forge fan-out and per-folder mappings: sync one folder or your entire vault across multiple GitHub, GitLab, and Forgejo/Gitea targets at once. Per-folder ignore rules live in `gitweave.ignore`.
- Atomic single-commit sync: GitWeave uses the GitHub Git Data API, GitLab batch commits API, and Forgejo/Gitea batch contents API (1.20 or newer). Each sync lands as one commit with rename detection.
- Sidebar source control, dry-run diffs, and smart large-file assistant: stage individual notes, inspect unified diffs, and exclude oversized files in one click via `gitweave.ignore`.
- Restore deleted notes: find notes that you deleted in the vault or on the host, preview their versions, and bring back one or all of them.
- Note history and signature verification without `.git`: browse remote commit history per note, across renames, on desktop and mobile with `Verified` signature badges. Optionally enforce signed commits or trusted commit authors on pull.
- Share private gists or snippets, vault changelogs, and issue sync: share single notes as GitHub Secret Gists (unlisted link) or GitLab Private Snippets (visible only to your own account) after secret scanning. Generate API-native vault changelogs with wikilinks and sync repository issues bidirectionally as Markdown notes.
- Pre-push secret guard and privacy gate: block leaked tokens, API keys, and PEM keys before upload. Exclude private notes via YAML frontmatter (`sync: false`, `private: true`, optional `publish: true`) and strip `%%private ... %%` blocks on upload.
- Crash-safe sync journal, backups, and 3-way merge: recover interrupted syncs cleanly, snapshot local files to `_gitweave-backups/` before writes, and resolve overlapping edits interactively.
- Client-side end-to-end encryption (`GWV2`): optionally encrypt mapped file contents with WebCrypto PBKDF2-SHA-256 (600,000 iterations) and AES-256-GCM bound to each file path. File names, folders, and approximate sizes remain visible on the remote host.
- Draft branch pull/merge requests, Markdown transforms, and bilingual UI: push to draft branches with automatic PR or MR creation. Rewrite links for GitHub or Quartz/Astro, and switch between English and German.

## Permissions and network disclosures

GitWeave follows Obsidian Developer Policies and Community Scorecard rules:

- Account required: you need an account and an access token on GitHub, GitLab, or a Forgejo/Gitea server. GitWeave itself is free and has no accounts of its own.
- Network access: GitWeave calls Obsidian `requestUrl` only against the API of the accounts you add, to read and write your repositories, issues, and shared notes. The preset addresses are `https://api.github.com`, `https://gitlab.com/api/v4`, and `https://codeberg.org/api/v1` for Forgejo/Gitea. For a self-hosted server, enter its HTTPS address. Plain HTTP works only for localhost, after you turn it on. GitWeave sends no telemetry, analytics, or third-party requests.
- Credential storage: GitWeave stores personal access tokens, E2EE passphrases, and checksums of credentials you always allow per device in the operating system keychain through Obsidian `SecretStorage` (`minAppVersion: 1.13.0`). It never writes secrets to `data.json` or vault files.
- Device ID: GitWeave keeps a random ID in Obsidian's per-device app storage (`App.saveLocalStorage`) and in `data.json`, so devices that share plugin settings do not mix up their sync states. GitWeave never sends it to a host.
- Vault access: GitWeave reads and writes files only through Obsidian `Vault` and `FileManager` APIs inside your mappings, `_gitweave-backups/`, and `_gitweave-changelogs/`. Sharing a note or creating an issue from it adds link metadata to that note's frontmatter. Expired backups and pulled deletions use `FileManager.trashFile()`.
- Zero system execution: GitWeave avoids `child_process`, Node `fs`, `eval`, `new Function`, direct `localStorage` access, `atob`, `btoa`, and clipboard APIs.

## Installation

Requires Obsidian 1.13.0 or newer on desktop or mobile. Follow the full step-by-step setup guide in [docs/QUICKSTART.md](docs/QUICKSTART.md).

1. Obsidian Community Plugins (recommended): Open **Settings -> Community plugins -> Browse**, search for **GitWeave**, click **Install**, and click **Enable**.
2. BRAT (1-click install and updates on desktop and mobile): Install **BRAT** from Community plugins, open **Settings -> BRAT -> Add Beta plugin**, and enter `https://github.com/posido/GitWeave`.
3. Manual install from GitHub Releases: Download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/posido/GitWeave/releases) into `<Vault>/.obsidian/plugins/gitweave/`. Reload plugins in Obsidian and toggle **GitWeave** on.

See [docs/QUICKSTART.md](docs/QUICKSTART.md) for token scopes, folder mappings, and second-device setup, and [docs/FEATURES.md](docs/FEATURES.md) for the full feature guide. Both guides are also available in German: [Schnellstart](docs/QUICKSTART.de.md) and [Funktionen](docs/FEATURES.de.md).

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

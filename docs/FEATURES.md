# GitWeave feature overview

GitWeave syncs Obsidian vaults with GitHub, GitLab, and Forgejo or Gitea over HTTPS. Desktop and mobile work identically. Zero local `git` binaries. Zero runtime npm dependencies.

## Private-first repository creation and public-repo safety lock

Create a remote repository from inside the folder mapping modal. GitWeave enables private visibility by default on GitHub, GitLab, and Forgejo or Gitea.

Switching to public visibility displays a danger warning before creation. The repository picker also tags every discovered repository as `[Private]` or `[Public]`.

Every new folder mapping turns on the **Require private repository** safety lock by default. Before outbound sync runs, GitWeave checks repository visibility over the host API.

If a target repository is public, GitWeave aborts with `PUBLIC_REPO_BLOCKED`. On GitLab, only strict `private` visibility passes the check (`internal` repositories stay blocked).

Disable the lock per mapping only for intentional public publishing.

## Multi-forge fan-out synchronization

Attach multiple remote targets to a single folder mapping. One vault folder can sync to GitHub, GitLab, and a self-hosted Forgejo server at once.

Add, switch, or remove targets inside the mapping modal. GitWeave checks for duplicate target tuples before saving.

In the sidebar Source Control view, switch between targets to inspect diffs, stage notes, or push to a specific host.

## Whole-vault and per-folder mappings

Sync your entire vault or isolate individual subfolders with separate schedules, transform profiles, privacy rules, and encryption settings.

Store per-folder exclude rules in `gitweave.ignore`. As in gitignore, a rule that matches a folder also excludes everything inside it. Moving or renaming a mapped folder inside Obsidian updates the mapping path automatically.

## Atomic single-commit sync and rename detection

GitWeave batches creates, updates, renames, and deletes into one remote commit per sync run:

- GitHub uses the Git Data API (blobs, trees, commits, and refs).
- GitLab uses the Commits API with multi-action batches including native `move` actions.
- Forgejo and Gitea use the 1.18+ batch contents endpoint and fall back safely on older servers.

Matching blob SHA-1 hashes detect local and remote file renames instead of losing history through delete-and-create pairs.

## Pre-push secret guard and privacy gate

GitWeave scans staged text files before upload for API keys, access tokens, and PEM private keys. Any finding blocks the push and opens an audit modal with masked previews.

Run **GitWeave: Scan mapped folders for secrets** at any time to audit mapped notes without pushing. The secret guard has its own switch and also works when the privacy gate is off.

Control what leaves your vault with the frontmatter privacy gate:

- Add `sync: false` or `private: true` to YAML frontmatter to exclude a note.
- Enable **Require frontmatter "publish: true"** for strict opt-in publishing.
- Wrap private paragraphs in `%%private ... %%` or `<!-- gitweave:private -->...<!-- /gitweave:private -->` so GitWeave strips them on upload while leaving local notes untouched.

## End-to-end encryption (GWV2)

Enable optional client-side encryption per folder mapping using WebCrypto PBKDF2-SHA-256 (600,000 iterations) and AES-256-GCM.

Each encrypted `GWV2` blob embeds its random salt, iteration count, and IV. The relative file path binds into GCM AAD to prevent file-swap tampering.

File contents stay encrypted, while filenames, folder hierarchy, and approximate file sizes remain visible on the remote Git host.

To decrypt on a second desktop or mobile device, enter the same passphrase in settings. To block plaintext downgrade attacks, GitWeave refuses an unencrypted remote version of any file it already synced encrypted.

GitWeave leaves unencrypted remote files alone if it never synced them, such as a README created with the repository, and lists them as not synced.

Turning encryption on for an existing mapping, or changing the passphrase, uploads every file again on the next sync. Older versions stay readable in the Git history.

## Commit signature verification and trusted-author pull guard

GitWeave displays a **Verified** badge in note history when the Git host verifies a commit's cryptographic signature.

Enable **Require verified commit signatures on pull** per mapping to block pulls when any newly pulled commit lacks a verified signature (`UNVERIFIED_COMMIT`).

Optionally list **Trusted commit authors** per mapping. GitWeave checks every commit in the remote comparison range and requires a cryptographically verified commit signature. Both the author login and the committer login must match the allowlist, and on GitHub, GitWeave also accepts the `web-flow` committer that GitHub uses for commits made in its web interface. Unverified, unlisted, diverged, or truncated histories abort the pull (`UNTRUSTED_COMMIT_AUTHOR`). This allowlist applies to GitHub and Forgejo or Gitea targets because GitLab's commit API does not expose verified account usernames.

## Draft branch and pull or merge request workflow

Choose **Draft branch and pull request** per mapping target or toggle it directly in the Source Control sidebar.

GitWeave commits changes to a prefixed working branch (for example `gitweave/sync`) and opens or updates a GitHub pull request, GitLab merge request, or Forgejo pull request.

## Share individual notes as private gists or snippets

Run **GitWeave: Share current note as private gist or snippet** on any active note. GitWeave runs the privacy gate, converts wikilinks to GitHub CommonMark, and runs the secret guard first.

Create a Secret Gist on GitHub or a Private Snippet on GitLab by default. Anyone with a GitHub Secret Gist URL can read it, whereas GitLab Private Snippets require login.

GitWeave stores `gitweave_share_id`, `gitweave_share_account`, `gitweave_share_filename`, and `gitweave_share_url` in frontmatter via `processFrontMatter`.

Running the command again on the same account updates the existing share in place, even after renaming the note. Sharing from an E2EE mapping asks for explicit plaintext confirmation.

## API-native vault changelog generator

Run **GitWeave: Generate vault changelog from remote history** to summarize remote activity without a `.git` directory. Choose a 7-day, 30-day, or 90-day window.

GitWeave writes one structured Markdown report per target and day under `_gitweave-changelogs/`, in your interface language, with grouped created, updated, renamed, and deleted notes linked via Obsidian `[[wikilinks]]`. GitWeave never uploads this folder, because a report can describe the private repository of another mapping.

The commit timeline includes short SHAs, dates, authors, and `[Verified]` markers. A report covers the 25 newest commits and says so when older ones may be missing.

## Bidirectional forge issues and vault notes

Run **GitWeave: Sync repository issues to vault** to import GitHub, GitLab, or Forgejo issues into `<mapped-folder>/Issues/<owner>__<repo>/issue-<number>-<slug>.md`.

GitWeave updates only managed frontmatter keys and the `<!-- gitweave:issue-start/end -->` block, preserving your local notes and custom frontmatter. It sanitizes remote issue text against executable plugin code blocks and external tracking images.

GitHub issue queries filter out pull requests automatically. Edit `issue_state` in a note's YAML frontmatter (`open` or `closed`) and re-sync to push state transitions back to your Git host.

Run **GitWeave: Create repository issue from current note** to file an issue directly from an active note. Privacy and secret checks run first.

## Smart large-file tracker and ignore assistant

Files larger than the **Maximum file size (MB)** limit stay out of sync batches. They appear under **Skipped large files** in Source Control and dry-run previews.

Click **Ignore...** on any oversized file to open a one-click assistant. Append an exact path, extension glob (`**/*.ext`), or folder glob (`folder/**`) to `gitweave.ignore` without duplicating rules.

## Sidebar source control, dry-run diffs, and note time-machine

Inspect pending pushes, pulls, merges, conflicts, and oversized files in the Source Control view. Stage or unstage individual outbound notes and preview unified line diffs before syncing.

Run **GitWeave: Open note history** on any mapped note to browse remote commits on desktop or mobile. Diff any revision against your buffer, restore with an automatic backup, or save a copy.

## Crash-safe journal, backups, and 3-way merge

GitWeave records transaction phases in a persistent sync journal so interrupted runs on mobile or unstable networks recover cleanly on next launch.

If every synced file is suddenly missing from a mapped folder, automatic and one-click syncs stop instead of deleting the files on the host. Execute the plan from the sync preview if you want to delete them.

GitWeave keeps sync states apart per device, so a service that also syncs plugin settings cannot mix them up.

Before modifying local files, GitWeave writes a snapshot under `_gitweave-backups/`. Expired snapshots and pulled deletions move to Obsidian trash via `FileManager.trashFile`.

Non-overlapping concurrent edits merge automatically using a 3-way merge algorithm. Overlapping edits open an interactive conflict modal with **Use local**, **Use remote**, **Keep both**, and inline editing.

## Markdown and static-site publishing transforms

Keep native Obsidian wikilinks, embeds, and callouts locally while transforming outbound Markdown per mapping:

- None keeps raw files unchanged.
- GitHub CommonMark rewrites wikilinks and callouts for clean rendering on GitHub, GitLab, and Forgejo.
- Static site publishing rewrites links and embeds for Quartz and Astro workflows.

Both active transform profiles resolve links the way Obsidian does. A bare attachment name that matches no file in the mapped folder points to your configured asset folder.

## Bilingual interface and Scorecard compliance

GitWeave automatically matches your Obsidian interface language via `getLanguage()` with full English and German translations plus manual override in settings.

All credentials stay in the operating system keychain through Obsidian `SecretStorage`. Network traffic uses Obsidian `requestUrl` exclusively against user-configured HTTPS hosts, achieving zero Obsidian Community Scorecard cautions.

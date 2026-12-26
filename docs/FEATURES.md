# GitWeave feature overview

English | [Deutsch](FEATURES.de.md)

GitWeave syncs Obsidian vaults with GitHub, GitLab, and Forgejo or Gitea over HTTPS. Desktop and mobile work identically. Zero local `git` binaries. Zero runtime npm dependencies.

## Private-first repository creation and public-repo safety lock

Create a remote repository from inside the folder mapping modal. GitWeave enables private visibility by default on GitHub, GitLab, and Forgejo or Gitea.

Switching to public visibility displays a danger warning before creation. The repository picker also tags every discovered repository as `[Private]` or `[Not private]`.

Every new folder mapping turns on the **Require private repository** safety lock by default. Before outbound sync runs, GitWeave checks repository visibility over the host API.

If a target repository is public, GitWeave aborts with `PUBLIC_REPO_BLOCKED`. Only strict `private` visibility passes the check. `internal` repositories on GitLab and GitHub Enterprise stay blocked.

Disable the lock per mapping only for intentional public publishing.

## Multi-forge fan-out synchronization

Attach multiple remote targets to a single folder mapping. One vault folder can sync to GitHub, GitLab, and a self-hosted Forgejo server at once.

Add, switch, or remove targets inside the mapping modal. GitWeave checks for duplicate target tuples before saving.

In the sidebar Source Control view, switch between targets to inspect diffs, stage notes, or push to a specific host.

## Whole-vault and per-folder mappings

Sync your entire vault or isolate individual subfolders with separate schedules, transform profiles, privacy rules, and encryption settings.

Store per-folder exclude rules in `gitweave.ignore`. As in gitignore, a rule that matches a folder also excludes everything inside it, and rules such as `!*.md` or `!**/*.md` do not reopen an excluded folder. To make an exception inside one, name its path, for example `!Private/public.md`. Moving or renaming a mapped folder inside Obsidian updates the mapping path automatically.

## Atomic single-commit sync and rename detection

GitWeave batches creates, updates, renames, and deletes into one remote commit per sync run:

- GitHub uses the Git Data API (blobs, trees, commits, and refs). The first sync to an empty repository creates one extra commit.
- GitLab uses the Commits API with multi-action batches including native `move` actions.
- Forgejo and Gitea use the batch contents endpoint. Servers older than 1.20 do not have it and get one commit per file instead.

GitWeave does not sync symbolic links, submodules, or files stored with Git LFS, and leaves both sides unchanged. Source Control lists skipped LFS files, and local files that lie where the repository has a link.

Matching blob SHA-1 hashes detect local and remote file renames instead of losing history through delete-and-create pairs. Encrypted mappings upload a renamed file as a delete and a create, because the path is part of the encryption.

Hosts limit how many requests an account may send, GitHub for example to 5,000 per hour and far fewer within one minute. Text files up to 512 KB travel to GitHub in batches, while images, encrypted files, and every download take one request each. If a download reaches the limit, GitWeave keeps the files it already has and continues with the next sync. If an upload reaches it, nothing is committed, except for the first file in an empty GitHub repository. Sync again at the time that the message names: GitHub keeps the files it already received, so the upload continues from there. Restarting Obsidian in between starts the upload over.

## Pre-push secret guard and privacy gate

GitWeave scans staged text files before upload for API keys, access tokens, and PEM private keys. Any finding blocks the push and opens a dialog with masked previews.

Run **GitWeave: Scan mapped folders for secrets** at any time to audit mapped notes without pushing. It also lists credentials that you always allow, and marks them. The secret guard has its own switch and also works when the privacy gate is off.

### Upload a finding anyway

The dialog offers three answers:

- **Cancel push** uploads nothing. Remove the credentials from the note, then sync again.
- **Push anyway once** uploads the shown findings this time. After the next change to the note, GitWeave asks again.
- **Always allow** also uploads the shown findings, and remembers exactly these credentials for this repository, these files, and this device. If one of them changes, a new one appears, you rename the file, or you turn encryption off, GitWeave asks again. To take back the approvals of a mapping, open its settings and click **Reset** next to **Always allowed credentials**. GitWeave stores only checksums of the credentials, and keeps those in the system keychain. The button is missing if GitWeave cannot tell where a credential ends.

To allow a line on all your devices, add `gitweave-allow-secret` to it. Written as `%% gitweave-allow-secret %%`, it stays hidden in the reading view of a note. The scan then skips the whole line, including any other credential on it. To share the note as a gist or snippet, or to create an issue from it, write the marker without `%%`, because comments are removed before that scan.

If a finding is gone by the next scheduled sync, the dialog closes by itself.

Uploaded credentials stay in the Git history, even if you delete them from the note later. A password manager is the safer place for them. If you uploaded one by mistake, revoke it where you created it.

### Exclude notes

Control what leaves your vault with the frontmatter privacy gate:

- Add `private: true` to YAML frontmatter to exclude a note. When in doubt, the note stays in your vault: an empty `private:`, which Obsidian shows as a checkbox with a dash, or any other value excludes it as well. Only a clear no (`false`, `no`, `off`, `nein`, or `0`) allows the upload.
- `sync: false` also excludes a note, and so do `no`, `off`, `nein`, `0`, and `exclude`. An empty `sync:` does not. You can rename this key per mapping with **Exclude frontmatter key**.
- Frontmatter has to start with `---` in the first line and end with another `---`. Some editors damage it, for example by saving `\---`. If a note starts with damaged frontmatter that has a `private` or `sync` entry, it stays in your vault.
- Source Control shows for each excluded note why it was excluded. If a note is already on the host when you exclude it, the copy there stays until you delete it.
- Enable **Require frontmatter "publish: true"** to [upload only marked notes](#upload-only-marked-notes).
- An excluded note that you did not edit still receives changes from the host. If it is deleted on the host, your copy stays.
- Wrap private paragraphs in `%%private ... %%` or `<!-- gitweave:private -->...<!-- /gitweave:private -->` so GitWeave strips them on upload while leaving local notes untouched.

### Upload only marked notes

By default, GitWeave uploads every note in the mapped folder except the ones you exclude. Turn on **Require frontmatter "publish: true"** in a mapping to reverse this: GitWeave then uploads only notes that contain this entry and skips all others.

```yaml
---
publish: true
---
```

- The entry only allows the upload. Who can read the note depends on the visibility of your repository.
- `private: true` and `sync: false` take precedence. A note with one of these entries stays in your vault even if it also has `publish: true`.
- The option applies to Markdown notes. Images, PDFs, canvases, and other files are still uploaded. Exclude them with `gitweave.ignore` if they should stay local.
- The option works only while **Enable privacy gate** is on.
- If you turn the option on later, notes that are already on the host stay there, but GitWeave no longer uploads your changes to them. Source Control warns you about these notes. Delete them on the host if they should not be there.
- Source Control lists each skipped note with the reason `Skipped because frontmatter "publish: true" is required`.

## End-to-end encryption (GWV2)

Enable optional client-side encryption per folder mapping using WebCrypto PBKDF2-SHA-256 (600,000 iterations) and AES-256-GCM.

Each encrypted `GWV2` blob embeds its random salt, iteration count, and IV. The relative file path binds into GCM AAD to prevent file-swap tampering.

File contents stay encrypted, while filenames, folder hierarchy, and approximate file sizes remain visible on the remote Git host.

To decrypt on a second desktop or mobile device, enter the same passphrase in settings. To block plaintext downgrade attacks, GitWeave refuses an unencrypted remote version of any file it already synced encrypted.

GitWeave leaves unencrypted remote files alone if it never synced them, such as a README created with the repository, and lists them as not synced.

### Turn on encryption later

Turning encryption on for an existing mapping, or changing the passphrase, uploads every file again on the next sync. Sync all your devices first, so that no device still holds changes under the old setting. Then change it on one device, sync, and repeat the change on the others.

These stay readable in the repository: older versions in the Git history, files that GitWeave never synced, and notes that you excluded after they were uploaded. If nothing readable should remain, move to a new repository:

1. Sync all your devices.
2. Create a new, empty private repository on the website of your Git host. Do not use **Create repository** in GitWeave for this, because it adds a readable README.
3. Open the mapping on one device. Select the new repository, turn on **Enable end-to-end encryption**, enter an **Encryption passphrase**, and click **Save mapping**. Do all of this in one step, so that nothing is uploaded unencrypted.
4. Sync. If the mapping opens pull requests, use direct commits for this first sync, because the empty repository has no branch yet. GitWeave starts over with the new repository and uploads every file encrypted.
5. Make the same change with the same passphrase on your other devices, and sync them.
6. Check the new repository, then delete the old one on the host.

Turning encryption off uploads every file unencrypted. Older versions stay in the Git history as they were.

## Commit signature verification and trusted-author pull guard

GitWeave displays a **Verified** badge in note history when the Git host verifies a commit's cryptographic signature.

Enable **Require verified commit signatures on pull** per mapping to block pulls when any newly pulled commit lacks a verified signature (`UNVERIFIED_COMMIT`).

Hosts usually do not sign commits that GitWeave creates with an access token. Do not use the signature check or the author list on a device that pulls commits from GitWeave on your other devices.

Optionally list **Trusted commit authors** per mapping. GitWeave checks every commit in the remote comparison range and requires a cryptographically verified commit signature. Both the author login and the committer login must match the allowlist, and on GitHub, GitWeave also accepts the `web-flow` committer that GitHub uses for commits made in its web interface. Unverified, unlisted, diverged, or truncated histories abort the pull (`UNTRUSTED_COMMIT_AUTHOR`). This allowlist applies to GitHub and Forgejo or Gitea targets because GitLab's commit API does not expose verified account usernames.

## Draft branch and pull or merge request workflow

Choose **Draft branch and pull request** per mapping target or toggle it directly in the Source Control sidebar.

GitWeave commits changes to a working branch named after the mapping (for example `gitweave/sync-vault-notes`) and opens or updates a GitHub pull request, GitLab merge request, or Forgejo pull request.

## Share individual notes as private gists or snippets

Run **GitWeave: Share current note as private gist or snippet** on any active note. GitWeave runs the privacy gate, converts wikilinks to GitHub CommonMark, and runs the secret guard first.

Create a Secret Gist on GitHub or a Private Snippet on GitLab by default. Anyone with a GitHub Secret Gist URL can read it, whereas only your own GitLab account can see a Private Snippet.

GitWeave stores `gitweave_share_id`, `gitweave_share_account`, `gitweave_share_filename`, and `gitweave_share_url` in frontmatter via `processFrontMatter`.

Running the command again on the same account updates the existing share in place, even after renaming the note. A public share stays public, and GitWeave notes that in `gitweave_share_public`. Sharing from an E2EE mapping asks for explicit plaintext confirmation.

## API-native vault changelog generator

Run **GitWeave: Generate vault changelog from remote history** to summarize remote activity without a `.git` directory. Choose a 7-day, 30-day, or 90-day window.

GitWeave writes one structured Markdown report per target and day under `_gitweave-changelogs/`, in your interface language, with grouped created, updated, renamed, and deleted notes linked via Obsidian `[[wikilinks]]`. GitWeave never uploads this folder, because a report can describe the private repository of another mapping.

The commit timeline includes short SHAs, dates, authors, and `[Verified]` markers. A report covers the 25 newest commits and says so when older ones may be missing.

## Bidirectional forge issues and vault notes

Run **GitWeave: Sync repository issues to vault** to import GitHub, GitLab, or Forgejo issues into `<mapped-folder>/Issues/<owner>__<repo>/issue-<number>-<slug>.md`.

GitWeave updates only managed frontmatter keys and the `<!-- gitweave:issue-start/end -->` block, preserving your local notes and custom frontmatter. It sanitizes remote issue text against executable plugin code blocks and external tracking images.

GitHub issue queries filter out pull requests automatically. GitWeave does not import confidential GitLab issues, because issue notes become part of the synced folder. Edit `issue_state` in a note's YAML frontmatter (`open` or `closed`) and re-sync to push state transitions back to your Git host.

Run **GitWeave: Create repository issue from current note** to file an issue directly from an active note. Privacy and secret checks run first.

## Smart large-file tracker and ignore assistant

Files larger than the **Maximum file size (MB)** limit stay out of sync batches. They appear under **Skipped large files** in Source Control and dry-run previews. GitWeave does not download larger remote files either and lists them as not synced. GitLab does not report file sizes in its file list, so this does not apply to downloads from GitLab.

Click **Ignore...** on any oversized file to open a one-click assistant. Append an exact path, extension glob (`**/*.ext`), or folder glob (`folder/**`) to `gitweave.ignore` without duplicating rules.

## Sidebar source control, dry-run diffs, and note time-machine

Inspect pending pushes, pulls, merges, conflicts, and oversized files in the Source Control view. Stage or unstage individual outbound notes and preview unified line diffs before syncing.

Run **GitWeave: Open note history** on any mapped note to browse remote commits on desktop or mobile. Diff any revision against your buffer, restore with an automatic backup, or save a copy. **Load older versions** at the end of the list goes further back.

The history continues under earlier names of the note. GitHub and GitLab report renames themselves. On Forgejo and in encrypted mappings, GitWeave compares the note with the files that the same commit removed and accepts a match if at least half of the lines are the same. If you just renamed a note, sync first.

Right-click a note, or press and hold it on a phone, to open its history, share it, or exclude it from the sync. Excluding sets the frontmatter key from **Exclude frontmatter key**, and **Sync again** removes it.

## Restore deleted notes

Run **GitWeave: Restore deleted notes**, or right-click a folder to see only the notes that were deleted there. The list shows files that are missing in your vault but still exist in the commit history of the repository, no matter whether you deleted them in Obsidian, on another device, or on the host. Click a note to preview its versions, or select several and restore the last version of each.

- A note that you deleted since the last sync is listed first. It is still on the host until the next sync.
- If a file with the same name or content appeared elsewhere in the meantime, the list says that the note was probably only moved or renamed. **Select all** leaves those out. GitWeave does not recognize every rename, above all on Forgejo and in encrypted mappings, so check the list before you restore many notes at once.
- GitWeave never replaces an existing file when you restore from the list.
- `%%private ... %%` blocks and excluded notes were never uploaded, so they cannot be restored.
- The mapped folder must exist. If you deleted it, create it again first.

GitWeave checks up to 60 commits one by one and skips its own commits that deleted nothing according to their message. Beyond that, it compares older versions of the repository in growing steps. The dialog then says that notes which existed only for a short time may be missing. The search uses up to about 150 requests, on GitLab more if the repository has several hundred files.

## Crash-safe journal, backups, and 3-way merge

GitWeave records transaction phases in a persistent sync journal so interrupted runs on mobile or unstable networks recover cleanly on next launch.

If a mapped folder has no files left to sync and two or more synced files would be deleted on the host, automatic syncs stop. The same happens if the remote folder is empty and two or more synced files would be moved to the trash in your vault. Execute the plan from **Preview diff** in Source Control if you want to delete them. As long as the folder still contains any other file, deletions sync normally.

GitWeave keeps sync states apart per device and per vault folder, so a service that also syncs plugin settings cannot mix them up.

Before modifying local files, GitWeave writes a snapshot under `_gitweave-backups/`. Expired snapshots and pulled deletions move to Obsidian trash via `FileManager.trashFile`.

Non-overlapping concurrent edits merge automatically using a 3-way merge algorithm. Overlapping edits open an interactive conflict modal with **Use local**, **Use remote**, **Keep both**, and inline editing. The modal starts with the local version selected and shows the current selection for each file. If the question is settled in the meantime, the next scheduled sync closes the modal, unless you entered text in it. In that case it stays open so you can copy your text.

## Markdown and static-site publishing transforms

Keep native Obsidian wikilinks, embeds, and callouts locally while transforming outbound Markdown per mapping:

- None keeps raw files unchanged.
- GitHub CommonMark rewrites wikilinks and callouts for clean rendering on GitHub, GitLab, and Forgejo.
- Static site publishing rewrites links and embeds for Quartz and Astro workflows.

Both active transform profiles resolve links the way Obsidian does. A bare attachment name that matches no synced file in the mapped folder points to your configured asset folder. GitWeave renders links when it uploads a note, so moving a link target updates the published link the next time you edit the note. Image embeds from the asset folder arrive on other devices with their full vault path.

## Bilingual interface and Scorecard compliance

GitWeave automatically matches your Obsidian interface language via `getLanguage()` with full English and German translations plus manual override in settings.

All credentials stay in the operating system keychain through Obsidian `SecretStorage`. Network traffic uses Obsidian `requestUrl` only against the hosts of your accounts, over HTTPS. Plain HTTP works only for localhost, after you turn it on for the account.

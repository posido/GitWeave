# GitWeave Quickstart

English | [Deutsch](QUICKSTART.de.md)

Get started with GitWeave in Obsidian on desktop or mobile in a few minutes.

Requires Obsidian 1.13.0 or newer.

## 1. Install the plugin

### Option A: Obsidian Community Plugins (recommended)

1. Open **Settings -> Community plugins** and turn off **Restricted mode** if prompted.
2. Click **Browse** and search for **GitWeave**.
3. Click **Install**, then click **Enable**.

### Option B: BRAT (1-click desktop and mobile install from GitHub Releases)

Use [BRAT](https://github.com/TfTHacker/obsidian42-brat) to install and auto-update GitWeave directly from GitHub Releases.

1. Open **Settings -> Community plugins -> Browse**, install **BRAT**, and enable it.
2. Open **Settings -> BRAT** and click **Add Beta plugin**.
3. Enter `https://github.com/posido/GitWeave` and keep **Enable after installing the plugin** checked.
4. Click **Add Plugin**.

### Option C: Manual installation from GitHub Releases

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest release on [GitHub Releases](https://github.com/posido/GitWeave/releases).
2. Open your vault folder and create `.obsidian/plugins/gitweave/`.
3. Copy `main.js`, `manifest.json`, and `styles.css` into `.obsidian/plugins/gitweave/`.
4. In Obsidian, open **Settings -> Community plugins** and click the reload icon next to **Installed plugins**.
5. Toggle **GitWeave** on.

## 2. Create a least-privilege access token

GitWeave syncs over HTTPS and needs a scoped personal access token from your Git host.

- GitHub (fine-grained token): Open **GitHub Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens**. Grant **Contents: Read and write**, plus **Pull requests: Read and write** for draft PR mode and **Issues: Read and write** for issue sync. Add **Administration: Read and write** if you create new repositories from inside Obsidian, and the account permission **Gists: Read and write** if you share notes. A classic token needs the `repo` scope, plus `gist` for sharing notes.
- GitLab: Open **Edit profile -> Access -> Personal access tokens** and create a token with the `api` scope. If GitLab asks for the type, choose **Legacy token**. A **Project access token** with the `api` scope is the safer choice, because it reaches only one project. GitLab.com offers it only with Premium or Ultimate, your own server with any license. Give a project access token the Maintainer role. Developer is enough if you only use draft branches or the target branch is not protected. To share notes or create repositories, use a personal access token: a snippet made with a project access token belongs to its bot user, and you cannot open it.
- Forgejo / Gitea: Open **Settings -> Applications** and create a token with **repository: read and write** and **user: read**. Add **issue: read and write** for issue sync. To create repositories from inside Obsidian, set **user** to read and write. For organization labels add **organization: read**, and to create repositories in an organization set it to read and write.

## 3. Connect your forge account

1. Open **Settings -> GitWeave -> Forge accounts** and click **Add account**.
2. Pick your **Provider** (`GitHub`, `GitLab`, or `Forgejo / Gitea`). For self-hosted servers, enter your HTTPS **API base URL** (for example `https://git.example.com/api/v1` or `https://gitlab.example.com/api/v4`).
3. Paste your **Personal access token**. GitWeave stores tokens per device in your system keychain through Obsidian `SecretStorage`, never in vault files.
4. Click **Test connection** to confirm your username, then click **Save account**.

## 4. Create your first folder mapping

1. Under **Settings -> GitWeave -> Folder mappings**, click **Add mapping**.
2. Enter a **Mapping label** and set **Vault folder**. Leave **Vault folder** empty to sync the entire vault, or enter a subfolder such as `Notes/Work`.
3. Pick your **Forge account** and click **Load repositories**, or click **Create repository** to create a private repository right from Obsidian.
4. Select your repository (`[Private]` or `[Not private]` badge shown), then click **Load branches** and pick your target branch (for example `main`).
   - **Load branches** asks the host which branches the repository has and shows them as a list. It changes nothing in the repository or in your vault.
   - An empty repository has no branches yet, so GitWeave reports `Loaded 0 branches.` Keep the name in **Target branch** (usually `main`). The first upload creates the branch.
   - If the repository already has commits, use a branch that exists. GitWeave does not create a new target branch there.
5. Keep **Require private repository** turned on unless you intentionally publish this folder to a public repository.
6. Choose **Sync direction** (`Bidirectional`, `Push only`, or `Pull only`) and **Auto-sync schedule** (`Manual only`, `On interval`, `On file change`, or `On startup`).
7. Choose **Commit mode** (`Direct commit to target branch` or `Draft branch and pull request`). For an empty repository, run the first sync with `Direct commit to target branch`, because a pull request needs an existing target branch.
8. Keep **Enable privacy gate** and **Enable pre-push secret guard** turned on.
9. Optional: turn on **Enable end-to-end encryption** and enter an **Encryption passphrase** to encrypt files locally before upload.
10. Click **Save mapping**. See [docs/FEATURES.md](FEATURES.md) for multi-forge fan-out, signature verification, private note sharing, vault changelogs, issue sync, and large-file rules.

## 5. Run your first sync and browse note history

1. Click the **Open source control** icon in the left ribbon, or run **GitWeave: Open source control** from the command palette.
2. Click **Refresh** to inspect pending pushes, pulls, merges, and blocked items.
3. Stage or unstage individual notes and click **Preview diff** to inspect unified line diffs before upload.
4. Enter an optional commit message and click **Sync now**.
5. Open any synced note and run **GitWeave: Open note history** to compare remote revisions. Click **Restore revision** (saves a backup under `_gitweave-backups/`) or **Save as copy**.
6. Deleted a note by mistake? Run **GitWeave: Restore deleted notes**, select it, and click **Restore selected**.

## 6. Sync a second device (desktop or mobile)

1. Install GitWeave on your second device using Community Plugins or BRAT.
2. Add your forge account and access token in **Settings -> GitWeave -> Forge accounts**.
3. Create a folder mapping targeting the same repository, branch, and folder path.
4. If end-to-end encryption is enabled, turn on **Enable end-to-end encryption** and enter the same passphrase. GitWeave's self-describing `GWV2` format decrypts across devices without copying salts manually.

## 7. Privacy controls and ignore rules

- Exclude an entire note by adding `sync: false` or `private: true` to its YAML frontmatter.
- Upload only notes you have marked by turning on **Require frontmatter "publish: true"**. GitWeave then skips every note that does not have this entry in its YAML frontmatter:

  ```yaml
  ---
  publish: true
  ---
  ```

  Leave the option off if you want to sync all your notes. [Upload only marked notes](FEATURES.md#upload-only-marked-notes) explains the details.
- Strip private paragraphs only on upload by wrapping them in `%%private ... %%` or `<!-- gitweave:private -->...<!-- /gitweave:private -->`.
- Add a `gitweave.ignore` file inside any mapped folder with gitignore-style patterns (one per line) for per-folder excludes.

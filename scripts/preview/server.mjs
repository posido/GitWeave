import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const port = Number(process.env.PORT ?? 4173);

function loadCss() {
	return readFileSync(resolve(root, 'styles.css'), 'utf8');
}

function buildHtml() {
	return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>GitWeave Workbench Preview</title>
<link rel="stylesheet" href="/styles.css" />
<style>
:root {
  --font-interface: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-monospace: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --font-ui-smaller: 12px;
  --font-ui-small: 13px;
  --font-ui-medium: 15px;
  --font-ui-large: 18px;
  --font-medium: 500;
  --font-semibold: 600;
  --radius-s: 6px;
  --radius-m: 10px;
}
html[data-theme="dark"] {
  --background-primary: #14171d;
  --background-secondary: #1c212b;
  --background-modifier-border: #2c3442;
  --background-modifier-hover: #252c38;
  --text-normal: #e6edf3;
  --text-muted: #93a1b3;
  --text-faint: #6c7a8d;
  --text-accent: #7aa2f7;
  --interactive-accent: #5b7cfa;
  --interactive-accent-hover: #6e8cff;
  --text-on-accent: #ffffff;
  --color-green: #3fb950;
  --color-blue: #58a6ff;
  --color-orange: #d29922;
  --color-red: #f85149;
  --color-purple: #a371f7;
}
html[data-theme="light"] {
  --background-primary: #f7f8fa;
  --background-secondary: #ffffff;
  --background-modifier-border: #d8dee6;
  --background-modifier-hover: #eef1f5;
  --text-normal: #1b222c;
  --text-muted: #566374;
  --text-faint: #7c8999;
  --text-accent: #3159d1;
  --interactive-accent: #3b63e0;
  --interactive-accent-hover: #2f55cb;
  --text-on-accent: #ffffff;
  --color-green: #1a7f37;
  --color-blue: #0969da;
  --color-orange: #9a6700;
  --color-red: #cf222e;
  --color-purple: #8250df;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: var(--font-interface);
  background: var(--background-primary);
  color: var(--text-normal);
  min-height: 100vh;
}
button, select, input, textarea {
  font-family: inherit;
  font-size: var(--font-ui-small);
  color: var(--text-normal);
  background: var(--background-secondary);
  border: 1px solid var(--background-modifier-border);
  border-radius: var(--radius-s);
  padding: 6px 10px;
}
button { cursor: pointer; }
button.mod-cta {
  background: var(--interactive-accent);
  border-color: var(--interactive-accent);
  color: var(--text-on-accent);
  font-weight: 600;
}
button.mod-warning {
  background: transparent;
  border-color: var(--color-red);
  color: var(--color-red);
}
.gw-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 16px;
  border-bottom: 1px solid var(--background-modifier-border);
  background: var(--background-secondary);
}
.gw-brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-weight: 600;
  font-size: 15px;
}
.gw-tabs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.gw-tab {
  min-height: 44px;
  padding: 8px 14px;
}
.gw-tab.is-active {
  background: var(--interactive-accent);
  border-color: var(--interactive-accent);
  color: var(--text-on-accent);
}
.gw-tools {
  display: flex;
  gap: 8px;
  align-items: center;
}
.gw-tools button {
  min-height: 44px;
  padding: 8px 12px;
}
@media (pointer: coarse), (max-width: 1200px) {
  .gitweave-stage-checkbox,
  .gitweave-pr-toggle input[type="checkbox"] {
    width: 22px;
    height: 22px;
    min-width: 44px;
    min-height: 44px;
    padding: 10px;
  }
}
.gw-shell {
  display: grid;
  grid-template-columns: minmax(280px, 340px) minmax(0, 1fr);
  gap: 16px;
  max-width: 1280px;
  margin: 0 auto;
  padding: 16px;
}
.gw-pane {
  border: 1px solid var(--background-modifier-border);
  border-radius: var(--radius-m);
  background: var(--background-primary);
  overflow: hidden;
}
.gw-main-card {
  padding: 16px;
}
.gw-panel { display: none; }
.gw-panel.is-visible { display: block; }
.gw-scorecard-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid var(--background-modifier-border);
  background: var(--background-secondary);
  font-size: 12px;
  color: var(--text-muted);
}
.gw-chip-pass {
  color: var(--color-green);
  font-weight: 600;
}
@media (max-width: 820px) {
  .gw-shell {
    grid-template-columns: 1fr;
    padding: 10px;
  }
}
</style>
</head>
<body>
<header class="gw-topbar">
  <div class="gw-brand">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
      <circle cx="6" cy="6" r="3"></circle>
      <circle cx="18" cy="6" r="3"></circle>
      <circle cx="6" cy="18" r="3"></circle>
      <path d="M6 9v6"></path>
      <path d="M18 9c0 5-12 3-12 9"></path>
    </svg>
    <span>GitWeave</span>
    <span class="gitweave-guard-pill">0 Scorecard cautions</span>
  </div>
  <nav class="gw-tabs" aria-label="Views">
    <button class="gw-tab is-active" data-tab="dryrun" id="tab-dryrun">Dry-run diff</button>
    <button class="gw-tab" data-tab="history" id="tab-history">Note history</button>
    <button class="gw-tab" data-tab="secret" id="tab-secret">Secret guard</button>
    <button class="gw-tab" data-tab="conflict" id="tab-conflict">3-way conflict</button>
  </nav>
  <div class="gw-tools">
    <button id="toggle-lang" type="button">DE / EN</button>
    <button id="toggle-theme" type="button">Light / Dark</button>
  </div>
</header>

<main class="gw-shell">
  <aside class="gw-pane">
    <div class="gitweave-sc-root">
      <div class="gitweave-sc-header">
        <div class="gitweave-sc-title-row">
          <span class="gitweave-sc-title" data-i18n="viewTitle">Source control</span>
        </div>
        <div class="gitweave-status-bar">
          <span class="gitweave-status-dot is-synced"></span>
          <span class="gitweave-status-label">Ready</span>
        </div>
      </div>

      <div class="gitweave-sc-selectors">
        <select class="gitweave-select" aria-label="Folder mapping">
          <option>Notes &amp; Architecture (GitHub)</option>
          <option>Public Blog (Quartz + PR Mode)</option>
          <option>Self-Hosted Wiki (Forgejo E2EE)</option>
        </select>
      </div>

      <div class="gitweave-sc-meta">
        <span class="gitweave-branch-pill">posido/vault@main</span>
        <span class="gitweave-e2ee-pill">E2EE</span>
        <span class="gitweave-guard-pill">Guard</span>
      </div>

      <div class="gitweave-sc-commit-box">
        <input class="gitweave-commit-input" type="text" placeholder="Commit message (leave empty for template)" aria-label="Commit message" />
        <label class="gitweave-pr-toggle">
          <input type="checkbox" checked />
          <span data-i18n="prToggle">Push to draft branch and open pull request</span>
        </label>
      </div>

      <div class="gitweave-sc-actions">
        <button class="gitweave-btn" type="button">Refresh</button>
        <button class="gitweave-btn" type="button" data-open-tab="dryrun">Preview diff</button>
        <button class="mod-cta gitweave-btn" type="button" data-open-tab="secret">Sync now</button>
      </div>

      <div class="gitweave-section-header">
        <span>Changes (4)</span>
        <div class="gitweave-stage-tools">
          <button class="gitweave-link-btn" type="button">Stage all</button>
          <button class="gitweave-link-btn" type="button">Unstage all</button>
        </div>
      </div>

      <div class="gitweave-change-list">
        <div class="gitweave-change-row">
          <label class="gitweave-check-wrap"><input class="gitweave-stage-checkbox" type="checkbox" checked aria-label="Stage architecture.md" /></label>
          <span class="gitweave-badge is-push-update">Mod</span>
          <button class="gitweave-file-btn" type="button" data-open-tab="dryrun">Notes/architecture.md</button>
        </div>
        <div class="gitweave-change-row">
          <label class="gitweave-check-wrap"><input class="gitweave-stage-checkbox" type="checkbox" checked aria-label="Stage deploy.md" /></label>
          <span class="gitweave-badge is-blocked-by-secret">Secret</span>
          <button class="gitweave-file-btn" type="button" data-open-tab="secret">Notes/deploy-env.md</button>
        </div>
        <div class="gitweave-change-row">
          <label class="gitweave-check-wrap"><input class="gitweave-stage-checkbox" type="checkbox" checked aria-label="Stage roadmap.md" /></label>
          <span class="gitweave-badge is-three-way-merge">Merge</span>
          <button class="gitweave-file-btn" type="button" data-open-tab="conflict">Notes/roadmap.md</button>
        </div>
        <div class="gitweave-change-row">
          <span class="gitweave-badge is-excluded-by-gate">Gate</span>
          <button class="gitweave-file-btn" type="button">Notes/personal-diary.md</button>
        </div>
      </div>

      <div class="gitweave-section-header">
        <span>Recent activity</span>
      </div>
      <div class="gitweave-log-list">
        <div class="gitweave-log-row is-info"><span class="gitweave-log-time">07:12</span><span>Synced posido/vault (3 pushed, 1 pulled)</span></div>
        <div class="gitweave-log-row is-warn"><span class="gitweave-log-time">07:15</span><span>Secret guard blocked 1 finding before upload</span></div>
      </div>
    </div>
  </aside>

  <section class="gw-pane gw-main-card">
    <div id="panel-dryrun" class="gw-panel is-visible gitweave-modal">
      <h2 class="gitweave-modal-title">Sync plan preview: posido/vault@main</h2>
      <div class="gitweave-summary-bar">Push: 2 | Pull: 1 | Merge: 1 | Conflicts: 0 | Blocked: 1</div>
      <div class="gitweave-op-list">
        <div class="gitweave-op-item">
          <div class="gitweave-op-row">
            <span class="gitweave-badge is-push-update">push-update</span>
            <span class="gitweave-op-path">Notes/architecture.md</span>
            <span class="gitweave-muted">1 private block stripped</span>
          </div>
          <div class="gitweave-diff-stats">
            <span class="gitweave-diff-stat-add">+3</span>
            <span class="gitweave-diff-stat-del">-1</span>
          </div>
          <div class="gitweave-diff-lines">
            <div class="gitweave-diff-hunk-header">@@ -12,4 +12,6 @@</div>
            <div class="gitweave-diff-line is-context"><span class="gitweave-diff-ln">12</span><span class="gitweave-diff-ln">12</span><span class="gitweave-diff-prefix"> </span><span class="gitweave-diff-text">## Sync protocol</span></div>
            <div class="gitweave-diff-line is-remove"><span class="gitweave-diff-ln">13</span><span class="gitweave-diff-ln"></span><span class="gitweave-diff-prefix">-</span><span class="gitweave-diff-text">Uploads each file individually.</span></div>
            <div class="gitweave-diff-line is-add"><span class="gitweave-diff-ln"></span><span class="gitweave-diff-ln">13</span><span class="gitweave-diff-prefix">+</span><span class="gitweave-diff-text">Commits all staged files atomically over HTTPS.</span></div>
            <div class="gitweave-diff-line is-add"><span class="gitweave-diff-ln"></span><span class="gitweave-diff-ln">14</span><span class="gitweave-diff-prefix">+</span><span class="gitweave-diff-text">Verifies pre-push secret rules before uploading blobs.</span></div>
          </div>
        </div>
        <div class="gitweave-op-item">
          <div class="gitweave-op-row">
            <span class="gitweave-badge is-push-rename">push-rename</span>
            <span class="gitweave-op-path">Notes/draft.md -&gt; Notes/release-notes.md</span>
          </div>
        </div>
      </div>
      <div class="gitweave-modal-footer">
        <button type="button">Cancel</button>
        <button type="button" class="mod-cta">Execute sync</button>
      </div>
    </div>

    <div id="panel-history" class="gw-panel gitweave-modal gitweave-modal-wide">
      <h2 class="gitweave-modal-title">Note history: Notes/architecture.md</h2>
      <div class="gitweave-history-layout">
        <div class="gitweave-history-list">
          <div class="gitweave-commit-item is-selected">
            <div class="gitweave-commit-top"><span class="gitweave-commit-sha">9f3c2a1</span><span class="gitweave-commit-date">2026-12-24</span></div>
            <div class="gitweave-commit-msg">Vault sync: +2, ~1 (atomic HTTPS)</div>
            <div class="gitweave-commit-author">posido</div>
          </div>
          <div class="gitweave-commit-item">
            <div class="gitweave-commit-top"><span class="gitweave-commit-sha">4b81e0d</span><span class="gitweave-commit-date">2026-12-22</span></div>
            <div class="gitweave-commit-msg">Add WebCrypto E2EE envelope spec</div>
            <div class="gitweave-commit-author">posido</div>
          </div>
          <div class="gitweave-commit-item">
            <div class="gitweave-commit-top"><span class="gitweave-commit-sha">1a09c77</span><span class="gitweave-commit-date">2026-12-20</span></div>
            <div class="gitweave-commit-msg">Initial vault architecture outline</div>
            <div class="gitweave-commit-author">posido</div>
          </div>
        </div>
        <div class="gitweave-history-preview">
          <div class="gitweave-history-meta">
            <span class="gitweave-commit-sha">9f3c2a1</span>
            <span>posido - 2026-12-24 07:10</span>
          </div>
          <div class="gitweave-history-actions">
            <button type="button" class="mod-cta">Restore revision</button>
            <button type="button">Save as copy</button>
          </div>
          <div class="gitweave-diff-lines">
            <div class="gitweave-diff-hunk-header">@@ -1,3 +1,3 @@</div>
            <div class="gitweave-diff-line is-context"><span class="gitweave-diff-prefix"> </span><span class="gitweave-diff-text"># Architecture</span></div>
            <div class="gitweave-diff-line is-remove"><span class="gitweave-diff-prefix">-</span><span class="gitweave-diff-text">Draft status</span></div>
            <div class="gitweave-diff-line is-add"><span class="gitweave-diff-prefix">+</span><span class="gitweave-diff-text">Verified mobile and desktop sync</span></div>
          </div>
        </div>
      </div>
    </div>

    <div id="panel-secret" class="gw-panel gitweave-modal">
      <div class="gitweave-alert is-danger">
        <div class="gitweave-alert-title">Secret guard blocked push</div>
        <div>GitWeave detected potential credentials in staged outbound files. Review and remove them before pushing.</div>
      </div>
      <div class="gitweave-secret-list">
        <div class="gitweave-secret-row">Notes/deploy-env.md (line 14): GitHub personal access token (ghp_***89)</div>
        <div class="gitweave-secret-row">Notes/deploy-env.md (line 21): AWS access key ID (AKIA***EF)</div>
      </div>
      <div class="gitweave-modal-footer">
        <button type="button" class="mod-cta">Cancel push</button>
        <button type="button" class="mod-warning">Push anyway once</button>
      </div>
    </div>

    <div id="panel-conflict" class="gw-panel gitweave-modal">
      <h2 class="gitweave-modal-title">Resolve merge conflicts</h2>
      <div class="gitweave-muted">Choose how to resolve each conflicted file before completing the sync.</div>
      <div class="gitweave-conflict-card">
        <div class="gitweave-conflict-header">
          <span class="gitweave-op-path">Notes/roadmap.md</span>
          <div class="gitweave-conflict-actions">
            <button type="button">Use local</button>
            <button type="button">Use remote</button>
            <button type="button">Keep both</button>
          </div>
        </div>
        <textarea class="gitweave-conflict-editor" rows="8" aria-label="Merged content">## Q1 Milestones
1. Finish mobile dry-run preview.
2. Verify GitHub Sponsors fundingUrl before public release.</textarea>
      </div>
      <div class="gitweave-modal-footer">
        <button type="button">Cancel</button>
        <button type="button" class="mod-cta">Apply resolutions and sync</button>
      </div>
    </div>
  </section>
</main>

<footer class="gw-scorecard-strip">
  <span class="gw-chip-pass">PASS eslint-plugin-obsidianmd (0 warnings)</span>
  <span class="gw-chip-pass">PASS stylelint-config-obsidianmd (0 warnings)</span>
  <span class="gw-chip-pass">PASS 0 npm vulnerabilities</span>
  <span class="gw-chip-pass">PASS Desktop &amp; Mobile (HTTPS only)</span>
</footer>

<script>
const tabs = document.querySelectorAll('[data-tab]');
const panels = {
  dryrun: document.getElementById('panel-dryrun'),
  history: document.getElementById('panel-history'),
  secret: document.getElementById('panel-secret'),
  conflict: document.getElementById('panel-conflict'),
};
function showTab(name) {
  for (const btn of tabs) {
    btn.classList.toggle('is-active', btn.dataset.tab === name);
  }
  for (const [k, el] of Object.entries(panels)) {
    el.classList.toggle('is-visible', k === name);
  }
}
for (const btn of tabs) {
  btn.addEventListener('click', () => showTab(btn.dataset.tab));
}
for (const trigger of document.querySelectorAll('[data-open-tab]')) {
  trigger.addEventListener('click', () => showTab(trigger.dataset.openTab));
}
document.getElementById('toggle-theme').addEventListener('click', () => {
  const html = document.documentElement;
  html.dataset.theme = html.dataset.theme === 'dark' ? 'light' : 'dark';
});
let isDe = false;
document.getElementById('toggle-lang').addEventListener('click', () => {
  isDe = !isDe;
  document.querySelector('[data-i18n="viewTitle"]').textContent = isDe ? 'Quellcodeverwaltung' : 'Source control';
  document.querySelector('[data-i18n="prToggle"]').textContent = isDe
    ? 'In Arbeits-Branch pushen und Pull Request öffnen'
    : 'Push to draft branch and open pull request';
});
</script>
</body>
</html>`;
}

const server = createServer((req, res) => {
	const url = req.url ?? '/';
	if (url === '/styles.css') {
		res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
		res.end(loadCss());
		return;
	}
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
	res.end(buildHtml());
});

server.listen(port, '127.0.0.1', () => {
	console.log(`GitWeave preview workbench listening on http://127.0.0.1:${port}`);
});

# Security Policy

## Reporting a vulnerability

Report security vulnerabilities privately through GitHub Security Advisories on `posido/GitWeave` instead of opening a public issue. This covers secret-scanner bypasses, E2EE cryptographic flaws, path traversal issues, and token exposure.

Include:

- A clear description of the issue and affected component.
- Steps to reproduce or a minimal proof of concept.
- The GitWeave version and Obsidian version tested.

## Security architecture

- GitWeave stores personal access tokens, E2EE passphrases, and checksums of credentials you always allow per device in the operating system keychain via Obsidian `SecretStorage`, and scrubs tokens from HTTP error messages.
- API requests require HTTPS (with optional explicit opt-in for `http://localhost`, `http://127.0.0.1`, or `http://[::1]` testing).
- Client-side E2EE uses WebCrypto PBKDF2-SHA-256 (600,000 iterations) and AES-256-GCM with per-file random 96-bit IVs and relative file path AAD binding. File contents stay encrypted, while file paths, folder structure, and approximate blob sizes remain visible to the Git host.
- Single-note sharing creates unlisted GitHub Secret Gists (readable with the link) or GitLab Private Snippets that only the author's account can see. Notes from E2EE-mapped folders require explicit plaintext confirmation first.
- GitWeave validates every inbound remote path against path traversal before writing to the vault.
- Production release workflows generate GitHub artifact provenance attestations (`actions/attest@v4`) for `main.js`, `manifest.json`, and `styles.css`.

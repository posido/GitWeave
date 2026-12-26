# GitWeave Schnellstart

[English](QUICKSTART.md) | Deutsch

In wenigen Minuten synchronisierst du deinen Vault mit GitWeave, auf dem Desktop und mobil.

Du brauchst Obsidian 1.13.0 oder neuer.

## 1. Plugin installieren

### Option A: Community-Erweiterungen in Obsidian (empfohlen)

1. Öffne **Einstellungen -> Community-Erweiterungen** und verlasse den **Eingeschränkten Modus**, falls Obsidian danach fragt.
2. Klicke auf **Durchsuchen** und suche nach **GitWeave**.
3. Klicke auf **Installieren** und danach auf **Aktivieren**.

### Option B: BRAT (Installation aus GitHub Releases, Desktop und mobil)

[BRAT](https://github.com/TfTHacker/obsidian42-brat) installiert GitWeave direkt aus GitHub Releases und hält es aktuell. Die Oberfläche von BRAT ist englisch.

1. Öffne **Einstellungen -> Community-Erweiterungen -> Durchsuchen**, installiere **BRAT** und aktiviere es.
2. Öffne **Einstellungen -> BRAT** und klicke auf **Add Beta plugin**.
3. Gib `https://github.com/posido/GitWeave` ein und lass **Enable after installing the plugin** angehakt.
4. Klicke auf **Add Plugin**.

### Option C: Manuelle Installation aus GitHub Releases

1. Lade `main.js`, `manifest.json` und `styles.css` aus dem neuesten Release bei [GitHub Releases](https://github.com/posido/GitWeave/releases) herunter.
2. Öffne deinen Vault-Ordner und lege `.obsidian/plugins/gitweave/` an.
3. Kopiere `main.js`, `manifest.json` und `styles.css` nach `.obsidian/plugins/gitweave/`.
4. Öffne in Obsidian **Einstellungen -> Community-Erweiterungen** und klicke neben **Installierte Erweiterungen** auf das Symbol zum Neuladen.
5. Schalte **GitWeave** ein.

## 2. Zugriffstoken mit möglichst wenig Rechten anlegen

GitWeave synchronisiert über HTTPS und braucht dafür einen persönlichen Zugriffstoken von deinem Git-Anbieter.

- GitHub (Fine-grained Token): Öffne **GitHub Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens**. Vergib **Contents: Read and write**, für Pull Requests aus einem Arbeits-Branch zusätzlich **Pull requests: Read and write** und für den Issue-Sync **Issues: Read and write**. Wenn du neue Repositories direkt in Obsidian anlegen willst, brauchst du auch **Administration: Read and write**. Zum Teilen von Notizen kommt die Kontoberechtigung **Gists: Read and write** dazu. Ein klassischer Token braucht den Scope `repo` und zum Teilen von Notizen zusätzlich `gist`.
- GitLab: Öffne **Edit profile -> Access -> Personal access tokens** und lege einen Token mit dem Scope `api` an. Fragt GitLab nach der Art, wähle **Legacy token**. Sicherer ist ein **Project access token** mit dem Scope `api`, weil er nur für ein Projekt gilt. Auf GitLab.com gibt es ihn nur mit Premium oder Ultimate, auf einem eigenen Server mit jeder Lizenz. Ein Project Access Token braucht die Rolle Maintainer. Developer genügt, wenn du nur Arbeits-Branches nutzt oder der Ziel-Branch nicht geschützt ist. Zum Teilen von Notizen und zum Anlegen von Repositories brauchst du einen Personal Access Token: Ein Snippet, das mit einem Project Access Token erstellt wurde, gehört dessen Bot-Konto, und du kannst es nicht öffnen.
- Forgejo / Gitea: Öffne **Settings -> Applications** und lege einen Token mit **repository: read and write** und **user: read** an. Für den Issue-Sync kommt **issue: read and write** dazu. Um Repositories in Obsidian anzulegen, setze **user** auf read and write. Für Labels einer Organisation brauchst du **organization: read**, für neue Repositories in einer Organisation dort read and write.

## 3. Git-Konto verbinden

1. Öffne **Einstellungen -> GitWeave -> Git-Konten** und klicke auf **Konto hinzufügen**.
2. Wähle den **Anbieter** (`GitHub`, `GitLab` oder `Forgejo / Gitea`). Bei einem eigenen Server trägst du dessen HTTPS-Adresse als **API-Basis-URL** ein, zum Beispiel `https://git.example.com/api/v1` oder `https://gitlab.example.com/api/v4`.
3. Füge deinen Token unter **Persönlicher Zugriffstoken** ein. GitWeave speichert ihn pro Gerät über Obsidians `SecretStorage` im Schlüsselbund des Systems, nie in Dateien im Vault.
4. Klicke auf **Verbindung testen**. Wenn dein Benutzername erscheint, klicke auf **Konto speichern**.

## 4. Erste Ordner-Zuordnung anlegen

1. Klicke unter **Einstellungen -> GitWeave -> Ordner-Zuordnungen** auf **Zuordnung hinzufügen**.
2. Gib eine **Bezeichnung** ein und lege den **Vault-Ordner** fest. Lass das Feld leer, um den ganzen Vault zu synchronisieren, oder trage einen Unterordner wie `Notizen/Arbeit` ein.
3. Wähle dein **Git-Konto** und klicke auf **Repositories laden**. Mit **Repository neu anlegen** erstellst du stattdessen direkt in Obsidian ein privates Repository.
4. Wähle dein Repository aus (dahinter steht `[Privat]` oder `[Nicht privat]`). Klicke dann auf **Branches laden** und wähle den Ziel-Branch, zum Beispiel `main`.
   - **Branches laden** fragt beim Host ab, welche Branches das Repository hat, und zeigt sie als Liste an. Am Repository und an deinem Vault ändert das nichts.
   - Ein leeres Repository hat noch keine Branches, deshalb meldet GitWeave `0 Branches geladen.` Lass den Namen im Feld **Ziel-Branch** stehen (meist `main`). Der erste Upload legt den Branch an.
   - Hat das Repository schon Commits, nimm einen vorhandenen Branch. Einen neuen Ziel-Branch legt GitWeave dort nicht an.
5. Lass **Nur private Repositories erlauben** eingeschaltet, außer du willst diesen Ordner bewusst in einem öffentlichen Repository veröffentlichen.
6. Wähle die **Sync-Richtung** (`Bidirektional`, `Nur Push` oder `Nur Pull`) und die **Automatik** (`Nur manuell`, `Nach Intervall`, `Bei Dateiänderung` oder `Beim Start`).
7. Wähle den **Commit-Modus** (`Direkter Commit in Ziel-Branch` oder `Arbeits-Branch und Pull Request`). Bei einem leeren Repository muss der erste Sync mit `Direkter Commit in Ziel-Branch` laufen, weil ein Pull Request einen vorhandenen Ziel-Branch braucht.
8. Lass **Datenschutz-Filter aktivieren** und **Secret-Guard vor jedem Push aktivieren** eingeschaltet.
9. Wenn GitWeave die Dateien vor dem Upload auf deinem Gerät verschlüsseln soll, schalte **Ende-zu-Ende-Verschlüsselung aktivieren** ein und gib eine **Verschlüsselungs-Passphrase** ein.
10. Klicke auf **Zuordnung speichern**. Mehrere Ziele, Signaturprüfung, geteilte Notizen, Vault-Changelogs, Issue-Sync und Regeln für große Dateien erklärt die [Funktionsübersicht](FEATURES.de.md).

## 5. Zum ersten Mal synchronisieren und den Verlauf ansehen

1. Klicke in der Werkzeugleiste am linken Rand auf das Symbol **Quellcodeverwaltung öffnen** oder führe in der Befehlspalette **GitWeave: Quellcodeverwaltung öffnen** aus.
2. Klicke auf **Aktualisieren**. Du siehst dann, was gesendet, empfangen oder zusammengeführt wird und was blockiert ist.
3. Wähle einzelne Notizen aus oder ab und klicke auf **Diff-Vorschau**, um die Änderungen vor dem Upload Zeile für Zeile zu prüfen.
4. Gib bei Bedarf eine Commit-Nachricht ein und klicke auf **Jetzt synchronisieren**.
5. Öffne eine synchronisierte Notiz und führe **GitWeave: Notiz-Verlauf öffnen** aus, um frühere Stände vom Host zu vergleichen. **Stand wiederherstellen** legt vorher eine Sicherung unter `_gitweave-backups/` an, **Als Kopie speichern** lässt die Notiz unverändert.
6. Hast du eine Notiz versehentlich gelöscht, führe **GitWeave: Gelöschte Notizen wiederherstellen** aus, wähle sie aus und klicke auf **Auswahl wiederherstellen**.

## 6. Zweites Gerät einrichten (Desktop oder mobil)

1. Installiere GitWeave auf dem zweiten Gerät über die Community-Erweiterungen oder BRAT.
2. Füge unter **Einstellungen -> GitWeave -> Git-Konten** dein Git-Konto mit Zugriffstoken hinzu.
3. Lege eine Ordner-Zuordnung mit demselben Repository, Branch und Ordnerpfad an.
4. Falls du die Ende-zu-Ende-Verschlüsselung nutzt, schalte **Ende-zu-Ende-Verschlüsselung aktivieren** auch hier ein und gib dieselbe Passphrase ein. Ein Salt musst du nicht übertragen, denn das Format `GWV2` enthält alles, was GitWeave neben der Passphrase zum Entschlüsseln braucht.

## 7. Private Inhalte und Ausschlussregeln

- Eine ganze Notiz schließt du mit `sync: false` oder `private: true` in ihrem YAML-Frontmatter aus.
- Mit **Frontmatter "publish: true" voraussetzen** lädst du nur Notizen hoch, die du dafür markiert hast. GitWeave überspringt dann jede Notiz, in deren YAML-Frontmatter dieser Eintrag fehlt:

  ```yaml
  ---
  publish: true
  ---
  ```

  Lass die Option aus, wenn du alle Notizen synchronisieren willst. Einzelheiten stehen unter [Nur markierte Notizen hochladen](FEATURES.de.md#nur-markierte-notizen-hochladen).
- Private Absätze entfernt GitWeave nur aus der hochgeladenen Fassung, wenn du sie in `%%private ... %%` oder `<!-- gitweave:private -->...<!-- /gitweave:private -->` einschließt.
- Weitere Dateien schließt du mit einer Datei `gitweave.ignore` im zugeordneten Ordner aus. Sie enthält ein Muster pro Zeile, in derselben Schreibweise wie `.gitignore`.

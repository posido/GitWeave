# GitWeave Funktionsübersicht

[English](FEATURES.md) | Deutsch

GitWeave synchronisiert Obsidian-Vaults über HTTPS mit GitHub, GitLab und Forgejo oder Gitea. Desktop und Mobilgeräte funktionieren gleich. Ein lokales `git` brauchst du nicht, und GitWeave bringt keine npm-Abhängigkeiten zur Laufzeit mit.

## Private Repositories anlegen und Schutz vor öffentlichen Repositories

Ein neues Repository kannst du direkt im Dialog der Ordner-Zuordnung anlegen. Auf GitHub, GitLab und Forgejo oder Gitea ist es standardmäßig privat.

Stellst du es auf öffentlich, warnt GitWeave dich vor dem Anlegen. In der Repository-Auswahl steht hinter jedem Repository `[Privat]` oder `[Nicht privat]`.

In jeder neuen Ordner-Zuordnung ist **Nur private Repositories erlauben** eingeschaltet. Vor jedem Upload fragt GitWeave die Sichtbarkeit des Repositorys über die API des Hosts ab.

Ist das Ziel-Repository öffentlich, bricht GitWeave mit `PUBLIC_REPO_BLOCKED` ab. Nur die Sichtbarkeit `private` besteht die Prüfung. Repositories mit der Sichtbarkeit `internal` auf GitLab und GitHub Enterprise bleiben gesperrt.

Schalte den Schutz nur in Zuordnungen aus, die du bewusst öffentlich machen willst.

## Ein Ordner, mehrere Ziele

Eine Ordner-Zuordnung kann mehrere Ziele haben. Derselbe Vault-Ordner lässt sich so gleichzeitig mit GitHub, GitLab und einem eigenen Forgejo-Server synchronisieren.

Ziele fügst du im Dialog der Zuordnung hinzu, wechselst oder entfernst sie dort. Vor dem Speichern prüft GitWeave, ob ein Ziel doppelt eingetragen ist.

In der Quellcodeverwaltung wechselst du zwischen den Zielen, um Diffs anzusehen, Notizen vorzumerken oder zu einem bestimmten Host zu pushen.

## Ganzer Vault oder einzelne Ordner

Synchronisiere den ganzen Vault oder einzelne Unterordner. Jede Zuordnung hat ihren eigenen Zeitplan, ihr Transformationsprofil, ihre Datenschutzregeln und ihre Verschlüsselung.

Ausschlussregeln für einen Ordner stehen in `gitweave.ignore`. Wie bei gitignore schließt eine Regel, die auf einen Ordner passt, auch dessen gesamten Inhalt aus. Regeln wie `!*.md` oder `!**/*.md` öffnen einen ausgeschlossenen Ordner nicht wieder. Für eine Ausnahme darin nennst du den Pfad, zum Beispiel `!Privat/oeffentlich.md`. Verschiebst du einen zugeordneten Ordner in Obsidian oder benennst ihn um, passt GitWeave den Pfad in der Zuordnung automatisch an.

## Ein Commit pro Sync, mit erkannten Umbenennungen

GitWeave fasst neue, geänderte, umbenannte und gelöschte Dateien pro Sync in einem Commit auf dem Host zusammen:

- Bei GitHub nutzt es die Git Data API (Blobs, Trees, Commits und Refs). Der erste Sync in ein leeres Repository erzeugt einen zusätzlichen Commit.
- Bei GitLab nutzt es die Commits API mit mehreren Aktionen pro Aufruf, darunter `move` für Umbenennungen.
- Bei Forgejo und Gitea nutzt es den Contents-Endpunkt für mehrere Dateien. Server vor Version 1.20 haben ihn nicht und bekommen stattdessen einen Commit pro Datei.

Symbolische Links, Submodule und Dateien in Git LFS synchronisiert GitWeave nicht und lässt beide Seiten unverändert. Übersprungene LFS-Dateien stehen in der Quellcodeverwaltung, ebenso lokale Dateien, an deren Stelle im Repository ein Link liegt.

Umbenennungen erkennt GitWeave lokal und auf dem Host am gleichen Blob-SHA-1. So geht der Verlauf nicht durch Löschen und Neuanlegen verloren. In verschlüsselten Zuordnungen wird eine umbenannte Datei gelöscht und neu angelegt, weil der Pfad in die Verschlüsselung eingeht.

Hosts begrenzen, wie viele Anfragen ein Konto senden darf, GitHub zum Beispiel auf 5.000 pro Stunde und auf deutlich weniger innerhalb einer Minute. Textdateien bis 512 KB gehen gebündelt an GitHub. Bilder, verschlüsselte Dateien und jeder Download brauchen je eine Anfrage. Erreicht ein Download das Limit, behält GitWeave die schon geladenen Dateien und macht beim nächsten Sync weiter. Erreicht ein Upload das Limit, entsteht kein Commit, außer für die erste Datei in einem leeren GitHub-Repository. Synchronisiere erneut zu der Uhrzeit, die in der Meldung steht: GitHub behält die schon empfangenen Dateien, und der Upload macht dort weiter. Startest du Obsidian dazwischen neu, beginnt der Upload von vorn.

## Secret-Guard und Datenschutz-Filter

Vor dem Upload durchsucht GitWeave vorgemerkte Textdateien nach API-Schlüsseln, Zugriffstoken und privaten Schlüsseln im PEM-Format. Jeder Fund blockiert den Push und öffnet einen Dialog mit einer maskierten Vorschau.

Mit **GitWeave: Zugeordnete Ordner nach Zugangsdaten prüfen** kannst du deine Notizen jederzeit prüfen, ohne etwas zu pushen. Dauerhaft erlaubte Zugangsdaten stehen auch in der Liste und sind dort gekennzeichnet. Der Secret-Guard hat einen eigenen Schalter und arbeitet auch, wenn der Datenschutz-Filter aus ist.

### Einen Fund trotzdem hochladen

Der Dialog bietet drei Antworten:

- **Push abbrechen** lädt nichts hoch. Entferne die Zugangsdaten aus der Notiz und synchronisiere erneut.
- **Einmalig trotzdem pushen** lädt die gezeigten Funde dieses Mal hoch. Nach der nächsten Änderung an der Notiz fragt GitWeave wieder.
- **Dauerhaft erlauben** lädt die gezeigten Funde ebenfalls hoch und merkt sich genau diese Zugangsdaten für dieses Repository, diese Dateien und dieses Gerät. Ändern sie sich, kommen neue dazu, benennst du die Datei um oder schaltest du die Verschlüsselung aus, fragt GitWeave wieder. Um die Freigaben einer Zuordnung zurückzunehmen, öffne ihre Einstellungen und klicke neben **Dauerhaft erlaubte Zugangsdaten** auf **Zurücksetzen**. GitWeave speichert nur Prüfsummen der Zugangsdaten, und zwar im Schlüsselbund des Systems. Der Knopf fehlt, wenn GitWeave nicht erkennt, wo die Zugangsdaten enden.

Willst du eine Zeile auf allen Geräten erlauben, schreib `gitweave-allow-secret` hinein. Als `%% gitweave-allow-secret %%` bleibt der Zusatz in der Leseansicht der Notiz unsichtbar. Die Prüfung überspringt dann die ganze Zeile, auch weitere Zugangsdaten darin. Willst du die Notiz als Gist oder Snippet teilen oder ein Issue daraus anlegen, schreib den Zusatz ohne `%%`, denn Kommentare werden vor dieser Prüfung entfernt.

Ist ein Fund beim nächsten automatischen Sync nicht mehr da, schließt sich der Dialog von selbst.

Hochgeladene Zugangsdaten bleiben in der Git-Historie, auch wenn du sie später aus der Notiz löschst. In einem Passwortmanager sind sie besser aufgehoben. Hast du welche versehentlich hochgeladen, widerrufe sie dort, wo du sie erstellt hast.

### Notizen ausschließen

Über das Frontmatter steuerst du, was deinen Vault verlässt:

- Mit `private: true` im YAML-Frontmatter schließt du eine Notiz aus. Im Zweifel bleibt die Notiz in deinem Vault: Auch ein leeres `private:`, das Obsidian als Kästchen mit Strich zeigt, oder ein anderer Wert schließt sie aus. Nur ein klares Nein (`false`, `no`, `off`, `nein` oder `0`) erlaubt den Upload.
- Auch `sync: false` schließt eine Notiz aus, ebenso `no`, `off`, `nein`, `0` und `exclude`. Ein leeres `sync:` tut das nicht. Diesen Schlüssel kannst du pro Zuordnung unter **Ausschluss-Schlüssel im Frontmatter** umbenennen.
- Das Frontmatter muss in der ersten Zeile mit `---` beginnen und mit einem weiteren `---` enden. Manche Editoren beschädigen es und speichern zum Beispiel `\---`. Beginnt eine Notiz mit beschädigtem Frontmatter, das einen Eintrag `private` oder `sync` enthält, bleibt sie in deinem Vault.
- Die Quellcodeverwaltung nennt bei jeder ausgeschlossenen Notiz den Grund. Liegt eine Notiz schon auf dem Host, wenn du sie ausschließt, bleibt die Kopie dort, bis du sie löschst.
- Mit **Frontmatter "publish: true" voraussetzen** kannst du [nur markierte Notizen hochladen](#nur-markierte-notizen-hochladen).
- Eine ausgeschlossene Notiz, die du nicht bearbeitet hast, bekommt weiterhin Änderungen vom Host. Wird sie auf dem Host gelöscht, bleibt deine Fassung erhalten.
- Private Absätze schließt du in `%%private ... %%` oder `<!-- gitweave:private -->...<!-- /gitweave:private -->` ein. GitWeave entfernt sie beim Upload und lässt deine lokale Notiz unverändert.

### Nur markierte Notizen hochladen

Normalerweise lädt GitWeave jede Notiz im zugeordneten Ordner hoch, die du nicht ausgeschlossen hast. Mit **Frontmatter "publish: true" voraussetzen** kehrst du das für eine Zuordnung um: GitWeave lädt dann nur Notizen hoch, die diesen Eintrag enthalten, und überspringt alle anderen.

```yaml
---
publish: true
---
```

- Der Eintrag erlaubt nur den Upload. Wer die Notiz lesen kann, hängt von der Sichtbarkeit deines Repositorys ab.
- `private: true` und `sync: false` haben Vorrang. Eine Notiz mit einem dieser Einträge bleibt in deinem Vault, auch wenn zusätzlich `publish: true` darin steht.
- Die Option gilt für Markdown-Notizen. Bilder, PDFs, Canvas- und andere Dateien werden weiterhin hochgeladen. Sollen sie lokal bleiben, schließe sie mit `gitweave.ignore` aus.
- Sie wirkt nur, solange **Datenschutz-Filter aktivieren** eingeschaltet ist.
- Schaltest du die Option später ein, bleiben bereits hochgeladene Notizen auf dem Host. Deine Änderungen daran lädt GitWeave aber nicht mehr hoch. Die Quellcodeverwaltung warnt dich vor diesen Notizen. Lösche sie auf dem Host, wenn sie dort nicht liegen sollen.
- In der Quellcodeverwaltung steht bei jeder übersprungenen Notiz der Grund `Übersprungen, weil im Frontmatter "publish: true" fehlt`.

## Ende-zu-Ende-Verschlüsselung (GWV2)

Pro Ordner-Zuordnung kannst du Dateien auf deinem Gerät verschlüsseln lassen, bevor sie hochgeladen werden. GitWeave nutzt dafür WebCrypto mit PBKDF2-SHA-256 (600.000 Iterationen) und AES-256-GCM.

Jeder verschlüsselte `GWV2`-Blob enthält sein zufälliges Salt, die Zahl der Iterationen und den IV. Der relative Dateipfad geht als AAD in GCM ein, damit niemand unbemerkt Dateien vertauschen kann.

Verschlüsselt ist der Inhalt der Dateien. Dateinamen, Ordnerstruktur und die ungefähre Dateigröße bleiben auf dem Host sichtbar.

Auf einem zweiten Gerät gibst du in den Einstellungen dieselbe Passphrase ein. Wurde eine Datei schon verschlüsselt synchronisiert, nimmt GitWeave vom Host keine unverschlüsselte Fassung mehr an. So kann niemand die Verschlüsselung durch Klartext ersetzen.

Unverschlüsselte Dateien auf dem Host, die GitWeave nie synchronisiert hat, lässt es in Ruhe und führt sie als nicht synchronisiert auf. Das betrifft zum Beispiel eine README, die mit dem Repository angelegt wurde.

### Verschlüsselung später einschalten

Schaltest du die Verschlüsselung für eine bestehende Zuordnung ein oder änderst die Passphrase, lädt der nächste Sync alle Dateien neu hoch. Synchronisiere vorher alle Geräte, damit auf keinem noch Änderungen mit der alten Einstellung liegen. Ändere die Einstellung dann auf einem Gerät, synchronisiere und wiederhole die Änderung auf den anderen.

Im Repository bleiben lesbar: ältere Fassungen in der Git-Historie, Dateien, die GitWeave nie synchronisiert hat, und Notizen, die du erst nach dem Upload ausgeschlossen hast. Soll nichts Lesbares übrig bleiben, wechsle in ein neues Repository:

1. Synchronisiere alle deine Geräte.
2. Lege auf der Website deines Git-Hosts ein neues, leeres privates Repository an. Nimm dafür nicht **Repository neu anlegen** in GitWeave, denn das fügt eine lesbare README hinzu.
3. Öffne die Zuordnung auf einem Gerät. Wähle das neue Repository, schalte **Ende-zu-Ende-Verschlüsselung aktivieren** ein, gib eine **Verschlüsselungs-Passphrase** ein und klicke auf **Zuordnung speichern**. Mach das alles in einem Schritt, damit nichts unverschlüsselt hochgeladen wird.
4. Synchronisiere. Öffnet die Zuordnung Pull Requests, nutze für diesen ersten Sync direkte Commits, weil das leere Repository noch keinen Branch hat. GitWeave fängt mit dem neuen Repository von vorn an und lädt alle Dateien verschlüsselt hoch.
5. Ändere die Zuordnung auf deinen anderen Geräten genauso, mit derselben Passphrase, und synchronisiere sie.
6. Prüfe das neue Repository und lösche danach das alte auf dem Host.

Schaltest du die Verschlüsselung aus, werden alle Dateien unverschlüsselt hochgeladen. Ältere Fassungen bleiben unverändert in der Git-Historie.

## Commit-Signaturen und vertrauenswürdige Autoren

Im Notiz-Verlauf steht **Verifiziert** neben einem Commit, wenn der Git-Host dessen kryptografische Signatur bestätigt.

Mit **Verifizierte Commit-Signaturen beim Pull verlangen** blockierst du pro Zuordnung jeden Pull, bei dem ein neuer Commit keine verifizierte Signatur hat (`UNVERIFIED_COMMIT`).

Commits, die GitWeave mit einem Zugriffstoken erstellt, signieren die Hosts meist nicht. Nutze die Signaturprüfung und die Autorenliste deshalb nicht auf einem Gerät, das Commits von GitWeave auf deinen anderen Geräten empfängt.

Zusätzlich kannst du pro Zuordnung **Vertrauenswürdige Commit-Autoren** eintragen. GitWeave prüft dann jeden Commit im verglichenen Bereich und verlangt eine kryptografisch verifizierte Signatur. Die Logins von Autor und Committer müssen beide auf der Liste stehen. Auf GitHub gilt auch der Committer `web-flow`, den GitHub für Commits aus der Weboberfläche verwendet. Ist der Verlauf nicht verifiziert, auseinandergelaufen oder unvollständig oder steht ein Autor nicht auf der Liste, bricht der Pull ab (`UNTRUSTED_COMMIT_AUTHOR`). Die Liste funktioniert mit GitHub und Forgejo oder Gitea. Bei GitLab geht das nicht, weil die Commit-API dort keine verifizierten Benutzernamen liefert.

## Arbeits-Branch mit Pull oder Merge Request

Wähle pro Ziel den Commit-Modus **Arbeits-Branch und Pull Request** oder schalte ihn direkt in der Quellcodeverwaltung um.

GitWeave schreibt die Änderungen dann in einen Arbeits-Branch, der nach der Zuordnung benannt ist (zum Beispiel `gitweave/sync-vault-notizen`). Dazu öffnet oder aktualisiert es einen Pull Request auf GitHub oder Forgejo oder einen Merge Request auf GitLab.

## Einzelne Notizen als privaten Gist oder Snippet teilen

Führe in einer geöffneten Notiz **GitWeave: Aktuelle Notiz als privaten Gist oder Snippet teilen** aus. GitWeave wendet zuerst den Datenschutz-Filter an, wandelt Wikilinks in GitHub CommonMark um und startet den Secret-Guard.

Standardmäßig entsteht ein Secret Gist auf GitHub oder ein Private Snippet auf GitLab. Einen Secret Gist kann jeder lesen, der den Link kennt. Ein Private Snippet sieht nur dein eigenes GitLab-Konto.

GitWeave speichert `gitweave_share_id`, `gitweave_share_account`, `gitweave_share_filename` und `gitweave_share_url` über `processFrontMatter` im Frontmatter der Notiz.

Führst du den Befehl mit demselben Konto noch einmal aus, wird die bestehende Freigabe aktualisiert, auch wenn du die Notiz inzwischen umbenannt hast. Eine öffentliche Freigabe bleibt öffentlich, und GitWeave vermerkt das in `gitweave_share_public`. Gehört die Notiz zu einer verschlüsselten Zuordnung, musst du den Upload als Klartext ausdrücklich bestätigen.

## Vault-Changelog aus der API

**GitWeave: Vault-Changelog aus Remote-Historie erstellen** fasst die Änderungen auf dem Host zusammen, ohne dass du ein `.git`-Verzeichnis brauchst. Zur Wahl stehen die letzten 7, 30 oder 90 Tage.

Pro Ziel und Tag schreibt GitWeave einen Markdown-Bericht nach `_gitweave-changelogs/`, in der Sprache deiner Oberfläche. Er listet erstellte, aktualisierte, umbenannte und gelöschte Notizen getrennt auf und verlinkt sie als Obsidian-`[[Wikilinks]]`. Diesen Ordner lädt GitWeave nie hoch, weil ein Bericht das private Repository einer anderen Zuordnung beschreiben kann.

Der Commit-Verlauf im Bericht zeigt kurze SHAs, Datum, Autoren und die Markierung `[Verifiziert]`. Ein Bericht umfasst die 25 neuesten Commits und weist darauf hin, wenn ältere fehlen können.

## Issues als Notizen, in beide Richtungen

**GitWeave: Repository-Issues in den Vault synchronisieren** importiert Issues aus GitHub, GitLab oder Forgejo nach `<zugeordneter-Ordner>/Issues/<owner>__<repo>/issue-<nummer>-<slug>.md`.

GitWeave ändert nur seine eigenen Frontmatter-Schlüssel und den Block `<!-- gitweave:issue-start/end -->`. Deine Notizen und dein übriges Frontmatter bleiben erhalten. Aus dem Issue-Text entfernt es ausführbare Plugin-Codeblöcke und externe Tracking-Bilder.

Pull Requests filtert GitWeave bei GitHub automatisch heraus. Vertrauliche GitLab-Issues importiert es nicht, weil die Issue-Notizen Teil des synchronisierten Ordners werden. Um ein Issue zu schließen oder wieder zu öffnen, ändere `issue_state` im YAML-Frontmatter der Notiz (`open` oder `closed`) und synchronisiere die Issues erneut.

Mit **GitWeave: Repository-Issue aus aktueller Notiz erstellen** legst du aus einer geöffneten Notiz ein Issue an. Vorher laufen Datenschutz-Filter und Secret-Guard.

## Große Dateien ausschließen

Dateien, die das Limit **Maximale Dateigröße (MB)** überschreiten, werden nicht synchronisiert. Sie stehen in der Quellcodeverwaltung und in der Vorschau unter **Übersprungene große Dateien**. Größere Dateien vom Host lädt GitWeave auch nicht herunter und führt sie als nicht synchronisiert auf. GitLab nennt in seiner Dateiliste keine Dateigrößen, deshalb gilt das nicht für Downloads von GitLab.

Klicke bei einer zu großen Datei auf **Ausschließen...**. Du kannst dann genau diese Datei, alle Dateien mit derselben Endung (`**/*.ext`) oder den ganzen Ordner (`ordner/**`) in `gitweave.ignore` eintragen. Eine schon vorhandene Regel wird nicht doppelt angelegt.

## Quellcodeverwaltung, Diff-Vorschau und Notiz-Verlauf

Die Quellcodeverwaltung zeigt, was gesendet, empfangen oder zusammengeführt wird, dazu Konflikte und zu große Dateien. Notizen, die hochgeladen werden sollen, kannst du einzeln aus- und abwählen und ihre Änderungen vor dem Sync Zeile für Zeile ansehen.

Mit **GitWeave: Notiz-Verlauf öffnen** siehst du die Commits einer zugeordneten Notiz auf dem Host, auf dem Desktop und mobil. Vergleiche einen früheren Stand mit deiner aktuellen Fassung, stelle ihn mit automatischer Sicherung wieder her oder speichere ihn als Kopie. **Ältere Fassungen laden** am Ende der Liste geht weiter zurück.

Der Verlauf reicht auch in die Zeit zurück, in der die Notiz anders hieß. GitHub und GitLab melden Umbenennungen selbst. Bei Forgejo und in verschlüsselten Zuordnungen vergleicht GitWeave die Notiz mit den Dateien, die derselbe Commit entfernt hat. Stimmt mindestens die Hälfte der Zeilen überein, gilt sie als umbenannt. Hast du eine Notiz gerade erst umbenannt, synchronisiere zuerst.

Mit einem Rechtsklick auf eine Notiz, auf dem Handy durch langes Drücken, öffnest du ihren Verlauf, teilst sie oder schließt sie vom Sync aus. Beim Ausschließen setzt GitWeave den **Ausschluss-Schlüssel im Frontmatter**, mit **Wieder synchronisieren** entfernt es ihn.

## Gelöschte Notizen wiederherstellen

Führe **GitWeave: Gelöschte Notizen wiederherstellen** aus. Ein Rechtsklick auf einen Ordner zeigt nur die Notizen, die dort gelöscht wurden. Die Liste enthält Dateien, die in deinem Vault fehlen, aber im Commit-Verlauf des Repositorys noch vorhanden sind. Es spielt keine Rolle, ob du sie in Obsidian, auf einem anderen Gerät oder auf dem Host gelöscht hast. Klicke auf eine Notiz, um ihre Fassungen anzusehen, oder wähle mehrere aus und stelle von jeder die letzte Fassung wieder her.

- Notizen, die du seit dem letzten Sync gelöscht hast, stehen ganz oben. Sie liegen bis zum nächsten Sync noch auf dem Host.
- Ist inzwischen anderswo eine Datei mit demselben Namen oder Inhalt aufgetaucht, weist die Liste darauf hin, dass die Notiz vermutlich nur verschoben oder umbenannt wurde. **Alle auswählen** lässt solche Notizen aus. GitWeave erkennt nicht jede Umbenennung, vor allem nicht bei Forgejo und in verschlüsselten Zuordnungen. Sieh die Liste also durch, bevor du viele Notizen auf einmal wiederherstellst.
- Beim Wiederherstellen aus der Liste ersetzt GitWeave nie eine vorhandene Datei.
- `%%private ... %%`-Blöcke und ausgeschlossene Notizen wurden nie hochgeladen und lassen sich deshalb nicht wiederherstellen.
- Der zugeordnete Ordner muss vorhanden sein. Hast du ihn gelöscht, lege ihn zuerst wieder an.

GitWeave prüft bis zu 60 Commits einzeln und überspringt eigene Commits, die laut ihrer Nachricht nichts gelöscht haben. Weiter zurück vergleicht es ältere Stände des Repositorys in wachsenden Abständen. Der Dialog weist dann darauf hin, dass Notizen, die es nur kurz gab, fehlen können. Die Suche braucht bis zu rund 150 Anfragen, bei GitLab mehr, wenn das Repository einige Hundert Dateien enthält.

## Abgebrochene Syncs, Sicherungen und Zusammenführen

GitWeave hält die Phasen jedes Syncs in einem dauerhaften Protokoll fest. Bricht ein Sync ab, etwa mobil oder bei schlechter Verbindung, stellt GitWeave beim nächsten Start einen sauberen Zustand wieder her.

Automatische Syncs halten an, wenn der zugeordnete Ordner keine synchronisierbaren Dateien mehr enthält und dadurch zwei oder mehr synchronisierte Dateien auf dem Host gelöscht würden. Dasselbe gilt, wenn der Ordner auf dem Host leer ist und zwei oder mehr synchronisierte Dateien in deinem Vault im Papierkorb landen würden. Wenn du die Dateien löschen willst, führe den Plan über **Diff-Vorschau** in der Quellcodeverwaltung aus. Solange der Ordner noch irgendeine andere Datei enthält, werden Löschungen normal synchronisiert.

Den Sync-Stand führt GitWeave getrennt nach Gerät und Vault-Ordner. Ein Dienst, der auch die Plugin-Einstellungen synchronisiert, kann die Stände deshalb nicht vermischen.

Bevor GitWeave lokale Dateien ändert, sichert es sie unter `_gitweave-backups/`. Abgelaufene Sicherungen und Dateien, die auf dem Host gelöscht wurden, verschiebt es über `FileManager.trashFile` in den Papierkorb von Obsidian.

Gleichzeitige Änderungen an verschiedenen Stellen führt ein Drei-Wege-Merge automatisch zusammen. Überschneiden sie sich, öffnet sich ein Dialog mit **Lokal behalten**, **Remote übernehmen** und **Beide behalten**. Den Text kannst du dort auch direkt bearbeiten. Vorausgewählt ist die lokale Version. Der Dialog zeigt für jede Datei an, was gerade ausgewählt ist. Hat sich die Frage inzwischen erledigt, schließt der nächste automatische Sync den Dialog. Hast du selbst Text eingegeben, bleibt er offen, damit du den Text kopieren kannst.

## Markdown für GitHub oder eine Website umwandeln

In deinem Vault bleiben Wikilinks, Einbettungen und Callouts, wie sie sind. Für den Upload kannst du pro Zuordnung ein Profil wählen:

- **Keine (Rohdateien)** lädt die Dateien unverändert hoch.
- **GitHub CommonMark** schreibt Wikilinks und Callouts so um, dass GitHub, GitLab und Forgejo sie sauber darstellen.
- **Veröffentlichung als statische Website (Links und Assets)** schreibt Links und Einbettungen für Quartz und Astro um.

Beide Umwandlungen lösen Links so auf wie Obsidian. Passt ein Anhang ohne Pfadangabe zu keiner synchronisierten Datei im zugeordneten Ordner, zeigt der Link in den eingestellten Asset-Ordner. GitWeave erzeugt die Links beim Upload einer Notiz. Verschiebst du ein Linkziel, ändert sich der veröffentlichte Link also erst, wenn du die Notiz das nächste Mal bearbeitest. Eingebettete Bilder aus dem Asset-Ordner kommen auf anderen Geräten mit ihrem vollständigen Vault-Pfad an.

## Oberfläche auf Deutsch und Englisch, Scorecard

GitWeave übernimmt über `getLanguage()` die Sprache deiner Obsidian-Oberfläche. Es ist vollständig auf Deutsch und Englisch übersetzt, und du kannst die Sprache in den Einstellungen auch fest wählen.

Alle Zugangsdaten liegen über Obsidians `SecretStorage` im Schlüsselbund des Systems. Netzwerkanfragen laufen über Obsidians `requestUrl`, nur zu den Hosts deiner Konten und über HTTPS. Einfaches HTTP geht nur für localhost, und nur wenn du es für das Konto einschaltest.

# Immich Swipe (Repo-Notizen für Agenten)

## Kurzüberblick
- Single-Page-App (Vue 3 + TypeScript + Tailwind) zum Durchsehen von Immich-Fotos: rechts = behalten, links = (in den Papierkorb) löschen.
- Kein eigener Backend-Service: Browser spricht Immich API direkt an (oder über den eingebauten Proxy des Docker-Images, siehe unten).
- State-Management über Pinia (`src/stores/*`), Routing über `vue-router` (`src/router/index.ts`).
- Stand und offene Punkte: `plan/README.md`.

## Quickstart (lokal)
- Voraussetzungen: Node.js 20.19+ oder 22.12+ (Vite 7; Docker-Build nutzt `node:22-alpine`, CI Node 20), npm.
- Install: `npm install`
- Dev-Server: `npm run dev` (Vite, Port `5173`, `host: true`)
- Build: `npm run build`
- Preview: `npm run preview`
- Typecheck: `npm run type-check`
- Tests: `npm test` (Vitest + jsdom, `tests/`)
- Docker-Smoke-Test: `docker/smoke-test.sh <image>`

## Konfiguration (.env / Login-Flow)
- `.env` Variablen (siehe `env.example` / `README.md`):
  - `VITE_SERVER_URL` (Immich-URL wie im Browser; im Docker-Image zugleich Ziel des eingebauten Proxys; Details siehe „API/Proxy/CORS“)
  - `VITE_USER_<N>_NAME`, `VITE_USER_<N>_API_KEY` (alle Slots mit API-Key, aufsteigend sortiert, Lücken erlaubt; fehlender Name → `User <N>`; Werte werden getrimmt)
  - `IMMICH_URL` ist **keine** Vite-Variable, sondern optionale Runtime-Env des Containers: überschreibt `VITE_SERVER_URL` als Proxy-Ziel (nur nötig, wenn der Container Immich unter einer anderen Adresse erreicht als der Browser, oder beim generischen GHCR-Image ohne `VITE_SERVER_URL`)
  - Hinweis: `src/vite-env.d.ts`, `Dockerfile` und `docker-compose.yml` sind aktuell bis `N=5` verdrahtet; für mehr User diese Stellen erweitern.
- Verhalten:
  - 1 User in `.env`: Auto-Login (keine Login-Seite)
  - >1 User in `.env`: User-Auswahl (`/select-user`)
  - keine `.env`: manuelles Login (`/login`), Config wird in `localStorage` gespeichert
- Gespeicherter Login (`src/stores/auth.ts`): Mit `.env`-Usern gilt ein gespeicherter Login nur, wenn Server-URL und API-Key noch zu einem `.env`-User passen (sonst verworfen → Auswahl/Auto-Login). Ohne `.env`-User werden Logins aus einem früheren `.env`-Build verworfen. Der User-Name wird beim Reload wiederhergestellt (#8).
- Wichtige lokale Storage Keys:
  - Auth: `immich-swipe-config` (Server-URL, API Key, `userName`, `source: 'env' | 'manual'`)
  - UI: `immich-swipe-theme`, `immich-swipe-skip-videos`, `immich-swipe-tutorial-seen`
  - Präferenzen: `immich-swipe-preferences:<server>:<user>` (Reihenfolge, Album-Filter, Album-Hotkeys, Reviewed-Tag `{ enabled, name }`)
  - URL-Filter: `immich-swipe-url-filter` (sessionStorage, nur bis zum Öffnen des Review-Screens)
  - Stats: `immich-swipe-stats:<server>:<user>` (keep/delete Counter)
  - Review-Cache: `immich-swipe-reviewed:<server>:<user>` (bereits gesehene IDs + keep/delete)
- Security-Hinweis: `VITE_*` Variablen sind Build-Time und landen im Frontend-Bundle → `VITE_USER_*_API_KEY` nur für private Deployments/Images nutzen (nicht öffentlich publishen).

## API/Proxy/CORS (wichtigster Stolperstein)
- Immich sendet CORS-Header nur in Dev-Builds (`enableCors()` nur bei `isDev`). Ein Browser auf einer anderen Origin wird ohne Zusatz-Setup blockiert („Failed to fetch“/„NetworkError“).
- Zentrale Request-Helfer:
  - `src/composables/useImmich.ts` → `apiRequest()` baut URLs als `authStore.apiBaseUrl + endpoint`
  - `apiBaseUrl` (`src/stores/auth.ts`): mit eingebautem Proxy `<app-origin><BASE_URL>api`, sonst `immichBaseUrl + '/api'`
  - `immichBaseUrl` normalisiert `serverUrl` (entfernt ggf. `/api` am Ende) und wird immer für „Open in Immich“ genutzt
- Eingebauter Proxy (Docker):
  - Ziel: `IMMICH_URL` (Runtime-Env, Override), sonst `VITE_SERVER_URL` (per `ARG`/`ENV` im Runtime-Stage des `Dockerfile` ins Image gebacken). Beide sind im Normalfall dieselbe Adresse; ein separates `IMMICH_URL` braucht es nur für Docker-interne Namen (`http://immich-server:2283`) oder wenn die öffentliche Domain im LAN nicht erreichbar ist.
  - `docker/40-immich-swipe.sh` (läuft via `/docker-entrypoint.d/` vor nginx) schreibt `/etc/nginx/immich-swipe/runtime.conf`: `location ^~ /api/` → Ziel, Auflösung per `resolver` zur Request-Zeit, kein Buffering.
  - `nginx.conf` liefert `/config.js` (`window.__IMMICH_SWIPE__ = { proxy: true|false }`, no-store). `public/config.js` ist der statische Default (proxy: false) für Dev, Preview und Hosting ohne Docker. `index.html` lädt `config.js` vor der App.
  - Weder `IMMICH_URL` noch `VITE_SERVER_URL`: direkter Zugriff (CORS nötig), `/api/` auf der App antwortet mit JSON-Hinweis (404).
  - Ungültige `IMMICH_URL` → Container bricht beim Start mit Fehlermeldung ab. Unbrauchbare `VITE_SERVER_URL` (mit Pfad, z.B. alter `/immich-api`-Workaround, oder `localhost`) → nur Warnung, Proxy aus.
- Fehlermeldungen: `apiRequest()` übersetzt Netzwerkfehler (CORS/nicht erreichbar/Mixed Content), Nicht-JSON-Antworten und Immich-Fehler (v2 `message[]`, v3 `errors[]`) in verständliche Texte; LoginView zeigt sie nach „Failed to connect:“ an.

## Immich API (Erkenntnisse / relevante Endpoints)
- Alle Requests gehen an `authStore.apiBaseUrl` (endet auf `/api`) und nutzen den Header `x-api-key`.
- Connection-Check: `GET /users/me`
- Unterstützt: Immich v1.116+ inkl. v2.x und v3.x
- Random Asset: `POST /search/random` mit Body `{ size, visibility: 'timeline', type?: 'IMAGE' }` (`GET /assets/random` existiert in v3 nicht mehr)
- Chronologisch: `POST /search/metadata` mit Body `{ order, page, size, visibility: 'timeline' }`; Paging über `assets.nextPage` (`take`/`skip`/`assetType` sind keine gültigen Felder)
- `visibility: 'timeline'` immer explizit senden: v3 liefert sonst auch `hidden` Assets (z.B. Video-Teil von Live Photos)
- v3 validiert mit Zod (unbekannte Felder werden ignoriert, Fehler als `{ message: 'Validation failed', errors: [...] }`)
- Albums:
  - `GET /albums` (v2: nur eigene, daher zusätzlich `?shared=true`; v3: eigene + geteilte, `shared` wird ignoriert)
  - Alben eines Assets: `GET /albums?assetId=<id>` (#20: Anzeige auf der Karte, Rückfrage vor dem Löschen, Häkchen im Album-Picker)
  - Album-Filter (#20) auf `/search/random` und `/search/metadata`: `isNotInAlbum: true` bzw. `albumIds: [id]`. „In irgendeinem Album“ geht mit den flachen Feldern nicht (`albumIds` = Schnittmenge)
  - Asset in Album: `PUT /albums/<albumId>/assets` mit Body `{ "ids": ["<assetId>"] }`
- Server-Version: `GET /server/version` → `{ major, minor, patch }` (ohne Berechtigung). Entscheidet, ob „Not reviewed“ angeboten wird.
- Strukturierter Such-Filter (ab v3.2): `filter` auf `/search/random` und `/search/metadata`. **Nicht mit den (seit v3.2 deprecated) flachen Feldern kombinierbar** (`visibility`, `type`, `isNotInAlbum`, `albumIds`, `order`, `page`, …) → sonst `Validation failed` („Deprecated field … cannot be combined with filter“). `size` bleibt erlaubt.
  - Metadata mit `filter`: Sortierung über `orderBy: { field: 'fileCreatedAt', direction }`, Paging über `cursor` / `assets.nextCursor` statt `page` / `nextPage`
  - „Not reviewed“ (`src/utils/reviewedFilter.ts`): `{ visibility: { eq: 'timeline' }, isFavorite: { eq: false }, hasAlbums: { eq: false }, tagIds: { none: [tagId] } }`; ohne Tag-ID (Tag fehlt / kein `tag.read`) ohne `tagIds`. Skip Videos ergänzt `type: { eq: 'IMAGE' }`. Definition stabil halten: externe Tools (z.B. ein Dashboard, das Unreviewed zählt) senden denselben Filter.
  - Server < v3.2: Option in den Einstellungen ausgeblendet; ist sie trotzdem aktiv (z.B. per URL), fällt die Suche auf „alle“ zurück (Toast).
- Offset-Paging: `page` und `cursor` sind in Immich beide ein Offset. Fallen Assets aus dem Ergebnis (Trash, Tag, Album, Favorit), rutscht der Rest nach. `noteLeftResults()` zählt sie, `loadChronologicalBatch()` geht entsprechend viele Seiten zurück; neue Aktionen, die Assets aus dem Ergebnis nehmen, dort melden.
- Reviewed-Tag (standardmäßig an, abschaltbar; Default `immich-swipe/reviewed`):
  - Tags gehören zum User: kein Abgleich zwischen Accounts. Nur der Besitzer kann ein Asset taggen (Partner-Fotos → `no_permission`, einmaliger Hinweis, nur lokal).
  - 403 (Berechtigung fehlt) oder 404 → einmaliger Hinweis, danach bis zum Reload bzw. zur Änderung der Tag-Einstellung nur lokales Tracking.
  - Tag finden: `GET /tags`, Treffer über `value` (voller Pfad, z.B. `reviewed` oder `parent/child`), nicht `name`
  - Tag anlegen: `PUT /tags` mit `{ "tags": ["<name>"] }` (Upsert, Antwort ist ein Array)
  - Taggen/Entfernen: `PUT` bzw. `DELETE /tags/<tagId>/assets` mit `{ "ids": [...] }`; Antwort pro ID `{ id, success, error? }`, `error: 'duplicate'` = hatte den Tag schon (dann entfernt Undo ihn nicht)
  - Keep, Favorit und Add-to-Album taggen; Delete (Swipe links) nicht. Tag-Requests laufen nacheinander (Queue), damit ein Undo das Taggen nicht überholt. Andere Fehler → Toast, das Review zählt trotzdem.
  - Einmal-Migration „Tag them“: taggt alle IDs der lokalen Keep-Liste (`immich-swipe-reviewed:…`) in Blöcken à 500.
- URL-Parameter `?filter=not-reviewed|not-in-album|all`: `src/utils/urlFilter.ts` liest ihn in `src/router/index.ts` vor `createRouter()` (der Router liest die Location beim Erstellen, und seine Redirects zu Login/User-Auswahl verwerfen die Query), entfernt ihn aus der Adresszeile und `HomeView` übernimmt ihn als Album-Filter.
- Papierkorb:
  - Löschen (Trash): `DELETE /assets` mit Body `{ "ids": ["<assetId>"], "force": false }`
  - Restore: `POST /trash/restore/assets` mit Body `{ "ids": ["<assetId>"] }`
- Favoriten:
  - Toggle/Set: `PUT /assets/<assetId>` mit Body `{ "isFavorite": true|false }` (Antwort wird nicht benötigt; `currentAsset.isFavorite` wird lokal aktualisiert)
- Asset Media:
  - Thumbnail: `GET /assets/<assetId>/thumbnail?size=preview|thumbnail`
  - Original: `GET /assets/<assetId>/original`
- API-Key-Berechtigungen: `user.read`, `asset.read`, `asset.view`, `asset.download`, `asset.delete`, `asset.update`, `album.read`, `albumAsset.create`; für den Reviewed-Tag zusätzlich `tag.read`, `tag.create`, `tag.asset`

## Docker/Deployment
- `docker-compose.yml` baut das Image, veröffentlicht Port `2293:80` und reicht das optionale `IMMICH_URL` als Runtime-Env durch.
- Die `VITE_*` Werte der `.env` werden als **Build-Args** in den Build gebacken (siehe `Dockerfile` + `docker-compose.yml`).
  - Änderung der `VITE_*` Werte erfordert Rebuild (`docker compose up -d --build`); `IMMICH_URL` nur Recreate.
- Runtime-Server ist Nginx (`nginx:alpine`) und serviert `dist/` + `nginx.conf` + `docker/40-immich-swipe.sh` (Entrypoint-Hook).
- Die Build-Stage läuft auf der Build-Plattform (`FROM --platform=$BUILDPLATFORM`), nur die Nginx-Stage pro Zielarchitektur: `dist/` ist plattformunabhängig, und `npm ci` unter QEMU (arm64-Build) stürzte sporadisch ab und hing bis zum Job-Timeout.
- `.gitattributes` erzwingt LF für `*.sh`/`*.conf` (CRLF würde den Entrypoint-Hook brechen).
- CI/CD:
  - `.github/workflows/ci.yml` (PRs + `main`): Type-Check, Tests, Build, Docker-Build + `docker/smoke-test.sh`.
  - `.github/workflows/publish-ghcr.yml` baut, smoke-testet & pushed ein generisches Image (amd64 + arm64) nach GHCR (`ghcr.io/<owner>/<repo>`) bei Push auf `main` und Tags `v*` (keine Build-Args/Keys im Workflow → kein `VITE_SERVER_URL`, daher Konfiguration per `IMMICH_URL` + manuellem Login, Auto-Login nur via Custom Build).
  - `.github/workflows/deploy-gh-pages.yml` deployt den statischen Build bei Push auf `main` nach GitHub Pages (im README nicht mehr beworben).
- Release: Tag `vX.Y` (z.B. über ein GitHub Release) → `publish-ghcr.yml` veröffentlicht `:vX.Y`.

## UI / Design-System
- Farben als Tokens in `src/style.css` (`@theme`): `app`, `surface` (Foto-Karte), `raised` (Sheets), `field`/`field-strong` (Inputs, Chips, Zeilen), `line`, `fg`, `muted`, `primary`/`primary-fg` (monochrom), Bedeutungsfarben `keep`, `delete`, `favorite`. Keine weiteren Akzentfarben (kein Blau/Indigo).
- Dark Mode ist klassenbasiert (`.dark` auf `<html>`, gesetzt vom ui-Store bzw. vorab per Inline-Script in `index.html`); `dark:` folgt also dem App-Toggle, nicht dem System.
- Alle Modals über `src/components/BottomSheet.vue` (Bottom-Sheet auf dem Handy, zentrierter Dialog ab `sm`, Esc/Swipe-down schließt, Safe-Areas). HomeView ignoriert Tastatur-Shortcuts, solange ein `[role="dialog"]` offen ist.
- PWA: `viewport-fit=cover` + Safe-Area-Utilities (`pt-safe`, `pb-safe`, `px-safe`), `public/manifest.webmanifest`, Icons in `public/icons/` (aus `public/favicon.svg` gerendert), `.status-bar-scrim` hält die weiße iOS-Statusleiste im Light Mode lesbar. Kein Service Worker.
- Nur Geräte mit Maus/Tastatur (`pointer-fine:`) zeigen Tastatur-Hinweise und die Hotkey-Zuordnung.

## Code-Map (wichtigste Stellen)
- Routing/Auth:
  - `src/router/index.ts` (Guard: Redirects je nach Login/.env-Konfig)
  - `src/stores/auth.ts` (env-Parsing, `localStorage`, URL-Normalisierung)
- Immich-Integration:
  - `src/composables/useImmich.ts` (Random/chronologisch inkl. Skip-Videos- und Album-Filter, „Not reviewed“ per strukturiertem Filter, Reviewed-Tag inkl. Undo und Einmal-Migration, Server-Version, chronologisches Paging mit geteiltem In-Flight-Request, Alben eines Assets, Delete mit Rückfrage/Restore, Undo zeigt das Asset wieder, Preload, Fehlermeldungen)
  - `src/types/immich.ts` (API-Typen)
  - `src/utils/reviewedFilter.ts` („Not reviewed“-Filter, Versions-Check), `src/utils/urlFilter.ts` (`?filter=`)
- Stores:
  - `src/stores/preferences.ts` (Reihenfolge, Album-Filter, Hotkeys, Reviewed-Tag; pro Server/User)
  - `src/stores/reviewed.ts` (Reviewed-Cache; pro Server/User)
  - `src/stores/ui.ts` (Theme, Skip Videos, Tutorial, Toast/Loading, Statistik)
- Docker/Runtime:
  - `nginx.conf`, `docker/40-immich-swipe.sh`, `docker/smoke-test.sh`, `public/config.js`
- UI/Interaktion:
  - `src/views/HomeView.vue` (Hauptscreen, Keyboard: ←/→ Keep/Delete, ↑ oder Ctrl/⌘+Z = Undo, Enter bestätigt Löschen; Lösch-Rückfrage, Tutorial)
  - `src/components/SwipeCard.vue` (lädt Thumbnail/Video-Original als Blob mit Headern; Videos als `<video autoplay loop controls>`; Info-Zeile unter dem Foto mit Alben + Link „Open in Immich“ als `<a target="_blank">` (#16, #34))
  - `src/components/ActionButtons.vue` (Album, Delete, Favorite, Keep, Undo; Größen per `clamp()` mit px-Grenzen gegen Text-Zoom)
  - `src/components/AppHeader.vue` + `SettingsSheet.vue` (Statistik, Einstellungen: Reihenfolge, Album-Filter, Skip Videos, Reviewed-Tag, Theme, Verlauf zurücksetzen, Logout), `TutorialSheet.vue`, `AlbumPicker.vue`
  - Bausteine: `BottomSheet.vue`, `SegmentedControl.vue`, `AuthLayout.vue` (Login/User-Auswahl), `AppLogo.vue`, `ThemeToggle.vue`, `LoadingOverlay.vue`, `ToastNotification.vue`
  - `src/composables/useSwipe.ts` (Touch+Mouse Swipe-Erkennung)
  - `src/style.css` (Design-Tokens, Dark-Mode-Variante, Safe-Area-Utilities, `.viewport-fit` = feste `100dvh`-Ansicht ohne Scrollen)
- Tests: `tests/*.spec.ts` (Stores, `useImmich` mit gemocktem `fetch`)

## Konventionen für Änderungen
- TypeScript ist `strict` + `noUnusedLocals/noUnusedParameters` aktiv (`tsconfig.json`): saubere Imports/Variablen, sonst Build bricht.
- Beim Hinzufügen neuer `VITE_*` Variablen: `src/vite-env.d.ts`, `env.example` und ggf. `README.md` synchron halten.
- Neue Immich-Calls bevorzugt in `src/composables/useImmich.ts` ergänzen und intern `apiRequest()` nutzen (Fehlerhandling/Headers konsistent halten).

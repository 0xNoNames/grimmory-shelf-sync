# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Grimmory Shelf Sync: a CrossPoint SD-card plugin (firmware 2.1.0, plugin API 1, BOOX Picco). It mirrors one Grimmory
shelf (default `crosspoint`) into a folder on the reader (default `/books/grimmory`). It downloads every EPUB on the
shelf and deletes books it downloaded earlier that have left the shelf. The installable payload is
`grimmory-shelf-sync.crosspoint-plugin/` (Plugin Hub requires the `<id>.crosspoint-plugin` name); everything else is dev tooling. There is no build step and there are no dependencies:
`plugin.js` ships as written.

## Commands

```sh
bun test                                   # all tests (sync + packaging rules, no network)
bun test -t "progress"                     # tests whose name matches
npm test                                   # same suite under Node 22 (what CI runs)
RELEASE_TAG=1.0.0 bun test                 # also check a tag against the manifest version
```

On this machine Node and Python are not installed. Bun is at
`C:\Users\Arthur\AppData\Local\Microsoft\WinGet\Packages\Oven-sh.Bun_Microsoft.Winget.Source_8wekyb3d8bbwe\bun-windows-x64\bun.exe`.

Deploying means uploading the files in `manifest.json` `files` to `/plugins/grimmory-shelf-sync/` on the reader (on the card the folder has no `.crosspoint-plugin` suffix):
- **Over Wi-Fi:** File Transfer must be open on the reader. Use `POST /mkdir` and `POST /upload?path=...&overwrite=1`.
- **By hand:** copy the files to the SD card.

No restart is needed; reload the reader's Plugins web page.

## Architecture

CrossPoint plugins cannot run code on the reader.
- **Why not `device.json`:** it can browse and download but never delete, so this plugin has none.
- **What runs instead:** all logic is in `plugin.js`, which runs in the browser page the reader serves: the Plugins
  page, or `/plugins-run` for the job queue.
- **How it reaches Grimmory:** it calls Grimmory through the reader's `/api/relay` and `/api/fetch`, so the browser
  never talks to Grimmory directly.

`plugin.js` is one IIFE with four layers, built by dependency injection so tests can swap the I/O:

- **`makeGrimmory(relay, server, auth, onTokens, now)`:** the Grimmory client.
  - **Auth:** JWT login and refresh. `auth` holds both tokens and `onTokens(refresh, access)` persists every change. A
    401 triggers one refresh and one retry.
  - **Refresh only when needed:** Grimmory's refresh tokens rotate on every refresh and are refused for their first 2
    minutes (`nbf`, `RefreshTokenService.DEFAULT_NOT_BEFORE_MS`). So the 2-hour access token is persisted and reused,
    and refreshing happens only when it has under a minute left. Refreshing at the start of every sync made a second
    sync within 2 minutes fail, and the plugin then erased the token (a bug reported by the user).
  - **Reading the token:** `jwtClaims` decodes `nbf`/`exp` to plan the refresh. Before `nbf`, or on a refusal within
    5 minutes after it (clock skew), the plugin keeps the token and says when to retry. It erases the tokens only on a
    real refusal, with a different message for an expired token and a revoked one.
- **`makeSd(api, fetchFn)`:** the reader's endpoints.
  - **Listing and deleting:** `/api/files` listings are cached per folder, with names lowercased because FAT ignores
    case. The reader lists a missing folder as `[]`; any other failure throws, because an empty listing would make
    tracked books look deleted. `/delete` removes a file.
  - **Downloading:** `download()` posts to `/api/fetch` itself in `SEGMENT_BYTES` steps rather than calling
    `api.fetchToSd`.
- **`syncShelf(opts)`:** the algorithm. It reads the whole shelf, then removes, then plans, then downloads. It emits
  `progress` events for the current book and the overall total. `opts.cancelled()` is checked after reading the shelf,
  before each deletion, before each book and after each segment; a cancel throws `err.cancelled` (never counted as a
  failed book). A cancel deletes the current book's `.part` (the reader keeps it between segments; a new download
  restarts it at 0 anyway).
  The first `sd write failed` (a full card) stops all downloads: the rest count as failed, with one "card is full" line.
- **`runSync`, `renderCard` and `render`:** the plugin glue.
  - **Config and state:** `config.json` (server, user, shelf, dest_dir, refresh_token, access_token, last_sync, sync_started) and `state.json`
    (`books: {id: {path, title}}`) live in the plugin folder. They are written with `api.writeFile` and read back
    through `api.pluginFile()`, the `/plugin?name=&file=` route.
  - **One sync at a time:** `running` blocks a second sync in the same page. `config.sync_started` blocks one from
    another page (the Plugins page and `/plugins-run`), since both would rotate the same refresh token. `runSync`
    clears it in a `finally`; a page closed mid-sync leaves it, so `syncBusy` ignores it after 15 minutes. During a
    sync, `runSync` writes `config.json` only through `patch`, which re-reads the file and changes just its own fields,
    so a sign-out or Save settings from another page survives the sync.
  - **Sign-in:** the tokens are saved right after the login, before the permission and shelf checks.
  - **Loading:** `render` must call `CrossPoint.registerPlugin` synchronously while the script runs.
  - **Job queue:** `render` registers the job-queue action `sync` only on `/plugins-run`. Registering any action makes
    plugin-host poll `/api/plugin-jobs/claim` every 2.5 s, which spammed the Plugins page.
  - **Tests:** the tail of the file exports internals through `module.exports`.

### Invariants (the tests enforce them; keep them)

- **Deletion safety:**
  - **Only tracked files:** only paths recorded in `state.json` are ever deleted.
  - **Nothing deleted on error:** a failure while reading Grimmory (permission, shelf, ids, a missed book) throws before
    step 2 deletes anything.
  - **Adopting a file:** an untracked file with the name a book would get (ignoring case) is adopted, not downloaded
    again or overwritten.
  - **A failed listing is not an empty folder:** otherwise step 2 forgets books without deleting them.
- **The source of truth is `/api/v1/app/books/ids`, not the paged listing.**
  - **Why:** paging sorts on fields with ties and has no tiebreaker, so a book could be skipped and then deleted.
  - **What pages are for:** they only supply titles, authors and `fileSizeKb`. A book the pages miss is read through
    `/api/v1/app/books/{id}`.
- **Downloads go through `/api/v1/books/{id}/content?bookType=EPUB`.**
  - **Why not `/download`:** `/download` streams without `Range`, so every segment would restart from byte 0.
  - **Permission:** `/content` does not check Grimmory's download permission, so `syncShelf` checks
    `/api/v1/app/users/me` (`canDownload`, or admin) first.
- **Segments exist only for progress.**
  - **Why:** the reader's web server (Arduino `WebServer`) answers one request at a time, so the page can't ask how far
    a download has got. Parallel downloads give no speed-up for the same reason.
  - **Segment size:** `SEGMENT_BYTES` is 256 KB. The user asked for 32 KB, then reverted it, because each segment is a
    new upstream request (and a TLS handshake over https).
  - **Size in the result:** `/api/fetch` returns `total` as the whole file's size (taken from `Content-Range`).
  - **Size before download:** `fileSizeKb` is the primary file's size, which is only an estimate when the primary file
    isn't the EPUB.
- **Relay cap:** `/api/relay` answers are capped at 64 KB, which is why `PAGE_SIZE` is 20 (Grimmory's maximum is 50).
- **Lombok booleans:** Grimmory DTOs may serialize `isX` fields as `x`, so read both forms (`admin`/`isAdmin`).
- **File names:** they are FAT-safe, have no leading dot (the Library hides dotfiles) and are at most 90 characters.
  Collisions get a ` [id]` suffix.

### Version and naming

- **Version:** it lives in three places that must match: `VERSION` in `plugin.js`, `version` in `manifest.json`, and
  `package.json`. Bump it on every payload change so the card footer shows what is installed.
- **Plugin ID:**
  - **Where it appears:** the plugin ID `grimmory-shelf-sync` is the `manifest.json` `name`, the folder name on the SD
    card, and the `plugin` field in job-queue requests.
  - **Length:** keep it at 23 bytes or less, because the firmware only sends events to folders with names that short.
- **`manifest.json` `files`:** it must list exactly the payload files.
- **Payload `README.md`:** the reader shows it as plain paged text, up to 16 KB, so keep it short and free of Markdown
  syntax.
- **READMEs:** both carry a "vibe coded, tested only on the BOOX Picco" warning, which the user asked for. Keep it.
  `DETAILS.md` (rich Markdown, turned into Plugin Hub's details page) carries it too.

### Publishing (Plugin Hub)

Plugin Hub discovers the public repo by its `crosspoint-plugin` topic and installs the payload files from the tagged
commit of a stable GitHub Release. The contract is `PLUGIN_HUB_CONTRACT.md` in
`crosspoint-reader/crosspoint-plugin-hub`.
- **Releasing:** pushing a tag `<version>` (for example `1.0.0`, no leading `v`) runs `.github/workflows/release.yml`. It runs `npm test` with `RELEASE_TAG`
  set (so `tests/package.test.js` rejects a tag that doesn't match the manifest), builds
  `grimmory-shelf-sync-<version>.zip` (one `grimmory-shelf-sync/` folder) and creates the release.
- **Tags are immutable:** never move or reuse one; every change for users gets a new version.
- **Ask first:** commit, push, tag or release only when the user explicitly says so.
- **Author:** `0xNoNames`, in `manifest.json` and `LICENSE` (MIT).

## Tests

`tests/package.test.js` checks the Plugin Hub layout and manifest rules. `tests/sync.test.js` runs the real client and SD
layer against two fakes:
- **`mockGrimmory`:** a fake Grimmory behind a fake `relay`. It models token rotation, an `accessTtl` access-token
  expiry, `pageSkips` (books the paged listing misses), `me` (account permissions) and `serve()` for the file route.
- **`fakeCard`:** a fake reader. It models `/api/files`, `/delete` and a segmented `/api/fetch` that checks offset
  continuity and drops the `.part` on errors, like the firmware. `card.onFetch` can force a failed segment result, and `card.failListings` fails that many `/api/files` requests.

`pageSync` runs `runSync` as the page does: `config.json` and `state.json` in memory, with `fetch` and `window`
stubbed. The web-card UI (`renderCard`) has no automated test. It was smoke-tested with a hand-rolled fake DOM.

## Upstream sources of truth

Read the source rather than guessing. Clone the repos into the scratchpad.

**CrossPoint** (`crosspoint-reader/crosspoint-reader`, tag `2.1.0`):
- `docs/sd-plugins.md` and `docs/webserver-endpoints.md`
- `src/network/html/js/plugin-host.js`, the `api` object
- `src/network/CrossPointWebServer.cpp`, where `handleFetch` is
- `freeink-sdk` (a submodule, `Free-Ink/freeink-sdk`): `libs/network/SecureNet/include/ResumableFetch.h`

**Grimmory** (`grimmory-tools/grimmory`), under `backend/src/main/java/org/booklore/`:
- `app/controller/` and `app/service/AppBookService.java`: the app API and `BookListRequest` filters
- `controller/BookController.java`: the `/content` and `/download` routes
- `config/security/`: the JWT filters and token lifetimes (access token 2 h, refresh token 30 days)

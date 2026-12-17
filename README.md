# Grimmory Shelf Sync

> [!WARNING]
> **This plugin is vibe coded.** It was written with an AI assistant and has
> **only been tested on the BOOX Picco** (CrossPoint 2.1.0). Other CrossPoint
> readers (Xteink X3, X4, …) may work but are untested. It **deletes files** from
> your reader. Use it with care: back up your SD card before the first sync,
> start with a small test shelf, and check the result before you rely on it.

A CrossPoint SD-card plugin for CrossPoint 2.1.0 (plugin API 1). It keeps a folder on the
reader identical to one Grimmory shelf, `crosspoint` by default:

- every book on the shelf that has an EPUB is downloaded;
- every book the plugin downloaded earlier that is no longer on the shelf is deleted.

Files the plugin did not download are never deleted. If Grimmory can't be read
completely (server down, shelf not found, an error mid-listing), the sync stops
before deleting anything.

## Install

First, on the reader turn on **Settings → Connectivity → Plugins**. Then either:

- **Plugin Hub:** on the reader, open **Home → Plugins → Plugin Hub**, find
  **Grimmory Shelf Sync** in the Community list and install it.
- **By hand:** copy the files of `grimmory-shelf-sync.crosspoint-plugin/` into
  `/plugins/grimmory-shelf-sync/` on the SD card. The folder on the card must be
  named `grimmory-shelf-sync`, without `.crosspoint-plugin`.

## Use

CrossPoint plugins can't run code on the reader itself. The sync runs in the
web page the reader serves:

1. On the reader, open **File Transfer** and join Wi-Fi.
2. In a browser, open the reader's address and go to **Plugins → Grimmory Shelf Sync**.
3. Enter the Grimmory server (for example `http://192.168.1.10:6060`), username
   and password, then **Sign in**. The account needs Grimmory's download permission.
4. Press **Sync now** and keep the page open until it says *Done*.

The password is not stored. The plugin keeps Grimmory's two sign-in tokens in
`config.json` in its folder on the SD card (`/plugins/grimmory-shelf-sync/` for a
manual install). Anyone who can read the card, or reach the reader while File
Transfer is on, can read them.

- **Access token:** lasts 2 hours. Syncs reuse it, so syncs in a row don't contact
  Grimmory's sign-in at all.
- **Refresh token:** lasts 30 days and renews the access token. Each renewal
  replaces it, so you only sign in again after a month without syncing.
  Grimmory refuses a new refresh token for its first 2 minutes. If a renewal
  falls in that window, the sync says how long to wait, and you stay signed in.
Which books it downloaded is recorded in `state.json` in the same folder. Updates
keep both files.

### Automation

While `http://<reader>/plugins-run` is open, a sync can be
started remotely:

```sh
curl -X POST http://<reader>/api/plugin-jobs -d '{"plugin":"grimmory-shelf-sync","action":"sync"}'
curl "http://<reader>/api/plugin-jobs/status?id=<id>"   # result: {added, kept, removed, failed, noEpub}
```

## Grimmory API used

| Call | Purpose |
|---|---|
| `POST /api/v1/auth/login`, `POST /api/v1/auth/refresh` | JWT sign-in and renewal |
| `GET /api/v1/app/users/me` | check the account's download permission |
| `GET /api/v1/app/shelves` | find the shelf by name (case-insensitive) |
| `GET /api/v1/app/books/ids?shelfId=&fileType=EPUB` | the complete list of books to keep |
| `GET /api/v1/app/books?shelfId=&fileType=EPUB&page=&size=20` | titles, authors and sizes |
| `GET /api/v1/app/books/{id}` | a book the paged listing missed |
| `GET /api/v1/books/{id}/content?bookType=EPUB` | the EPUB itself |

### Download progress

The card shows one progress bar for the whole sync. Its label also names the book
being downloaded, its own percentage and its size. The reader's web server answers one request at a time,
so the page can't ask how far a long download has got. Instead each book is
fetched in 256 KB steps through the reader's `/api/fetch`, each step resuming
with an HTTP `Range` request, and each step updates the bar. Each step is a
separate request to Grimmory, so a 3 MB book takes 12 of them. Over
`https` every step also redoes the TLS handshake, which is slow on the reader.
If syncs feel slow, raise `SEGMENT_BYTES` at the top of `plugin.js`.

Books download one at a time. The reader's web server handles a single request
at a time and pauses its other transfer services while a download runs, so
downloading several books at once would not be faster.

Grimmory's `/download` routes ignore `Range`, so the plugin uses the
`/content` route, which supports it. That route doesn't check Grimmory's
download permission, so the plugin checks it itself (`canDownload`) and refuses
to sync without it. The total uses the sizes Grimmory lists. When a book's primary file
isn't its EPUB, that size is corrected once the download reports the real one.

## Tests

```sh
bun test          # or: npm test (Node 22)
```

`tests/sync.test.js` covers the sync. `tests/package.test.js` checks the Plugin
Hub publishing rules: folder name, manifest fields, one version everywhere, and
exact `files`.

## Publishing

The plugin is listed in Plugin Hub's Community catalog through automatic
discovery. The repository must be public and carry the GitHub topic
`crosspoint-plugin`. To release:

1. Bump the version in `manifest.json`, `plugin.js` (`VERSION`) and `package.json`.
2. Commit, then push a tag named exactly the version, without a leading `v`, for example `git tag 1.0.0 && git push origin 1.0.0`.
3. `.github/workflows/release.yml` runs the tests, checks the tag against the
   manifest, and publishes a stable GitHub Release with a manual-install zip.
4. Plugin Hub picks the release up within three hours.

Never move or reuse a tag. Every change for users needs a new version.

## License

MIT, see [LICENSE](LICENSE).

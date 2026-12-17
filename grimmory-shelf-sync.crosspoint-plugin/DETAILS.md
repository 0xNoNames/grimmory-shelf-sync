# Grimmory Shelf Sync

Keeps a folder on your reader identical to one shelf of your
[Grimmory](https://github.com/grimmory-tools/grimmory) library.

> **Vibe coded, use with care.** This plugin was written with an AI assistant
> and has only been tested on the BOOX Picco (CrossPoint 2.1.0). It **deletes
> files**. Back up your SD card before the first sync.

## What it does

- Downloads every book on the shelf (default: `crosspoint`) that has an EPUB.
- Deletes from the reader the books it downloaded earlier that are no longer on the shelf.
- Never deletes files it did not download itself.
- Stops before deleting anything if Grimmory can't be read completely.
- Shows one progress bar for the whole sync, with the current book, its percentage and its size.

## How to use it

The sync runs from the reader's web page, not on the reader's screen:

1. On the reader, open **File Transfer** and join Wi-Fi.
2. In a browser, open the address the reader shows, then **Plugins**.
3. In the **Grimmory Shelf Sync** card, enter your Grimmory server, username and
   password, then **Sign in**.
4. Press **Sync now** and keep the page open until it says *Done*.

Books go to `/books/grimmory` unless you choose another folder.

## Requirements

- A Grimmory account with the download permission (or an admin account).
  Accounts that sign in only through single sign-on can't use it.
- The Grimmory server must be reachable from the reader itself.

## Privacy

Your password is not stored. The plugin keeps Grimmory sign-in tokens in
`config.json` in its folder on the SD card. You stay signed in as long as you
sync at least once every 30 days. Anyone who can read the card can read the tokens.

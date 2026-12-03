# Cake Media Organizer: Network Streaming extension

Watch your library from a browser on any device on the same network.

## Install

In Cake Media Organizer, click **Extensions** (above Settings), then **Install**.
Press **Start streaming**, open one of the shown addresses on another device and
enter the access code.

## What it shows

Folders, nested tags, saved searches, playlists, search, markers, notes, play all
and shuffle. Files the browser cannot decode are converted on the fly with ffmpeg.

## Safety

- Off until you press Start. It then starts with the app until you press Stop.
- Needs the 8-digit access code; 8 wrong tries lock that device out for 5 minutes.
- Read-only. Videos are addressed by id; disk paths are not sent to browsers.
- Plain HTTP: use it on a network you trust. Do not forward the port to the internet.

## Files

| File | Purpose |
|---|---|
| `extension.json` | id, version, entry point |
| `index.js` | start, stop, access code |
| `server.js` | HTTP server, sign-in, streaming, conversion |
| `web/` | browser interface |

Web assets shared with the app (icons, font, search logic) are served from the
installed app, so this extension only runs inside it.

## Publishing

The app installs the newest release's `.zip` asset if there is one, otherwise the
default branch. Keep `extension.json` at the top level.

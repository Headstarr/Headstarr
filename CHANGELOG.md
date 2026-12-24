# Changelog

## Unreleased

- Jellyfin: pressing play within about a minute of a title appearing no longer loses your watch
  position. Jellyfin kept showing the position from before it refreshed the new title; Headstarr now
  reads the current one when the finished file takes over, and puts it back on the early entry.

## 0.4.0

- Experimental support for **Emby** instead of Jellyfin: use an `emby` block in the config. It has only
  been tested against a simulated server; reports from real ones are welcome.
- Experimental support for **Plex** instead of Jellyfin: use a `plex` block in the config, and rclone to
  mount the drive Headstarr offers. Skipping ahead past the downloaded part does not work; see the README. It
  has been run on one real Plex server (Windows, web player).
- Nothing changes for existing Jellyfin installs.

## 0.3.0

- Renamed from Headstart to **Headstarr**, to match the *arr apps it works with. Existing installs
  keep working without changes: `headstart.config.json`, `headstart-state.json` and the
  `HEADSTART_CONFIG` variable are still found when no file or variable with the new name exists,
  so playback links stay valid, and the `headstart.txt` note in the placeholder folder is renamed.

## 0.2.1

- Season packs: early import works with Sonarr 4 (it rejected the download id of an unfinished download with HTTP 500).
- When a pack finishes and Sonarr only reports "already imported", Headstart takes it off Sonarr's queue (it keeps seeding) instead of leaving a permanent warning.
- Status page redesigned (dark theme, live refresh) with an icon.

## 0.2.0

- Path mappings for Docker and multi-machine setups (`downloadClient`, `jellyfin` and per-arr
  `pathMappings`), plus a Dockerfile and a docker-compose example.
- Playback links are keyed with a per-install secret, so they cannot be derived from a torrent's
  info-hash. Links created by 0.1.0 keep working until their download finishes.
- Status page can be limited to this machine, turned off, or password protected; it no longer
  sends cross-origin headers.
- A cancelled request (movie/episode deleted from Radarr/Sonarr) removes its early entry at once.
- Fixed a request that could hang (and leave a file open) when a player disconnected at the
  wrong moment.
- Detects when Jellyfin keeps showing an old library name and says so; `showCountInName` option.
- Library folder matching no longer confuses folders that start with the same letters.
- `stateFile` is relative to the config file's folder.

## 0.1.0

- First version: early playback for Radarr/Sonarr + qBittorrent + Jellyfin, single "Downloading"
  library with item count, season-pack early import, resume position carried over.

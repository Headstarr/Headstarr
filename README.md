<img src="assets/icon.svg" width="64" alt="">

# Headstarr

**Start watching while the download is still running.** For Jellyfin, with experimental support for
[Plex](#plex-experimental) and [Emby](#emby-experimental).

*Formerly Headstart (until 0.3.0). Existing installs keep working as they are; see the
[changelog](CHANGELOG.md).*

![Headstarr demo: a film becomes playable in Jellyfin's Downloading library at 26%, plays while downloading, then moves to Movies with the watch position kept](docs/demo.gif)

Headstarr sits next to Radarr, Sonarr, qBittorrent and Jellyfin (or Plex or Emby). When a requested movie or episode
has downloaded far enough that the rest will arrive before you get there, it appears in a
*Downloading* library in Jellyfin and every Jellyfin app (web, desktop, Android TV, Streamyfin...);
its name shows how many items it holds, e.g. *Downloading (2)*. Press play.
When the download finishes and Radarr/Sonarr import it, the early entry is swapped for the real
one and your watch position carries over.

For season packs, each finished episode is imported into your library right away instead of
waiting for the whole season. When the pack finishes, Headstarr takes it off Sonarr's queue (Sonarr
cannot link the early imports to the download and would otherwise show a permanent warning); the
torrent keeps seeding, so use your download client's seeding limits to remove it afterwards.

No media server plugin, no changes to your existing libraries, zero third-party npm packages.

## How it works

1. Radarr/Sonarr hand a release to qBittorrent. Headstarr switches on *sequential download* and
   *download first and last pieces first* for that torrent (see Requirements).
2. Every few seconds Headstarr reads each download's piece map and speed. For each video file it
   checks: the beginning and the end (index) of the file are present, at least `minBufferMB` is
   downloaded, and `remaining bytes / average speed <= runtime x safetyFactor`, i.e. the download
   will stay ahead of someone watching from the start.
3. When that holds, it writes a small `.strm` file into a placeholder folder (named with the
   TMDb/TVDb id so Jellyfin matches it instantly) pointing at Headstarr's relay.
4. The relay serves the file over HTTP **only from pieces that are really downloaded**. Torrent
   clients pre-allocate files, so the not-yet-downloaded parts are zeros on disk; reading the file
   directly would feed garbage to the player. If playback catches up with the download, the relay
   just waits, and the player buffers instead of failing.
5. When the arr reports the file as imported, Headstarr copies each user's resume position from
   the early entry to the real library item and removes the placeholder. If the request is
   cancelled (the movie/episode is deleted from Radarr/Sonarr), the early entry is removed; the
   download itself is left alone.

Limits (by design): seeking forward past the downloaded part waits for the download; if the
speed drops below the video bitrate, playback pauses to buffer. Usenet downloads cannot be
played early (files only exist after unpacking). Playback links only work where the relay is
reachable, normally your home network.

## Requirements

- Node.js 20+ (or Docker)
- qBittorrent (WebUI enabled). Other clients: the adapter interface is small; Transmission is the
  likely next one.
  - No download-order setup needed: early playback depends on *sequential download* and *download
    first and last pieces first*, and Headstarr turns both on by itself for every unfinished
    torrent in the categories of your Radarr/Sonarr instances (it logs when it does). Other
    torrents are not touched. To have them on from the very first second, you can also tick
    *Sequential Order* and *First and Last First* in the qBittorrent download client settings of
    Radarr/Sonarr.
  - Sequential downloading can be a little slower on torrents with few peers, because it asks for
    pieces in order instead of the rarest first.
- Radarr and/or Sonarr (v3 API). Tested with Radarr 7 and Sonarr 4.
- Jellyfin. Tested with 12.4; older versions that have the same API (10.9+) should work but are untested.
  Emby or Plex can be used instead, as an experiment; see **Emby** and **Plex** below.

## Setup

1. Copy `headstarr.config.example.json` to `headstarr.config.json` and fill it in:
   - `downloadClient`: qBittorrent URL, username, password.
   - `arrs`: one entry per Radarr/Sonarr instance with its API key and the qBittorrent
     **category** it uses.
   - `jellyfin.apiKey`: create one in Jellyfin > Dashboard > API Keys. (For [Plex](#plex-experimental)
     or [Emby](#emby-experimental), follow their own section for this part.)
   - `placeholders.dir`: an empty folder Headstarr can write and Jellyfin can read. Headstarr creates
     the Jellyfin library for it (*Downloading*, set by `jellyfin.libraryName`) and keeps a small
     `headstarr.txt` in it (Jellyfin ignores library folders that are empty when it scans).
     Movies and episodes share it; episodes are described by an .nfo and the series poster.
     (Alternatively `moviesDir` + `tvDir` for two libraries you create yourself.)
   - `server.publicBaseUrl`: the LAN address of this machine, e.g. `http://192.168.1.10:8097`.
     Jellyfin apps may play the link directly, so it must be reachable from your devices.
   - If any of these programs run in Docker or on another machine, see **Paths in Docker** below.
2. Start it (see **Running** below).
3. Allow the relay port (default 8097) from your home network only. Do not expose it to the internet.

Status page: `http://<host>:8097/` shows each download and when it becomes playable.

## Running

**Docker** (most media stacks): see `docker-compose.example.yml`. Put `headstarr.config.json` in
the mounted `/config` folder; the state file is kept next to it.

```sh
docker compose up -d --build
```

**Linux (systemd)**: `/etc/systemd/system/headstarr.service`

```ini
[Unit]
Description=Headstarr
After=network-online.target

[Service]
User=media
WorkingDirectory=/opt/headstarr
ExecStart=/usr/bin/node src/index.js /etc/headstarr/headstarr.config.json
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

**Windows**: run `node src\index.js C:\path\headstarr.config.json`, or install it as a service with
a service wrapper such as NSSM (application `node.exe`, arguments `src\index.js <config path>`,
start directory = the Headstarr folder).

## Paths in Docker

Headstarr opens the downloading files itself and tells Jellyfin and Sonarr about files and folders.
When the programs see the same folder under different paths, add path mappings (the same idea as
Radarr/Sonarr *Remote Path Mappings*). Each mapping is `{ "from": ..., "to": ... }`; the longest
matching `from` wins.

| setting | from | to |
|---|---|---|
| `downloadClient.pathMappings` | path as **qBittorrent** reports it | same folder as **Headstarr** sees it |
| `jellyfin.pathMappings` | path as **Headstarr** sees it | same folder as **Jellyfin** sees it |
| `arrs[].pathMappings` | path as **Headstarr** sees it | same folder as **that Radarr/Sonarr** sees it |

Example: qBittorrent saves to `/downloads`, Headstarr mounts that as `/data/downloads`, and Jellyfin
mounts Headstarr's placeholder folder `/data/headstarr` as `/media/headstarr`:

```json
"downloadClient": { "pathMappings": [{ "from": "/downloads", "to": "/data/downloads" }] },
"jellyfin":       { "pathMappings": [{ "from": "/data/headstarr", "to": "/media/headstarr" }] }
```

If every container uses the same paths for the same folders (the common "/data" layout), no
mappings are needed. Headstarr logs a hint when qBittorrent's save folder does not exist from its
point of view.

## Emby (experimental)

Emby support is written from Emby's published API description and tested against a simulated
server only. **Nobody has run it on a real Emby server yet.** If you try it, please
[open an issue](https://github.com/Headstarr/Headstarr/issues) and say how it went, also when it
simply works.

In the config, replace the `jellyfin` block with an `emby` one (use one or the other):

```json
"emby": {
  "url": "http://127.0.0.1:8096",
  "apiKey": "CHANGE-ME",
  "libraryName": "Downloading"
}
```

Create the key in Emby's server dashboard, under Advanced > Security. `notifyScan` and
`pathMappings` work as they do for Jellyfin, and everything else in this README applies too, with
these differences:

- The library name does not show the number of items.
- For an Emby library you made yourself, turn off chapter images and intro detection, so Emby does
  not read files that are still downloading. Headstarr turns them off in the library it creates.

Worth checking when you try it: the *Downloading* library appears, a film plays and buffers when it
catches up with the download, and your place is kept after the import.

## Plex (experimental)

Plex does not play `.strm` files, so for Plex Headstarr offers the early entries as normal files on a
read-only virtual drive, mounted with [rclone](https://rclone.org). More setup, and rougher than
Jellyfin:

- **Press play and watch works. Do not skip ahead past the downloaded part.** Plex then shows an
  error or a dead player, and *Resume* fails because Plex saved the spot you skipped to: close the
  player and choose *Start from the beginning*. Skipping close to the end can mark the title as
  watched. Skips of a few seconds past the download just wait.
- If the download stalls for minutes, or Headstarr is restarted, playback can freeze; close the player
  and press Resume.

It has been run on one real Plex server: 1.43 on Windows, in the web player, with test clips. TV and
phone apps, Linux, macOS and shared users are untried. If you try it, please [open an issue](https://github.com/Headstarr/Headstarr/issues)
and say how it went, also when it simply works.

1. Install [rclone](https://rclone.org/downloads/), and on Windows also [WinFsp](https://winfsp.dev).
2. In the config, replace the `jellyfin` and `placeholders` blocks with a `plex` one:

   ```json
   "plex": {
     "url": "http://127.0.0.1:32400",
     "token": "CHANGE-ME",
     "drive": "H:\\",
     "libraryName": "Downloading"
   }
   ```

   `drive` is where you will mount the drive, as Plex sees it (`"/mnt/headstarr"` on Linux). `token` is
   the server owner's [Plex token](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/).
   Keep it as private as a password. A token copied from the web app can stop working later.
   (The way described there needs at least one item in a Plex library.)
3. Start Headstarr. It logs an *address for rclone*. Mount it with exactly these options, under the
   same account that runs Plex:

   ```sh
   rclone mount :http: H: --http-url http://192.168.1.10:8097/drive/SECRET/ --read-only --vfs-cache-mode off --dir-cache-time 5s --timeout 1h --buffer-size 0 --low-level-retries 1
   ```

   On Linux, mount to an empty folder instead of `H:`, and add `--allow-other` if Plex runs as another
   user. Keep rclone running: early entries only exist while it does.
4. Headstarr creates the libraries *Downloading Movies* and *Downloading TV* by itself (if that fails,
   it tries again every 5 minutes). It turns off what makes Plex read
   whole files in them. If you make them yourself, use the folders `Movies` and `TV` on the drive, in
   libraries of their own, and turn off preview thumbnails and intro, credits and ad detection. In
   Plex's server settings, set chapter thumbnails and loudness analysis to *never*, and leave *Empty
   trash automatically after every scan* on.

rclone logs an error (503) for every read Headstarr refuses; that is normal. Its log can also contain the
secret drive address, so look before you share it.

When a download has been imported, its early entry stays until nobody is watching it any more. If your
download client deletes finished files at once, that can cut off someone still watching. Your
watch position carries over; for titles Plex does not recognise, only the server owner's does.

## Security

- Run it on your home network only. Playback links contain a token derived from a secret created
  on first start (kept in the state file), so links cannot be worked out from a torrent's public
  info-hash. Anyone who has a link can play that file while it is downloading.
- The status page lists what is downloading. `server.statusPage` can be `"on"` (default),
  `"localhost"` (this machine only; inside Docker that means only from within the container) or
  `"off"`; `server.statusPassword` adds a password prompt (any user name). Playback links never
  need the password, because players cannot type one.
- The drive address for Plex contains a secret from the same file and is written to the logs of
  Headstarr and rclone. Anyone who has it can list and play what is downloading.
- The config file holds your qBittorrent password and API keys: keep it readable only by the user
  Headstarr runs as.
- Report security problems privately (see `SECURITY.md`).

## Configuration reference

| key | default | meaning |
|---|---|---|
| `policy.safetyFactor` | 0.75 | Start when the rest arrives within this fraction of the runtime. Lower = safer, later. |
| `policy.minBufferMB` | 64 | Minimum contiguous data before starting. |
| `policy.speedWindowSeconds` | 120 | Speed averaging window. |
| `policy.earlyImportPacks` | true | Import finished episodes from season packs immediately (Sonarr). |
| `pollSeconds` | 10 | How often downloads are checked. |
| `stateFile` | `./headstarr-state.json` | Relative to the config file's folder. |
| `server.statusPage` | `on` | `on`, `localhost` or `off`. |
| `server.statusPassword` | (none) | Password for the status page. |
| `jellyfin.showCountInName` | true | Show the number of items in the library name, e.g. *Downloading (2)*. |
| `*.pathMappings` | `[]` | See **Paths in Docker**. |

## Troubleshooting

- **Nothing appears in Jellyfin**: check the status page. "too slow" means the download would not
  stay ahead of playback yet. "no Jellyfin library contains..." means the placeholder folder is not
  a library (single-library mode creates it; with `moviesDir`/`tvDir` you create them).
- **It appears but will not play**: the device cannot reach `server.publicBaseUrl` (firewall,
  wrong address, or you are away from home).
- **The library name shows an old count**: Jellyfin occasionally keeps an old copy of the name on
  home screens; Headstarr notes it on the status page. Restarting Jellyfin fixes it, or set
  `jellyfin.showCountInName` to `false`.
- **"save folder does not exist"** in the log: add `downloadClient.pathMappings`.

## Tests

`npm test` covers the piece maths, the start decision, the relay (a simulated download that
fills in while being read; served bytes must equal the real data), path mappings, the status page
and the hand-over logic. `test/simulate.mjs` and `test/playback-check.mjs` are manual end-to-end
checks against a real Jellyfin.

## How it was made

Headstarr is written with Claude Code, Anthropic's AI coding tool, directed by its maintainer. It
runs on a real Sonarr, Radarr, qBittorrent and Jellyfin setup on Windows, and the tests run on
Windows and Linux for every change.

## Contributing

Bug reports and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). For anything bigger
than a small fix, please open an issue first.

## Legal

Headstarr contains no indexers, sources or content. It plays files your own download client is
already fetching. Use it only for content you have the right to download.

## License

MIT

The demo uses *Big Buck Bunny*, *Sintel*, *Tears of Steel*, *Elephants Dream* and *Cosmos Laundromat*,
open films © Blender Foundation (blender.org), licensed under Creative Commons Attribution. Posters
and descriptions in the demo come from TMDb through Jellyfin. The download in the demo is simulated
with `demo/fake-download.mjs`.

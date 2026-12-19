# Recording the demo

`docs/demo.gif` was made without a real download and without touching a real media server:

1. A throwaway Jellyfin (its own `--datadir`, port 8196, bound to 127.0.0.1) with a Movies library.
2. An open film from download.blender.org placed in a "downloads" folder.
3. `node demo/fake-download.mjs fake.json`, which answers as qBittorrent and Radarr on one port and
   reports the film's pieces arriving in order. Steer it while filming:
   `POST /demo/speed?mbps=N`, `/demo/jump?mb=N`, `/demo/pause`, `/demo/reset`.
   When the "download" completes it hardlinks the file into the Movies folder like Radarr and asks
   Jellyfin to rescan.
4. Headstarr itself, unchanged, with a config pointing `downloadClient` and `arrs[0]` at the fake
   (any username/password/API key), and `jellyfin` at the throwaway server.
5. Screenshots of the status page and Jellyfin web at each step, joined with ffmpeg
   (`palettegen` + `paletteuse`, 10 fps, 960 px wide).

Example `fake.json`:

```json
{
  "port": 18090,
  "file": "/demo/downloads/Big.Buck.Bunny.2008.1080p.mp4",
  "moviesDir": "/demo/movies",
  "mbps": 0,
  "movie": { "title": "Big Buck Bunny", "year": 2008, "tmdbId": 10378, "runtime": 10, "quality": "Bluray-1080p" },
  "jellyfin": { "url": "http://127.0.0.1:8196", "apiKey": "..." }
}
```

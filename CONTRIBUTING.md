# Contributing

Bug reports, ideas and pull requests are welcome. Headstarr is a small project run in spare time, so
answers may take a few days.

## Reporting a bug

Open an issue and include:

- the Headstarr version (`package.json`) and how you run it: Windows, Linux or Docker;
- the versions of qBittorrent, Radarr/Sonarr and Jellyfin, Plex or Emby;
- what the status page (`http://<host>:8097/`) shows for the download;
- the log around the problem, ideally with `"logLevel": "debug"` in your config.

Before you paste a log or config, remove your API keys, passwords, playback links and anything else
you would not post in public.

Security problems go to a private report, not an issue: see [SECURITY.md](SECURITY.md).

## Pull requests

- **Open an issue first for anything bigger than a small fix**, such as a new download client or a
  change to when items become playable, so we can agree on the approach before you spend time on it.
- **No npm dependencies.** Headstarr uses only Node.js built-ins (Node 20+, ES modules); please keep
  it that way.
- **`npm test` must pass**, and new behaviour should come with a test. CI runs the tests on Linux and
  Windows with Node 20 and 22 and builds the Docker image.
- **Paths must work on every platform**: build them with `node:path`, never with hard-coded `\` or
  `/`. If a path crosses to another program, it goes through the path mappings (see **Paths in
  Docker** in the README).
- Keep the README and `CHANGELOG.md` up to date when you change behaviour or configuration.
- One topic per pull request.

## Trying changes without a real download

`demo/fake-download.mjs` pretends to be qBittorrent and Radarr and reports a file arriving in order,
so you can run Headstarr against a throwaway Jellyfin. [demo/README.md](demo/README.md) explains the
setup. `test/simulate.mjs` and `test/playback-check.mjs` are manual end-to-end checks against a real
Jellyfin.

## License

By contributing, you agree that your contribution is licensed under the project's
[MIT License](LICENSE).

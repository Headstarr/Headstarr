// Manual check: ask Jellyfin to transcode an item to HLS and time the first N segments,
// the way a phone or browser player would.
// usage: JELLYFIN_KEY=... node test/playback-check.mjs <jellyfinUrl> <itemId> <userId> [segments] [startMinutes]
const [base, itemId, userId, nSegs = '6', startMin = '0'] = process.argv.slice(2);
const key = process.env.JELLYFIN_KEY;
const H = { Authorization: `MediaBrowser Token="${key}"` };

const pi = await (await fetch(`${base}/Items/${itemId}/PlaybackInfo?userId=${userId}`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: '{}' })).json();
const ms = pi.MediaSources[0];
console.log(`source: ${ms.Protocol} ${ms.Path} directPlay=${ms.SupportsDirectPlay}`);
const startTicks = Math.round(Number(startMin) * 60 * 1e7);
const q = new URLSearchParams({
  MediaSourceId: ms.Id, PlaySessionId: pi.PlaySessionId, DeviceId: 'headstarr-check', VideoCodec: 'h264', AudioCodec: 'aac',
  AudioStreamIndex: '1', VideoBitrate: '8000000', AudioBitrate: '192000', MaxHeight: '1080', SegmentContainer: 'ts',
  TranscodingMaxAudioChannels: '2', StartTimeTicks: String(startTicks),
});
const t0 = Date.now();
const master = await (await fetch(`${base}/Videos/${itemId}/master.m3u8?${q}`, { headers: H })).text();
const variant = master.split(/\r?\n/).find((l) => l && !l.startsWith('#'));
const playlist = await (await fetch(`${base}/Videos/${itemId}/${variant}`, { headers: H })).text();
const segs = playlist.split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
const segLen = Number((playlist.match(/#EXT-X-TARGETDURATION:(\d+)/) ?? [])[1] ?? 0);
console.log(`playlist: ${segs.length} segments of ~${segLen}s`);
const first = Math.floor(Number(startMin) * 60 / (segLen || 1));
let ok = 0;
for (let i = first; i < first + Number(nSegs) && i < segs.length; i++) {
  const t = Date.now();
  const r = await fetch(`${base}/Videos/${itemId}/${segs[i]}`, { headers: H });
  const b = await r.arrayBuffer();
  console.log(`seg ${i}: HTTP ${r.status} ${Math.round(b.byteLength / 1024)} KB in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  if (r.ok && b.byteLength > 10000) ok++;
}
console.log(`ok ${ok}/${nSegs}, total ${((Date.now() - t0) / 1000).toFixed(1)}s`);
await fetch(`${base}/Videos/ActiveEncodings?DeviceId=headstarr-check&PlaySessionId=${pi.PlaySessionId}`, { method: 'DELETE', headers: H }).catch(() => {});

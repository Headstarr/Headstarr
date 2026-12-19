// Pure logic: piece maths, speed averaging and the "can playback start yet?" decision.
// Kept free of I/O so it can be unit-tested.

const HAVE = 2;

export function pieceSpan(file, pieceSize) {
  const first = Math.floor(file.offset / pieceSize);
  const last = Math.floor((file.offset + Math.max(file.size, 1) - 1) / pieceSize);
  return { first, last };
}

/** True when every piece overlapping [start, start+len) of the file is downloaded. */
export function hasRange(file, pieceSize, states, start, len) {
  if (len <= 0) return true;
  const a = Math.floor((file.offset + start) / pieceSize);
  const b = Math.floor((file.offset + Math.min(start + len, file.size) - 1) / pieceSize);
  for (let p = a; p <= b; p++) if (states[p] !== HAVE) return false;
  return true;
}

/** Bytes available from the start of the file without a gap. */
export function contiguousPrefix(file, pieceSize, states) {
  const { first, last } = pieceSpan(file, pieceSize);
  let p = first;
  while (p <= last && states[p] === HAVE) p++;
  if (p > last) return file.size;
  return Math.max(0, Math.min(file.size, p * pieceSize - file.offset));
}

export function tailReady(file, pieceSize, states) {
  return states[pieceSpan(file, pieceSize).last] === HAVE;
}

/** Average download speed over a sliding window, from cumulative downloaded bytes. */
export class SpeedTracker {
  constructor(windowSeconds = 120) {
    this.windowMs = windowSeconds * 1000;
    this.samples = new Map(); // hash -> [{t, done}]
  }

  add(hash, doneBytes, now = Date.now()) {
    const s = this.samples.get(hash) ?? [];
    s.push({ t: now, done: doneBytes });
    while (s.length > 2 && now - s[1].t >= this.windowMs) s.shift();
    this.samples.set(hash, s);
  }

  /** bytes/second, or null until there are enough samples. */
  speed(hash, minSamples = 3) {
    const s = this.samples.get(hash);
    if (!s || s.length < minSamples) return null;
    const a = s[0], b = s[s.length - 1];
    const dt = (b.t - a.t) / 1000;
    if (dt <= 0) return null;
    return Math.max(0, (b.done - a.done) / dt);
  }

  forget(hash) { this.samples.delete(hash); }
}

/**
 * Decide whether playback can start. Playing sequentially at a constant bitrate (size/runtime)
 * while downloading sequentially at `speed`, the download stays ahead as long as the remaining
 * bytes arrive before playback reaches the end: remaining / speed <= runtime.
 * `safetyFactor` (< 1) leaves headroom for speed dips.
 */
export function readiness({ fileSize, prefix, tailOk, speed, runtimeSec, complete, policy }) {
  const minBuffer = Math.min(fileSize, policy.minBufferMB * 1024 * 1024);
  if (complete) return { ready: true, reason: 'download complete' };
  if (!tailOk) return { ready: false, reason: 'waiting for the end of the file (index)' };
  if (prefix < minBuffer) return { ready: false, reason: `buffering (${mb(prefix)}/${mb(minBuffer)} MB)` };
  if (speed == null) return { ready: false, reason: 'measuring download speed' };
  if (speed <= 0) return { ready: false, reason: 'download stalled' };
  const remaining = fileSize - prefix;
  const budget = runtimeSec * policy.safetyFactor;
  const needed = remaining / speed;
  if (needed <= budget) return { ready: true, reason: `rest arrives in ~${min(needed)} min, runtime ${min(runtimeSec)} min` };
  const etaSec = (remaining - speed * budget) / speed;
  return { ready: false, reason: `too slow for now (needs ~${min(needed)} min for ${min(runtimeSec)} min of video)`, etaSec };
}

const mb = (b) => Math.round(b / 1048576);
const min = (s) => Math.round(s / 60);

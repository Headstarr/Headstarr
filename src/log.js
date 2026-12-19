// Minimal leveled logger. Never log secrets: callers pass redacted values only.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold = LEVELS.info;

export function setLevel(name) {
  threshold = LEVELS[name] ?? LEVELS.info;
}

function emit(level, msg, extra) {
  if (LEVELS[level] < threshold) return;
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${msg}` +
    (extra === undefined ? '' : ' ' + (extra instanceof Error ? extra.message : JSON.stringify(extra)));
  (level === 'error' || level === 'warn' ? console.error : console.log)(line);
}

export const log = {
  debug: (m, e) => emit('debug', m, e),
  info: (m, e) => emit('info', m, e),
  warn: (m, e) => emit('warn', m, e),
  error: (m, e) => emit('error', m, e),
};

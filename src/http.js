// Tiny fetch wrapper: timeouts, JSON, readable errors (no secrets in messages).
export async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 20000, raw = false } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const init = { method, headers: { ...headers }, signal: ctrl.signal };
    if (body !== undefined) {
      if (body instanceof URLSearchParams) {
        init.body = body;
        init.headers['Content-Type'] ??= 'application/x-www-form-urlencoded';
      } else if (typeof body === 'string') {
        init.body = body;
      } else {
        init.body = JSON.stringify(body);
        init.headers['Content-Type'] ??= 'application/json';
      }
    }
    const res = await fetch(url, init);
    if (raw) return res;
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`${method} ${redact(url)} -> HTTP ${res.status}${text ? ': ' + text.slice(0, 200) : ''}`);
      err.status = res.status;
      throw err;
    }
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`${method} ${redact(url)} timed out after ${timeoutMs} ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export function redact(url) {
  return String(url).replace(/([?&](api_?key|token|password)=)[^&]+/gi, '$1***');
}

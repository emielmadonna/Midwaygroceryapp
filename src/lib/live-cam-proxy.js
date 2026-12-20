// Serves the camera's latest still from our own domain. The camera (a Reolink
// at the store) uploads photos elsewhere; we fetch the newest one at most once
// a minute, keep the last good frame, and let the CDN cache it briefly. Only
// the URL the owner configured is ever fetched — this is not an open proxy.

export const LIVE_CAM_SNAPSHOT_PATH = '/api/public/live-cam.jpg';
const MAX_BYTES = 15 * 1024 * 1024;

export function createLiveCamProxy({ siteContent, fetchImpl = globalThis.fetch, now = Date.now, ttlMs = 60_000, timeoutMs = 8000 } = {}) {
  let cached = null; // { source, body, type, fetchedAt, lastModified }
  let inflight = null;

  async function sourceUrl() {
    const content = await siteContent.load();
    const cam = content?.liveCam;
    if (!cam?.enabled || cam.provider !== 'snapshot' || !/^https:\/\//i.test(cam.url || '')) return null;
    return cam.url;
  }

  async function fetchFrame(source) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(source, { redirect: 'follow', signal: controller.signal, headers: { Accept: 'image/*', 'User-Agent': 'MidwayPlain/1.0 (+https://www.midwayplain.com)' } });
      const type = String(response.headers.get('content-type') || '').split(';')[0].trim();
      if (!response.ok || !/^image\/(jpeg|png|webp)$/.test(type)) throw new Error(`Camera image unavailable (${response.status} ${type || 'no type'}).`);
      const body = Buffer.from(await response.arrayBuffer());
      if (!body.length || body.length > MAX_BYTES) throw new Error('Camera image was empty or too large.');
      return { source, body, type, fetchedAt: now(), lastModified: response.headers.get('last-modified') || new Date(now()).toUTCString() };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async latest() {
      const source = await sourceUrl();
      if (!source) return null;
      if (cached?.source === source && now() - cached.fetchedAt < ttlMs) return cached;
      if (!inflight) {
        inflight = fetchFrame(source)
          .then(frame => { cached = frame; return frame; })
          .catch(error => {
            if (cached?.source === source) return { ...cached, stale: true, error: error.message };
            throw error;
          })
          .finally(() => { inflight = null; });
      }
      return inflight;
    },
  };
}

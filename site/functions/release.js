import { latestRelease } from '../release.mjs';

export async function onRequestGet({ request, waitUntil }) {
  const cache = caches.default;
  const key = new Request(new URL('/release', request.url));
  const cached = await cache.match(key);
  if (cached) return cached;

  try {
    const response = Response.json(await latestRelease(), {
      headers: { 'Cache-Control': 'public, max-age=120' },
    });
    waitUntil(cache.put(key, response.clone()));
    return response;
  } catch {
    return Response.json({ error: 'Release information is temporarily unavailable' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
}

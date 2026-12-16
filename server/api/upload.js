// POST a marker 3MF -> stored in Vercel Blob for about a day -> {"url": "..."}.
// Bambu Studio downloads that URL when the page opens
// bambustudio://open?file=<url>. Only small marker 3MFs made by the
// generator are accepted, and only from the generator's own pages, up to
// DAILY_CAP uploads per UTC day (a per-IP rate limit is a Vercel Firewall rule).
import { put } from '@vercel/blob';
import { getCache } from '@vercel/functions';

const MAX_BYTES = 3 * 1024 * 1024;  // a marker 3MF is about 1 MB
const DAILY_CAP = 500;
const ORIGINS = [/^https:\/\/slmnn\.fi$/, /^https:\/\/www\.slmnn\.fi$/, /^https:\/\/artosalminen\.github\.io$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

function cors(origin) {
  const ok = origin && ORIGINS.some((r) => r.test(origin));
  return {
    ...(ok ? { 'Access-Control-Allow-Origin': origin } : {}),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-File-Name',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

const json = (status, body, headers) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

// A generator 3MF is a zip whose (uncompressed) file names include these entries.
function looksLikeMarker3mf(bytes) {
  if (bytes.length < 200 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return false;
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 4096)));
  return tail.includes('3D/3dmodel.model') && tail.includes('Metadata/model_settings.config');
}

export function OPTIONS(request) {
  return new Response(null, { status: 204, headers: cors(request.headers.get('origin')) });
}

export async function POST(request) {
  const origin = request.headers.get('origin');
  const headers = cors(origin);
  if (!origin || !ORIGINS.some((r) => r.test(origin))) return json(403, { error: 'origin not allowed' }, headers);
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) return json(413, { error: 'file too large' }, headers);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_BYTES) return json(413, { error: 'file too large' }, headers);
  if (!looksLikeMarker3mf(bytes)) return json(415, { error: 'not a marker 3MF' }, headers);

  // Daily total, kept in the Runtime Cache (the function runs in one region).
  // A soft limit: concurrent uploads can overshoot it slightly.
  const cache = getCache();
  const key = 'uploads-' + new Date().toISOString().slice(0, 10);
  const count = Number(await cache.get(key)) || 0;
  if (count >= DAILY_CAP) return json(429, { error: 'daily upload limit reached, try again tomorrow' }, headers);

  const name = (request.headers.get('x-file-name') || 'marker')
    .toLowerCase().replace(/\.3mf$/, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'marker';
  const blob = await put(`markers/${name}.3mf`, bytes, {
    access: 'public',
    addRandomSuffix: true,
    contentType: 'model/3mf',
    cacheControlMaxAge: 3600,
  });
  await cache.set(key, count + 1, { ttl: 2 * 24 * 3600 });
  return json(200, { url: blob.url }, headers);
}

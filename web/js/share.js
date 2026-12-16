// Share links, the same scheme as slmnn.fi/vehicle-tco: the design as JSON,
// deflate-compressed and base64url-encoded in the URL fragment (#s=...).
// The fragment is never sent to the server; compression uses the browser's
// native CompressionStream, no library needed.

export const canShareLinks = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromBase64Url(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function pipe(bytes, stream) {
  const w = stream.writable.getWriter();
  w.write(bytes); w.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

/** Shrink embedded SVGs: comments, editor metadata and extra whitespace add nothing. */
export function minifySvg(svg) {
  return svg
    .replace(/<\?xml[^>]*\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<(metadata|sodipodi:namedview|title|desc)\b[\s\S]*?<\/\1>/g, '')
    .replace(/<sodipodi:namedview\b[^>]*\/>/g, '')
    .replace(/\s(?:inkscape|sodipodi):[\w-]+="[^"]*"/g, '')
    .replace(/\s+/g, ' ')
    .replace(/>\s+</g, '><')
    .trim();
}

export async function encodeDesign(design) {
  const d = { ...design, item: design.item.map((i) => (i.svg ? { ...i, svg: minifySvg(i.svg) } : i)) };
  return toBase64Url(await pipe(new TextEncoder().encode(JSON.stringify(d)), new CompressionStream('deflate-raw')));
}

export async function decodeDesign(fragment) {
  const bytes = await pipe(fromBase64Url(fragment), new DecompressionStream('deflate-raw'));
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function shareUrl(design) {
  return location.origin + location.pathname + '#s=' + (await encodeDesign(design));
}

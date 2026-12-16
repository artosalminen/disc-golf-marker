// Headless check of the web generator core (no DOM: text, arc and QR items).
// Usage: node tools/core-test.mjs [out.3mf]
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Module from '../web/vendor/manifold/manifold.js';
import * as opentype from '../web/vendor/opentype/opentype.mjs';
import { setWasm, area } from '../web/js/core/shapes.js';
import { buildArt, buildParts } from '../web/js/core/generate.js';
import { build3mf } from '../web/js/core/export.js';

const root = new URL('../web/', import.meta.url);
const wasm = await Module();
wasm.setup();
setWasm(wasm);
const font = (f) => { const b = readFileSync(fileURLToPath(new URL('fonts/' + f, root))); return opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const fonts = { 'Lato Black': font('Lato-Black.ttf'), 'Anton': font('Anton-Regular.ttf') };

const design = {
  mode: 'inlay', depth: 0.6, font: 'Lato Black',
  item: [
    { type: 'arc', text: 'DISC GOLF', side: 'top', height: 6, spacing: 0.6 },
    { type: 'qr', content: 'https://slmnn.fi/disc-golf-marker/', size: 30 },
    { type: 'text', text: 'MARKER', height: 7 },
    { type: 'arc', text: 'slmnn.fi/disc-golf-marker', side: 'bottom', height: 4.5 },
  ],
};
let t0 = performance.now();
const r = buildArt(design, { fonts });
console.log('art polys', r.art.length, 'area', area(r.art).toFixed(1), 'ms', (performance.now() - t0).toFixed(0));
console.log('warnings', r.warnings, 'notes', r.notes, design.item[1]._qrInfo);
t0 = performance.now();
const parts = buildParts(r.art, r.cfg);
console.log('parts ms', (performance.now() - t0).toFixed(0), Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, (v.volume / 1000).toFixed(2) + ' cm3, ' + v.tris.length / 3 + ' tris'])));
const out = process.argv[2];
if (out) { writeFileSync(out, build3mf(parts, 'core test')); console.log('wrote', out); }

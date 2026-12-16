// Headless check of the web generator core (no DOM: text, arc and QR items).
// Usage: node tools/core-test.mjs [out.3mf]
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Module from '../web/vendor/manifold/manifold.js';
import * as opentype from '../web/vendor/opentype/opentype.mjs';
import { setWasm, area } from '../web/js/core/shapes.js';
import { buildArt, buildParts, printSettings } from '../web/js/core/generate.js';
import { build3mf } from '../web/js/core/export.js';

const root = new URL('../web/', import.meta.url);
const wasm = await Module();
wasm.setup();
setWasm(wasm);
const font = (f) => { const b = readFileSync(fileURLToPath(new URL('fonts/' + f, root))); return opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const fonts = { 'Lato Black': font('Lato-Black.ttf'), 'Anton': font('Anton-Regular.ttf') };

const design = {
  mode: 'inlay', font: 'Lato Black',
  item: [
    { type: 'arc', text: 'DISC GOLF', side: 'top', height: 8, spacing: 0.8 },
    { type: 'text', text: 'MARKER', height: 10 },
    { type: 'arc', text: 'slmnn.fi', side: 'bottom', height: 7, spacing: 0.6 },
    { type: 'qr', content: 'https://slmnn.fi/disc-golf-marker/', size: 36 },   // goes in the cup
  ],
};
let t0 = performance.now();
const r = buildArt(design, { fonts });
console.log('face polys', r.art.length, 'cup polys', r.cup.length, 'area', area(r.art).toFixed(1), area(r.cup).toFixed(1), 'ms', (performance.now() - t0).toFixed(0));
console.log('warnings', r.warnings, 'notes', r.notes, design.item[3]._qrInfo);
t0 = performance.now();
const parts = buildParts(r.art, r.cfg, r.cup);
console.log('parts ms', (performance.now() - t0).toFixed(0), Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, (v.volume / 1000).toFixed(2) + ' cm3, ' + v.tris.length / 3 + ' tris'])));
const out = process.argv[2];
if (out) { writeFileSync(out, build3mf(parts, 'core test', undefined, printSettings(r.cfg, r.cup))); console.log('wrote', out); }

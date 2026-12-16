import Module from '../vendor/manifold/manifold.js';
import * as opentype from '../vendor/opentype/opentype.mjs';
import { setWasm } from './core/shapes.js';
import { svgToPolys, sizeSvg } from './core/svg.js';
import { buildArt, buildParts, DEFAULTS } from './core/generate.js';
import { build3mf, buildStl, zipFiles } from './core/export.js';
import { printSettings, itemSide } from './core/generate.js';
import { UPLOAD_URL } from './config.js';
import { canShareLinks, shareUrl, decodeDesign } from './share.js';

const STORE_KEY = 'disc-golf-marker/design/v1';
const FONT_FILES = {
  'Lato Black': 'Lato-Black.ttf',
  'Lato Bold': 'Lato-Bold.ttf',
  'Archivo Black': 'ArchivoBlack-Regular.ttf',
  'Anton': 'Anton-Regular.ttf',
  'Bebas Neue': 'BebasNeue-Regular.ttf',
  'Russo One': 'RussoOne-Regular.ttf',
  'Black Ops One': 'BlackOpsOne-Regular.ttf',
  'Permanent Marker': 'PermanentMarker-Regular.ttf',
  'Lobster': 'Lobster-Regular.ttf',
};
const SITE = 'slmnn.fi/disc-golf-marker';

const $ = (id) => document.getElementById(id);
const fonts = {};          // name -> opentype.Font
const fontLoads = {};      // name -> Promise
const svgCache = new Map();
let design;
let preview3d = null;
let current = null;        // last buildArt result
let parts = null;          // last parts
let partsToken = -1;
let buildToken = 0;

// ---------------------------------------------------------------------------
// design state
// ---------------------------------------------------------------------------
async function defaultDesign() {
  let svg = '';
  try { svg = await (await fetch('files/basket.svg')).text(); } catch { /* offline */ }
  return {
    ...DEFAULTS, colors: ['#1f5fbf', '#ffffff'],
    item: [
      { type: 'arc', text: 'DISC GOLF', side: 'top', height: 8, spacing: 0.8, on: 'face' },
      ...(svg ? [{ type: 'svg', file: 'basket.svg', svg, height: 34, on: 'face' }] : []),
      { type: 'arc', text: SITE.split('/')[0], side: 'bottom', height: 7, spacing: 0.6, on: 'face' },
      { type: 'qr', content: 'https://' + SITE + '/', size: 36, ecl: 'M', negative: true, on: 'cup' },
    ],
  };
}

function normalise(d) {
  const out = { ...DEFAULTS, colors: ['#1f5fbf', '#ffffff'], ...d };
  out.item = Array.isArray(d.item) ? d.item.filter((i) => i && typeof i === 'object') : [];
  for (const i of out.item) i.on = itemSide(i, d);   // also converts the old design-wide side
  delete out.segments; delete out.side;
  return out;
}

function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(cleanDesign())); } catch { /* quota or private mode */ }
}
function cleanDesign() {
  return { ...design, segments: undefined, item: design.item.map((i) => Object.fromEntries(Object.entries(i).filter(([k]) => !k.startsWith('_')))) };
}

// ---------------------------------------------------------------------------
// fonts
// ---------------------------------------------------------------------------
function loadFont(name) {
  if (fonts[name]) return Promise.resolve(fonts[name]);
  if (!FONT_FILES[name]) return Promise.resolve(null);
  fontLoads[name] ||= fetch('fonts/' + FONT_FILES[name])
    .then((r) => { if (!r.ok) throw new Error(r.statusText); return r.arrayBuffer(); })
    .then((buf) => (fonts[name] = opentype.parse(buf)));
  return fontLoads[name];
}
async function ensureFonts() {
  const names = new Set([design.font, ...design.item.map((i) => i.font).filter(Boolean)]);
  const missing = [];
  await Promise.all([...names].map(async (n) => {
    try { if (!(await loadFont(n))) missing.push(n); } catch { missing.push(n); }
  }));
  if (!Object.keys(fonts).length) await loadFont('Lato Black');
  return missing;
}
function fontNames() { return [...new Set([...Object.keys(FONT_FILES), ...Object.keys(fonts)])]; }

function fillFontSelect(sel, value, withDefault) {
  sel.replaceChildren();
  if (withDefault) sel.append(new Option('(default font)', ''));
  for (const n of fontNames()) sel.append(new Option(n, n));
  if (value && !fontNames().includes(value)) sel.append(new Option(value + ' (not loaded)', value));
  sel.value = value || '';
}

// ---------------------------------------------------------------------------
// item editor
// ---------------------------------------------------------------------------
const TYPE_LABEL = { text: 'Text', arc: 'Curved text', svg: 'SVG image', qr: 'QR code' };
const ON = (first) => ['on', 'sel', 'Side', { options: first === 'cup'
  ? [['cup', 'Cup'], ['face', 'Face']] : [['face', 'Face'], ['cup', 'Cup']] }];
const POS = [['x', 'num', 'X (mm)', { step: 0.5 }], ['y', 'num', 'Y (mm)', { step: 0.5, placeholder: 'auto' }], ['rotate', 'num', 'Rotate (°)', { step: 5 }]];
const FIELDS = {
  text: [['text', 'area', 'Text (Enter = new line)'], ['height', 'num', 'Letter height (mm)', { step: 0.5, min: 1 }],
    ['font', 'font', 'Font'], ['spacing', 'num', 'Letter spacing (mm)', { step: 0.1 }],
    ['align', 'sel', 'Align', { options: ['center', 'left', 'right'] }], ON('face'), ...POS],
  arc: [['text', 'line', 'Text'], ['side', 'sel', 'Position', { options: ['top', 'bottom'] }],
    ['height', 'num', 'Letter height (mm)', { step: 0.5, min: 1 }], ['font', 'font', 'Font'],
    ['spacing', 'num', 'Letter spacing (mm)', { step: 0.1 }], ['radius', 'num', 'Radius (mm)', { step: 0.5, placeholder: 'auto' }], ON('face')],
  svg: [['svg', 'file', 'SVG file'], ['width', 'num', 'Width (mm)', { step: 1, placeholder: 'auto' }],
    ['height', 'num', 'Height (mm)', { step: 1, placeholder: 'auto' }],
    ['light_fill', 'sel', 'White areas', { options: [['erase', 'cut away'], ['ignore', 'ignore'], ['fill', 'print']] }], ON('face'), ...POS],
  qr: [['content', 'area', 'Content (URL, phone, text)'], ['size', 'num', 'Size (mm)', { step: 1, min: 10 }],
    ['ecl', 'sel', 'Error correction', { options: [['L', 'L (7%)'], ['M', 'M (15%)'], ['Q', 'Q (25%)'], ['H', 'H (30%)']] }],
    ['negative', 'check', 'Negative (use when art colour is lighter than body)'], ON('cup'), ...POS],
};
const NEW_ITEM = {
  text: () => ({ type: 'text', text: SITE.split('/')[0], height: 8, on: 'face' }),
  arc: () => ({ type: 'arc', text: SITE.split('/')[0], side: 'bottom', height: 6, on: 'face' }),
  svg: () => ({ type: 'svg', file: '', svg: '', width: 30, on: 'face' }),
  qr: () => ({ type: 'qr', content: 'https://' + SITE + '/', size: 36, ecl: 'M', on: 'cup' }),
};

function renderItems() {
  const box = $('items');
  box.replaceChildren();
  design.item.forEach((spec, idx) => box.append(itemCard(spec, idx)));
  if (!design.item.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = 'Add text, curved text, an SVG image or a QR code below.';
    box.append(p);
  }
}

function itemCard(spec, idx) {
  const card = document.createElement('div');
  card.className = 'item';
  const head = document.createElement('div');
  head.className = 'item-head';
  const title = document.createElement('strong');
  title.textContent = `${idx + 1}. ${TYPE_LABEL[spec.type] || spec.type}`;
  head.append(title);
  const btn = (label, aria, fn, disabled) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.title = aria; b.setAttribute('aria-label', aria); b.disabled = !!disabled;
    b.onclick = fn; head.append(b);
  };
  btn('↑', 'Move up', () => move(idx, -1), idx === 0);
  btn('↓', 'Move down', () => move(idx, 1), idx === design.item.length - 1);
  btn('✕', 'Remove', () => { design.item.splice(idx, 1); renderItems(); schedule(); });
  card.append(head);

  const grid = document.createElement('div');
  grid.className = 'grid';
  for (const [key, kind, label, opt = {}] of FIELDS[spec.type] || []) {
    const lab = document.createElement('label');
    let input;
    if (kind === 'area') {
      input = document.createElement('textarea');
      input.rows = 2; input.value = spec[key] ?? '';
      lab.className = 'wide';
    } else if (kind === 'line') {
      input = document.createElement('input'); input.type = 'text'; input.value = spec[key] ?? '';
      lab.className = 'wide';
    } else if (kind === 'num') {
      input = document.createElement('input'); input.type = 'number';
      for (const a of ['step', 'min', 'max', 'placeholder']) if (opt[a] !== undefined) input[a] = opt[a];
      input.value = spec[key] ?? '';
    } else if (kind === 'sel') {
      input = document.createElement('select');
      for (const o of opt.options) { const [v, t] = Array.isArray(o) ? o : [o, o]; input.append(new Option(t, v)); }
      input.value = spec[key] ?? (Array.isArray(opt.options[0]) ? opt.options[0][0] : opt.options[0]);
    } else if (kind === 'font') {
      input = document.createElement('select');
      input.className = 'font-select-item';
      fillFontSelect(input, spec.font || '', true);
    } else if (kind === 'check') {
      input = document.createElement('input'); input.type = 'checkbox'; input.checked = !!spec[key];
      lab.className = 'check';
    } else if (kind === 'file') {
      input = document.createElement('input'); input.type = 'file'; input.accept = '.svg,image/svg+xml';
      lab.className = 'wide';
      const name = document.createElement('span');
      name.className = 'info';
      name.textContent = spec.file ? `Loaded: ${spec.file}` : 'Choose an SVG file';
      input.onchange = async () => {
        const f = input.files[0];
        if (!f) return;
        spec.svg = await f.text(); spec.file = f.name;
        name.textContent = `Loaded: ${f.name}`;
        schedule();
      };
      lab.append(label, input, name);
      grid.append(lab);
      continue;
    }
    if (kind !== 'file') {
      const ev = kind === 'sel' || kind === 'font' || kind === 'check' ? 'change' : 'input';
      input.addEventListener(ev, () => {
        if (kind === 'num') spec[key] = input.value === '' ? '' : +input.value;
        else if (kind === 'check') spec[key] = input.checked;
        else spec[key] = input.value;
        if (kind === 'font' && !spec[key]) delete spec.font;
        schedule();
      });
    }
    if (kind === 'check') lab.append(input, label); else lab.append(label, input);
    grid.append(lab);
  }
  if (spec.type === 'qr') {
    const info = document.createElement('div');
    info.className = 'info';
    info.dataset.qrInfo = idx;
    info.textContent = spec._qrInfo || '';
    grid.append(info);
  }
  card.append(grid);
  return card;
}

function move(idx, d) {
  const j = idx + d;
  if (j < 0 || j >= design.item.length) return;
  [design.item[idx], design.item[j]] = [design.item[j], design.item[idx]];
  renderItems(); schedule();
}

// ---------------------------------------------------------------------------
// global settings
// ---------------------------------------------------------------------------
function bindSettings() {
  const num = (id, key) => $(id).addEventListener('input', () => { design[key] = $(id).value === '' ? DEFAULTS[key] : +$(id).value; schedule(); });
  num('depth', 'depth'); num('diameter', 'diameter'); num('height', 'height');
  $('mode').addEventListener('change', () => { design.mode = $('mode').value; syncSettings(); schedule(); });
  $('edge').addEventListener('change', () => { design.edge = $('edge').value; syncSettings(); schedule(); });
  $('invert').addEventListener('change', () => { design.invert = $('invert').checked; schedule(); });
  $('font').addEventListener('change', () => { design.font = $('font').value; schedule(); });
  $('colorBody').addEventListener('input', () => { design.colors[0] = $('colorBody').value; recolor(); });
  $('colorArt').addEventListener('input', () => { design.colors[1] = $('colorArt').value; recolor(); });
}
function syncSettings() {
  $('mode').value = design.mode; $('depth').value = design.depth; $('diameter').value = design.diameter;
  $('height').value = design.height; $('invert').checked = !!design.invert;
  $('edge').value = ['bevel', 'rounded', 'sharp'].includes(design.edge) ? design.edge : 'bevel';
  fillFontSelect($('font'), design.font, false);
  $('colorBody').value = design.colors[0]; $('colorArt').value = design.colors[1];
  $('colorArtLabel').hidden = design.mode === 'engrave';
  $('modeHint').textContent = design.mode === 'inlay'
    ? 'Two parts: body = filament 1, art = filament 2, set flush into the surface.'
    : 'One filament: the art is cut in as a recess.';
  const edgeHint = {
    bevel: '45° edge around the face: hides first-layer squish, comfortable to pick up.',
    rounded: 'Rounded edge around the face: softest feel; the lowest curve is a small overhang at the bed.',
    sharp: 'Square edge: the flat face goes almost to the rim, giving the most room for art.',
  }[$('edge').value];
  $('modeHint').textContent += ' ' + edgeHint;
}

// ---------------------------------------------------------------------------
// build + preview
// ---------------------------------------------------------------------------
let timer = null;
function schedule() { save(); clearTimeout(timer); timer = setTimeout(rebuild, 250); }

const ctx = {
  fonts,
  sizeSvg,
  svgPolys(spec) {
    if (!spec.svg) return null;
    const key = (spec.light_fill || 'erase') + '|' + spec.svg;
    if (!svgCache.has(key)) {
      try { svgCache.set(key, { polys: svgToPolys(spec.svg, spec.light_fill || 'erase') }); } catch (e) { svgCache.set(key, { error: e.message }); }
      if (svgCache.size > 20) svgCache.delete(svgCache.keys().next().value);
    }
    const r = svgCache.get(key);
    if (r.error) throw new Error(`${spec.file || 'SVG'}: ${r.error}`);
    return r.polys;
  },
};

async function rebuild() {
  const token = ++buildToken;
  const missing = await ensureFonts();
  if (token !== buildToken) return;
  let r;
  try {
    r = buildArt(design, ctx);
  } catch (e) {
    showMessages([{ cls: 'error', text: e.message }]);
    return;
  }
  for (const m of missing) r.warnings.unshift(`Font "${m}" is not available here - using the default font (add it with "Add font")`);
  current = r;
  for (const el of document.querySelectorAll('[data-qr-info]')) el.textContent = design.item[+el.dataset.qrInfo]?._qrInfo || '';
  draw2d(r);
  showMessages([...r.warnings.map((t) => ({ cls: 'warn', text: t })), ...r.notes.map((t) => ({ cls: '', text: t }))]);
  $('busy').hidden = false;
  setTimeout(() => {
    if (token !== buildToken) return;
    if (partsToken === token) { $('busy').hidden = true; return; } // already built for a download
    try {
      parts = buildParts(r.art, r.cfg, r.cup);
      partsToken = token;
      if (preview3d) preview3d.setParts(parts, colors(), r.cfg.dims.R, showSide(r));
      const vol = (k) => (parts[k] ? (parts[k].volume / 1000).toFixed(1) + ' cm³' : '');
      $('stats').textContent = `${r.cfg.dims.R * 2} × ${r.cfg.dims.H} mm · body ${vol('body')}${parts.art ? ' · art ' + vol('art') : ''} · art area Ø ${(r.cfg.safe_radius * 2).toFixed(0)} mm on the face, Ø ${(r.cfg.cup_safe * 2).toFixed(0)} mm in the cup`;
    } catch (e) {
      showMessages([{ cls: 'error', text: '3D build failed: ' + e.message }]);
    } finally {
      if (token === buildToken) $('busy').hidden = true;
    }
  }, 20);
}

function colors() {
  const body = design.colors[0];
  return { body, art: design.mode === 'engrave' ? shade(body, 0.6) : design.colors[1] };
}
function shade(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v * k));
  return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
}
const safeColor = (c) => (/^#[0-9a-f]{6}$/i.test(c) ? c : '#888888');

// 3D view: the side of the last 2D tab, or the cup when all the art is there
const showSide = (r) => (r.cup.length && (view2dSide === 'cup' || !r.art.length) ? 'cup' : 'face');
let view2dSide = 'face';

function draw2d(r) {
  const cup = view2dSide === 'cup';
  const R = r.cfg.dims.R, F = cup ? r.cfg.dims.cupRadius : r.cfg.dims.faceRadius, s = cup ? r.cfg.cup_safe : r.cfg.safe_radius;
  const c = colors();
  for (const b of document.querySelectorAll('[data-count]')) {
    const n = r.items.filter((i) => i.on === b.dataset.count).length;
    b.textContent = n ? `(${n})` : '';
  }
  const d = (cup ? r.cup : r.art).map((ring) => 'M' + ring.map(([x, y]) => `${x.toFixed(3)} ${(-y).toFixed(3)}`).join('L') + 'Z').join('');
  const m = R + 2;
  $('view2d').innerHTML = `<svg viewBox="${-m} ${-m} ${2 * m} ${2 * m}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Marker ${cup ? 'cup' : 'face'} preview">
    <circle r="${R}" fill="${safeColor(shade(c.body, 0.8))}"/>
    <circle r="${F}" fill="${safeColor(c.body)}"/>
    <circle r="${s}" fill="none" stroke="#0004" stroke-width="0.25" stroke-dasharray="1.2 1.2"/>
    <path d="${d}" fill="${safeColor(c.art)}" fill-rule="evenodd"/>
  </svg>`;
}

function recolor() {
  save();
  if (current) draw2d(current);
  if (preview3d) preview3d.setColors(colors());
}

let noteTimer = null;
function note(text, ms = 4000) {
  const el = $('note');
  el.textContent = text;
  clearTimeout(noteTimer);
  if (ms) noteTimer = setTimeout(() => { el.textContent = ''; }, ms);
}

function showMessages(list) {
  const ul = $('messages');
  ul.replaceChildren(...list.map(({ cls, text }) => { const li = document.createElement('li'); li.className = cls; li.textContent = text; return li; }));
}

// ---------------------------------------------------------------------------
// downloads
// ---------------------------------------------------------------------------
function fileBase() {
  const first = design.item.find((i) => (i.type === 'text' || i.type === 'arc') && i.text);
  const slug = (first ? first.text : 'disc-golf-marker').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return 'marker-' + (slug || 'custom');
}
function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
// Anonymous usage events (GoatCounter, loaded by index.html; skipped on localhost).
// Only the action and a summary of the kinds of items - never the design content.
function track(event) {
  try {
    const kinds = [...new Set(design.item.map((i) => `${i.type}@${i.on || 'face'}`))].sort().join(' ');
    window.goatcounter?.count?.({ path: event, title: `${design.mode} ${design.edge} | ${kinds || 'empty'}`, event: true });
  } catch { /* analytics must never break the page */ }
}
function make3mf(p) { return build3mf(p, fileBase(), undefined, printSettings(current.cfg, current.cup)); }
async function freshParts() {
  clearTimeout(timer);
  if (partsToken !== buildToken || !parts) {
    await rebuild();
    if (partsToken !== buildToken) { parts = buildParts(current.art, current.cfg, current.cup); partsToken = buildToken; }
  }
  return parts;
}
function bambuLink(url) {
  const mac = /Mac/i.test(navigator.platform || '') && !/iPhone|iPad/i.test(navigator.userAgent);
  return mac ? 'bambustudioopen://' + encodeURIComponent(url) : 'bambustudio://open?file=' + encodeURIComponent(url);
}

function bindDownloads() {
  $('dl3mf').onclick = async () => { const p = await freshParts(); download(make3mf(p), fileBase() + '.3mf', 'model/3mf'); track('download-3mf'); };
  $('dlStl').onclick = async () => {
    const p = await freshParts();
    const files = {};
    for (const [k, m] of Object.entries(p)) files[`${fileBase()}-${k}.stl`] = buildStl(m);
    download(zipFiles(files), fileBase() + '-stl.zip', 'application/zip');
    track('download-stl');
  };
  const shareBtn = $('shareLink');
  if (!canShareLinks) { shareBtn.disabled = true; shareBtn.title = 'Link sharing needs a newer browser'; }
  shareBtn.onclick = async () => {
    if (!canShareLinks) return;
    try {
      const url = await shareUrl(cleanDesign());
      track('copy-share-link');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
        note(url.length > 8000
          ? `Link copied (${Math.round(url.length / 1000)} k characters - long because of the embedded SVG; some chat apps may cut it, use Save design instead)`
          : 'Link copied - anyone with the link sees this design', url.length > 8000 ? 9000 : 4000);
      } else {
        window.prompt('Copy this link:', url);
      }
    } catch (e) {
      note('Could not create a link: ' + e.message);
    }
  };
  $('saveDesign').onclick = () => download(JSON.stringify(cleanDesign(), null, 2), fileBase() + '.json', 'application/json');
  $('loadDesign').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (!d || !Array.isArray(d.item)) throw new Error('not a marker design file');
      design = normalise(d);
      syncSettings(); renderItems(); schedule();
    } catch (err) { showMessages([{ cls: 'error', text: `Could not open ${f.name}: ${err.message}` }]); }
    e.target.value = '';
  };
  $('fontUpload').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const font = opentype.parse(await f.arrayBuffer());
      const name = (font.names.fullName && (font.names.fullName.en || Object.values(font.names.fullName)[0])) || f.name.replace(/\.\w+$/, '');
      fonts[name] = font;
      design.font = name;
      syncSettings(); renderItems(); schedule();
    } catch (err) { showMessages([{ cls: 'error', text: `Could not read font ${f.name}: ${err.message}` }]); }
    e.target.value = '';
  };
  $('resetDesign').onclick = async () => {
    if (!confirm('Start over with the example design? Your current design will be replaced.')) return;
    design = await defaultDesign(); syncSettings(); renderItems(); schedule();
  };
  for (const b of document.querySelectorAll('[data-add]')) {
    b.onclick = () => { design.item.push(NEW_ITEM[b.dataset.add]()); renderItems(); schedule(); };
  }
  if (UPLOAD_URL) {
    $('openBambu').hidden = false;
    $('bambuHint').textContent = 'Open in Bambu Studio uploads this 3MF to temporary storage (deleted after about a day) '
      + 'so Bambu Studio can download it - the first time, Bambu Studio asks you to confirm files from this site. '
      + 'Or download the .3mf and double-click it.';
    $('openBambu').onclick = async () => {
      const p = await freshParts();
      $('openBambu').disabled = true;
      try {
        note('Uploading…', 0);
        const res = await fetch(UPLOAD_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'model/3mf', 'X-File-Name': fileBase() },
          body: make3mf(p),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.url) throw new Error(body.error || res.statusText || 'no link returned');
        note('Opening Bambu Studio… (allow the browser to open it; Bambu Studio asks once to trust this site)', 12000);
        track('open-in-bambu');
        location.href = bambuLink(body.url);
      } catch (err) {
        showMessages([{ cls: 'error', text: 'Upload failed: ' + err.message + ' - use Download 3MF instead.' }]);
        track('open-in-bambu-failed');
      } finally { $('openBambu').disabled = false; }
    };
  }
}

function bindTabs() {
  for (const b of document.querySelectorAll('[data-view]')) {
    b.onclick = async () => {
      for (const o of document.querySelectorAll('[data-view]')) o.setAttribute('aria-selected', String(o === b));
      const is3d = b.dataset.view === '3d';
      $('view2d').hidden = is3d; $('view3d').hidden = !is3d;
      if (!is3d) { view2dSide = b.dataset.view; if (current) draw2d(current); }
      if (is3d && !preview3d) {
        const { Preview3D } = await import('./preview3d.js');
        preview3d = new Preview3D($('view3d'));
        if (parts && current) preview3d.setParts(parts, colors(), current.cfg.dims.R, showSide(current));
      }
      if (preview3d) { preview3d.resize(); if (current) preview3d.showSide(showSide(current)); }
    };
  }
}

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------
async function main() {
  try {
    const wasm = await Module();
    wasm.setup();
    setWasm(wasm);
  } catch (e) {
    $('fatal').hidden = false;
    $('fatal').textContent = 'Could not start the geometry engine (WebAssembly): ' + e.message;
    return;
  }
  // 1. a shared link (#s=...) wins, but is not saved until the user edits it
  let loadedFromUrl = false;
  if (location.hash.startsWith('#s=')) {
    if (canShareLinks) {
      try {
        const d = await decodeDesign(location.hash.slice(3));
        if (d && Array.isArray(d.item)) { design = normalise(d); loadedFromUrl = true; setTimeout(() => track('opened-share-link'), 3000); }
      } catch { /* malformed link: fall back to the remembered design */ }
    }
    history.replaceState(null, '', location.pathname + location.search);
  }
  // 2. otherwise the last design on this device, 3. otherwise the example
  if (!loadedFromUrl) {
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { /* ignore */ }
    design = stored && Array.isArray(stored.item) ? normalise(stored) : await defaultDesign();
  }
  await loadFont(design.font).catch(() => loadFont('Lato Black'));
  bindSettings(); bindDownloads(); bindTabs();
  syncSettings(); renderItems();
  await rebuild();
  if (location.hash === '#3d' || location.hash === '#cup') document.querySelector(`[data-view="${location.hash.slice(1)}"]`).click();
  if (loadedFromUrl) note('Loaded a shared design - it is saved on this device when you change something', 9000);
  document.body.dataset.ready = '1';
}
main();

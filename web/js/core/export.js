// 3MF (Bambu Studio flavour: one object, one part per filament) and STL output.
// Same structure as write_3mf() in marker_gen.py: no printer settings and no
// "Application: BambuStudio" claim, so Bambu Studio imports it as a model,
// keeps the per-part filament assignment and uses the selected presets.

import { zipSync, strToU8 } from '../../vendor/fflate/fflate.js';

const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => ((Math.random() * 16) | 0).toString(16)));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const NS = 'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
  + 'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" '
  + 'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p"';

function meshXml(id, { verts, tris }) {
  const out = [`  <object id="${id}" p:UUID="${uuid()}" type="model">\n   <mesh>\n    <vertices>\n`];
  for (let i = 0; i < verts.length; i += 3) {
    out.push(`     <vertex x="${+verts[i].toFixed(5)}" y="${+verts[i + 1].toFixed(5)}" z="${+verts[i + 2].toFixed(5)}"/>\n`);
  }
  out.push('    </vertices>\n    <triangles>\n');
  for (let i = 0; i < tris.length; i += 3) out.push(`     <triangle v1="${tris[i]}" v2="${tris[i + 1]}" v3="${tris[i + 2]}"/>\n`);
  out.push('    </triangles>\n   </mesh>\n  </object>\n');
  return out.join('');
}

// Per-object print settings Bambu Studio applies on top of the selected
// process preset (verified to be read back by Bambu Studio). Arachne varies
// the line width, so thin strokes and small QR modules don't drop out.
export const OBJECT_SETTINGS = { wall_generator: 'arachne' };

/** parts: {body, art?} mesh data. Returns a Uint8Array (zip). */
export function build3mf(parts, name = 'disc golf marker', plateCenter = [128, 128], objectSettings = OBJECT_SETTINGS) {
  const order = [['body', 1, 'marker body'], ['art', 2, 'marker art']].filter(([k]) => parts[k]);
  const objs = [], comps = [], cfgParts = [];
  order.forEach(([key, ext, label], i) => {
    const id = i + 1;
    objs.push(meshXml(id, parts[key]));
    comps.push(`    <component p:path="/3D/Objects/object_1.model" objectid="${id}" p:UUID="${uuid()}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n`);
    cfgParts.push(`    <part id="${id}" subtype="normal_part">\n      <metadata key="name" value="${label}"/>\n`
      + '      <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>\n'
      + `      <metadata key="extruder" value="${ext}"/>\n    </part>\n`);
  });
  const asm = order.length + 1;
  const today = new Date().toISOString().slice(0, 10);
  const [cx, cy] = plateCenter;
  const model = `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" ${NS}>\n`
    + ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n'
    + ` <metadata name="Title">${esc(name)}</metadata>\n`
    + ' <metadata name="Designer">slmnn.fi/disc-golf-marker</metadata>\n'
    + ` <metadata name="CreationDate">${today}</metadata>\n <metadata name="ModificationDate">${today}</metadata>\n`
    + ` <resources>\n  <object id="${asm}" p:UUID="${uuid()}" type="model">\n   <components>\n${comps.join('')}   </components>\n  </object>\n </resources>\n`
    + ` <build p:UUID="${uuid()}">\n  <item objectid="${asm}" p:UUID="${uuid()}" transform="1 0 0 0 1 0 0 0 1 ${cx} ${cy} 0" printable="1"/>\n </build>\n</model>\n`;
  const objects = `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" ${NS}>\n`
    + ` <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n${objs.join('')} </resources>\n <build/>\n</model>\n`;
  const settings = '<?xml version="1.0" encoding="UTF-8"?>\n<config>\n'
    + `  <object id="${asm}">\n    <metadata key="name" value="${esc(name)}"/>\n    <metadata key="extruder" value="1"/>\n`
    + Object.entries(objectSettings).map(([k, v]) => `    <metadata key="${esc(k)}" value="${esc(v)}"/>\n`).join('')
    + `${cfgParts.join('')}  </object>\n`
    + '  <plate>\n    <metadata key="plater_id" value="1"/>\n    <metadata key="plater_name" value=""/>\n    <metadata key="locked" value="false"/>\n'
    + `    <model_instance>\n      <metadata key="object_id" value="${asm}"/>\n      <metadata key="instance_id" value="0"/>\n      <metadata key="identify_id" value="100"/>\n    </model_instance>\n  </plate>\n</config>\n`;
  const types = '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
    + ' <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
    + ' <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n'
    + ' <Default Extension="png" ContentType="image/png"/>\n <Default Extension="config" ContentType="text/xml"/>\n</Types>\n';
  const rel = (target) => '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
    + ` <Relationship Target="${target}" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n</Relationships>\n`;
  return zipSync({
    '[Content_Types].xml': strToU8(types),
    '_rels/.rels': strToU8(rel('/3D/3dmodel.model')),
    '3D/3dmodel.model': strToU8(model),
    '3D/_rels/3dmodel.model.rels': strToU8(rel('/3D/Objects/object_1.model')),
    '3D/Objects/object_1.model': strToU8(objects),
    'Metadata/model_settings.config': strToU8(settings),
  }, { level: 6 });
}

export function buildStl({ verts, tris }) {
  const n = tris.length / 3;
  const buf = new ArrayBuffer(84 + n * 50);
  const dv = new DataView(buf);
  const head = 'disc golf marker - slmnn.fi/disc-golf-marker';
  for (let i = 0; i < head.length; i++) dv.setUint8(i, head.charCodeAt(i));
  dv.setUint32(80, n, true);
  let o = 84;
  for (let f = 0; f < n; f++) {
    const a = tris[f * 3] * 3, b = tris[f * 3 + 1] * 3, c = tris[f * 3 + 2] * 3;
    const ux = verts[b] - verts[a], uy = verts[b + 1] - verts[a + 1], uz = verts[b + 2] - verts[a + 2];
    const vx = verts[c] - verts[a], vy = verts[c + 1] - verts[a + 1], vz = verts[c + 2] - verts[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    for (const v of [nx, ny, nz]) { dv.setFloat32(o, v, true); o += 4; }
    for (const idx of [a, b, c]) for (let k = 0; k < 3; k++) { dv.setFloat32(o, verts[idx + k], true); o += 4; }
    dv.setUint16(o, 0, true); o += 2;
  }
  return new Uint8Array(buf);
}

export function zipFiles(files) {
  return zipSync(Object.fromEntries(Object.entries(files)), { level: 6 });
}

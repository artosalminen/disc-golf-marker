#!/usr/bin/env python3
"""Disc golf marker generator -> Bambu Studio 3MF.

The marker is a mini disc (default 100 mm x 10 mm) with a flat face that is
printed on the bed; that face carries the artwork. Artwork is placed in the
bottom layers, mirrored so that it reads correctly when the marker is flipped.
An item with on = "cup" goes into the floor inside the cup instead, printed
facing up (not mirrored, ironed). The design-wide side sets the default.
The same geometry is used by the web version in web/js/core.

Modes
  inlay   - two colours: the art is a separate part (filament 2) set into the
            face; the disc body is filament 1. The face stays flat.
  engrave - one colour: the art is cut into the face as a recess.

Usage
  python marker_gen.py design.toml                 # full layout from a TOML/JSON file
  python marker_gen.py --text "slmnn.fi" --svg logo.svg -o marker.3mf
  python marker_gen.py --help
"""
from __future__ import annotations

import argparse
import datetime as _dt
import io
import json
import math
import sys
import tomllib
import uuid
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import shapely
from shapely import affinity
from shapely.geometry import MultiPolygon, Point, Polygon
from shapely.ops import unary_union

from manifold3d import CrossSection, Manifold, Mesh

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from svg_shapes import _clean, rings_to_shape, svg_to_shape  # noqa: E402

FONT_DIR = HERE / "web" / "fonts"

# ---------------------------------------------------------------------------
# Marker body: an original parametric profile (keep in sync with
# web/js/core/disc.js). Half cross-section in (radius, z), flat face at z = 0:
# 2 mm face plate, face edge on the bed (bevel / rounded / sharp), straight
# outer wall, tapered top and a cup inside the rim. Corners are rounded.
# ---------------------------------------------------------------------------
PLATE = 2.0


EDGES = ("bevel", "rounded", "sharp")


def disc_dims(diameter=100.0, height=10.0, edge="bevel"):
    """edge: shape of the face edge (on the bed): bevel 45 deg (default),
    rounded (quarter circle) or sharp (square, largest face)."""
    R = diameter / 2
    H = max(height, PLATE + 3)
    rim = max(4.0, 0.06 * diameter)          # rim width
    if edge not in EDGES:
        raise SystemExit(f"edge must be one of {', '.join(EDGES)}")
    edge_size = {"bevel": min(3.0, 0.3 * H), "rounded": min(2.5, 0.25 * H), "sharp": 0.0}[edge]
    taper = min(2.5, rim * 0.45)
    face = R - edge_size
    return dict(R=R, H=H, rim=rim, edge=edge, edge_size=edge_size, taper=taper,
                face_radius=face, safe_radius=round(face - 4.0, 1),
                # inside of the cup (floor at z = PLATE, printed facing up)
                cup_clip=R - rim - 1.2, cup_safe=round(R - rim - 2.5, 1))


def _face_edge_points(d):
    R, e = d["R"], d["edge_size"]
    if d["edge"] == "sharp":
        return [(R, 0)]
    if d["edge"] == "rounded":
        return [(R - e + e * math.cos(a), e + e * math.sin(a))
                for a in np.linspace(-math.pi / 2, 0, 13)]
    return [(R - e, 0), (R, e)]


def disc_profile_points(d):
    R, H, rim, t = d["R"], d["H"], d["rim"], d["taper"]
    right = _face_edge_points(d) + [(R, H - t), (R - t, H), (R - rim, H), (R - rim, PLATE)]
    left = [(-x, z) for x, z in reversed(right)]
    return right + left        # counter-clockwise, symmetric about the axis


def disc_cross_section(d):
    from manifold3d import JoinType
    cs = CrossSection([np.array(disc_profile_points(d), dtype=float)])
    cs = cs.offset(1.0, JoinType.Round, 2.0, 64).offset(-1.0, JoinType.Round, 2.0, 64)   # inner fillets
    cs = cs.offset(-1.2, JoinType.Round, 2.0, 64).offset(1.2, JoinType.Round, 2.0, 64)   # outer rounds
    # rounding erodes the thin face plate away - add it back
    w = d["R"] - d["rim"] - 0.5
    plate = CrossSection([np.array([(-w, 0), (w, 0), (w, PLATE), (-w, PLATE)], dtype=float)])
    cs = cs + plate
    # ...and it rounded the rim's foot where it meets the plate: fill that notch in the face
    f = d["face_radius"] - 1.5
    cs = cs + CrossSection([np.array([(-f, 0), (f, 0), (f, 1.5), (-f, 1.5)], dtype=float)])
    if d["edge"] == "sharp":   # the outer rounding softened the bed corner: square it again
        R = d["R"]
        cs = cs + CrossSection([np.array([(-R, 0), (R, 0), (R, 1.5), (-R, 1.5)], dtype=float)])
    return cs


DEFAULTS = dict(
    mode="inlay",          # inlay | engrave
    depth=0.8,             # mm. Inlay: 4 layers at 0.2 (opaque). Engrave: recess depth
    side="face",           # default side for items without "on": face (on the bed) | cup (facing up)
    diameter=100.0,        # marker diameter (mm)
    height=10.0,           # marker height (mm)
    edge="bevel",          # face edge: bevel | rounded | sharp
    safe_radius=None,      # art must stay inside this radius (default: from size)
    font="Lato Black",     # bundled font name (see web/fonts), system font or .ttf path
    gap=3.0,               # vertical gap between auto-stacked items (mm)
    fit=True,              # shrink items that would leave the safe circle
    invert=False,          # art becomes the background (negative image)
    light_fill="erase",    # SVG: white shapes erase | ignore | fill
    segments=256,          # smoothness of the disc
    preview=True,          # write a PNG preview next to the 3MF
    stl=False,             # also write STL files
    template=None,         # Bambu Studio .3mf to copy printer/filament settings from
    base_mesh=None,        # optional STL to use as body instead of the built-in shape
    colors=["#1f5fbf", "#ffffff"],   # preview only: body, art
    plate_center=[128.0, 128.0],
)


# ---------------------------------------------------------------------------
# text
# ---------------------------------------------------------------------------
def _font_props(font: str):
    from matplotlib.font_manager import FontProperties, findfont
    key = font.lower().replace("-", " ").replace("_", " ")
    for f in FONT_DIR.glob("*.ttf"):
        if f.stem.lower().replace("-", " ").replace("regular", "").strip() == key:
            return FontProperties(fname=str(f))
    p = Path(font)
    if p.suffix.lower() in (".ttf", ".otf", ".ttc") or p.exists():
        if not p.exists():
            raise SystemExit(f"Font file not found: {font}")
        return FontProperties(fname=str(p))
    words = font.split()
    weight = "normal"
    style = "normal"
    for w in list(words):
        lw = w.lower()
        if lw in ("bold", "black", "heavy", "semibold", "light", "thin", "medium"):
            weight = lw
            words.remove(w)
        elif lw in ("italic", "oblique"):
            style = lw
            words.remove(w)
    fp = FontProperties(family=" ".join(words) or "sans-serif", weight=weight, style=style)
    return FontProperties(fname=findfont(fp, fallback_to_default=True))


def _text_line(s: str, fp, size: float):
    from matplotlib.textpath import TextPath
    if not s.strip():
        return Polygon()
    tp = TextPath((0, 0), s, size=size, prop=fp)
    rings = [r for r in tp.to_polygons(closed_only=True) if len(r) >= 3]
    return rings_to_shape(rings, "nonzero")


def _cap_ratio(fp) -> float:
    g = _text_line("H", fp, 1.0)
    return g.bounds[3] - g.bounds[1]


def text_shape(text: str, height: float, font: str, align="center", line_spacing=1.5):
    """Text where capital letters are `height` mm tall. Centred on the origin."""
    fp = _font_props(font)
    size = height / _cap_ratio(fp)
    lines = text.split("\n")
    geoms = []
    for i, line in enumerate(lines):
        g = _text_line(line, fp, size)
        if g.is_empty:
            continue
        x0, _, x1, _ = g.bounds
        dx = {"left": -x0, "right": -x1}.get(align, -(x0 + x1) / 2)
        geoms.append(affinity.translate(g, dx, -i * height * line_spacing))
    g = _clean(unary_union(geoms))
    if g.is_empty:
        return g
    return _center(g)


def arc_text_shape(text: str, height: float, font: str, radius: float, side="top",
                   spacing=0.0):
    """Text bent along a circle. `radius` is the centre line of the letters."""
    fp = _font_props(font)
    size = height / _cap_ratio(fp)
    if spacing:
        # place characters one by one with extra spacing (mm)
        parts, x = [], 0.0
        for ch in text:
            g = _text_line(ch, fp, size)
            adv = _text_line(ch + "|", fp, size).bounds[2] - _text_line("|", fp, size).bounds[2] \
                if ch.strip() else size * 0.3
            if not g.is_empty:
                parts.append(affinity.translate(g, x, 0))
            x += adv + spacing
        g = _clean(unary_union(parts))
    else:
        g = _text_line(text, fp, size)
    if g.is_empty:
        return g
    x0, _, x1, _ = g.bounds
    g = affinity.translate(g, -(x0 + x1) / 2, 0)
    width = x1 - x0
    if side == "top":
        R = radius - height / 2           # baseline radius
    else:
        R = radius + height / 2
    if width / R > math.radians(340):
        raise SystemExit(f"Arc text '{text}' is too long for radius {radius} mm")
    g = shapely.segmentize(g, max(height / 40, 0.05))

    def warp(c):
        x, y = c[:, 0], c[:, 1]
        if side == "top":
            th = math.pi / 2 - x / R
            r = R + y
        else:
            th = -math.pi / 2 + x / R
            r = R - y
        return np.column_stack([r * np.cos(th), r * np.sin(th)])
    return _clean(shapely.transform(g, warp))


def _coords(g):
    polys = list(g.geoms) if isinstance(g, MultiPolygon) else [g]
    for p in polys:
        yield from p.exterior.coords


def _center(g):
    x0, y0, x1, y1 = g.bounds
    return affinity.translate(g, -(x0 + x1) / 2, -(y0 + y1) / 2)


def svg_shape(path, width=None, height=None, light_fill="erase"):
    g = svg_to_shape(path if isinstance(path, str) else str(path), light_fill=light_fill)
    if g.is_empty:
        name = "inline SVG" if isinstance(path, str) and path.lstrip().startswith("<") else path
        raise SystemExit(f"No filled shapes found in {name} (text must be converted to paths)")
    g = _center(g)
    x0, y0, x1, y1 = g.bounds
    w, h = x1 - x0, y1 - y0
    if width is None and height is None:
        width = 30.0
    if width is not None and height is not None:
        s = min(width / w, height / h)
    elif width is not None:
        s = width / w
    else:
        s = height / h
    return affinity.scale(g, s, s, origin=(0, 0))


# ---------------------------------------------------------------------------
# layout
# ---------------------------------------------------------------------------
@dataclass
class Item:
    kind: str
    spec: dict
    geom: object = None
    x: float = 0.0
    y: float | None = None
    scale: float = 1.0
    log: list = field(default_factory=list)

    def placed(self):
        g = affinity.scale(self.geom, self.scale, self.scale, origin=(0, 0))
        if self.kind != "arc" and self.spec.get("rotate"):
            g = affinity.rotate(g, self.spec["rotate"], origin=(0, 0))
        return affinity.translate(g, self.x, self.y or 0.0)

    def height(self):
        g = self.geom
        if self.spec.get("rotate"):
            g = affinity.rotate(g, self.spec["rotate"], origin=(0, 0))
        return (g.bounds[3] - g.bounds[1]) * self.scale


def item_side(spec: dict, cfg: dict) -> str:
    """An item's own "on", else the design-wide side (QR codes are web only)."""
    on = spec.get("on")
    if on in ("face", "cup"):
        return on
    if spec.get("type") == "qr":
        return "cup"
    return cfg.get("side", "face")


def build_items(cfg: dict, base_dir: Path) -> list[Item]:
    items = []
    for i, spec in enumerate(cfg.get("item", [])):
        kind = spec.get("type", "text")
        font = spec.get("font", cfg["font"])
        if kind == "text":
            g = text_shape(str(spec["text"]).replace("\\n", "\n"), float(spec.get("height", 8)),
                           font, spec.get("align", "center"), float(spec.get("line_spacing", 1.5)))
        elif kind == "svg":
            if spec.get("svg"):                 # inline markup (web design files)
                p = spec["svg"]
            else:
                p = Path(spec["file"])
                if not p.is_absolute():
                    p = (base_dir / p).resolve()
            g = svg_shape(p, spec.get("width"), spec.get("height"),
                          spec.get("light_fill", cfg["light_fill"]))
        elif kind == "qr":
            print(f"  ! item {i + 1}: QR codes are supported by the web version only, skipped")
            continue
        elif kind == "arc":
            h = float(spec.get("height", 5))
            args = (str(spec["text"]), h, font)
            side, spacing = spec.get("side", "top"), float(spec.get("spacing", 0))
            if spec.get("radius") is not None:
                r = float(spec["radius"])
                g = arc_text_shape(*args, r, side, spacing)
            else:   # hug the safe circle, including descenders and slashes
                r = cfg["safe_radius"] - h / 2
                g = arc_text_shape(*args, r, side, spacing)
                if not g.is_empty:
                    far = max(math.hypot(x, y) for x, y in _coords(g))
                    r -= far - cfg["safe_radius"] + 0.2
                    g = arc_text_shape(*args, r, side, spacing)
            spec["radius"] = r
        else:
            raise SystemExit(f"item {i + 1}: unknown type '{kind}' (text, svg, arc)")
        if g.is_empty:
            print(f"  ! item {i + 1} ({kind}) produced no geometry, skipped")
            continue
        it = Item(kind, spec, g, x=float(spec.get("x", 0.0)),
                  y=(float(spec["y"]) if "y" in spec else None))
        items.append(it)
    return items


def _fits(g, r):
    return Point(0, 0).buffer(r, quad_segs=64).contains(g)


def layout(items: list[Item], cfg: dict):
    safe = float(cfg["safe_radius"])
    arcs = [it for it in items if it.kind == "arc"]
    flow = [it for it in items if it.kind != "arc"]
    # Inner limit if there is curved text around the edge
    inner = safe
    for a in arcs:
        h = float(a.spec.get("height", 5))
        inner = min(inner, float(a.spec["radius"]) - h / 2 - 1.5)
        if not _fits(a.placed(), safe + 0.01):
            print(f"  ! arc text '{a.spec['text']}' goes outside the safe radius {safe} mm")
    auto = [it for it in flow if it.y is None]
    gap = float(cfg["gap"])

    for _ in range(8):
        if auto:
            total = sum(it.height() for it in auto) + gap * (len(auto) - 1)
            avail = 2 * inner * 0.92
            if total > avail:
                k = (avail - gap * (len(auto) - 1)) / sum(it.height() for it in auto)
                for it in auto:
                    it.scale *= k
                total = sum(it.height() for it in auto) + gap * (len(auto) - 1)
            top = total / 2
            for it in auto:
                h = it.height()
                it.y = top - h / 2
                top -= h + gap
        changed = False
        for it in flow:
            g = it.placed()
            if _fits(g, inner):
                continue
            if not cfg["fit"]:
                continue
            if math.hypot(it.x, it.y) >= inner * 0.98:   # centre outside: shrinking can't help
                continue
            lo, hi = 0.05, 1.0
            for _ in range(25):
                mid = (lo + hi) / 2
                gg = affinity.scale(g, mid, mid, origin=(it.x, it.y))
                lo, hi = (mid, hi) if _fits(gg, inner) else (lo, mid)
            it.scale *= lo * 0.995
            changed = True
        if not changed:
            break

    for it in flow:
        name = it.spec.get("text", it.spec.get("file", it.kind))
        if not _fits(it.placed(), inner + 0.01):
            print(f"  ! '{name}' extends outside the safe area - move it closer to the centre")
        if it.scale < 0.999:
            print(f"  - '{name}' scaled to {it.scale * 100:.0f}% to fit")
    return items


def compose(items, cfg):
    art = _clean(unary_union([it.placed() for it in items]))
    if cfg["invert"]:
        art = _clean(Point(0, 0).buffer(float(cfg["safe_radius"]), quad_segs=128).difference(art))
    clip = cfg["dims"]["cup_clip"] if cfg["on"] == "cup" else cfg["dims"]["face_radius"] - 0.5
    art = _clean(art.intersection(Point(0, 0).buffer(clip, quad_segs=128)))
    return art


def check_printability(art, cfg, nozzle=0.4):
    r = nozzle / 2
    if art.is_empty:
        return
    opened = art.buffer(-r).buffer(r)
    lost = (art.area - opened.area) / art.area
    if lost > 0.03:
        print(f"  ! {lost * 100:.0f}% of the {cfg['on']} art is thinner than {nozzle} mm - "
              "make it larger or use a bolder font")
    if cfg["mode"] == "engrave":
        closed = art.buffer(r).buffer(-r)
        filled = (closed.area - art.area) / art.area
        if filled > 0.05:
            print(f"  ! some gaps between engraved strokes are narrower than {nozzle} mm")


# ---------------------------------------------------------------------------
# 3D
# ---------------------------------------------------------------------------
def body_manifold(cfg, base_dir):
    if cfg.get("base_mesh"):
        import trimesh
        p = Path(cfg["base_mesh"])
        if not p.is_absolute():
            p = base_dir / p
        tm = trimesh.load(str(p), force="mesh")
        b = tm.bounds
        tm.apply_translation([-(b[0][0] + b[1][0]) / 2, -(b[0][1] + b[1][1]) / 2, -b[0][2]])
        return Manifold(Mesh(vert_properties=np.asarray(tm.vertices, np.float32),
                             tri_verts=np.asarray(tm.faces, np.uint32)))
    return disc_cross_section(cfg["dims"]).revolve(int(cfg["segments"]))


def shape_to_cross_section(g):
    rings = []
    polys = list(g.geoms) if isinstance(g, MultiPolygon) else [g]
    for p in polys:
        if p.is_empty:
            continue
        rings.append(np.asarray(p.exterior.coords)[:-1])
        rings += [np.asarray(h.coords)[:-1] for h in p.interiors]
    return CrossSection.even_odd(rings)


def make_parts(art, cup, cfg, base_dir):
    body = body_manifold(cfg, base_dir)
    depth = float(cfg["depth"])
    if not 0.1 <= depth <= PLATE - 0.6:
        raise SystemExit(f"depth must be between 0.1 and {PLATE - 0.6} mm")
    cutters = []
    if not art.is_empty:
        # Bed-side face: mirror X so it reads correctly when the marker is flipped.
        phys = affinity.scale(art, -1, 1, origin=(0, 0))
        cutters.append(shape_to_cross_section(phys).extrude(depth + 1.0).translate((0, 0, -1.0)))
    if not cup.is_empty:
        # Cup floor (z = PLATE) faces up while printing: no mirroring.
        cutters.append(shape_to_cross_section(cup).extrude(depth + 1.0).translate((0, 0, PLATE - depth)))
    if not cutters:
        return {"body": body}
    cutter = cutters[0] if len(cutters) == 1 else cutters[0] + cutters[1]
    carved = body - cutter
    parts = {"body": carved}
    if cfg["mode"] == "inlay":
        parts["art"] = body ^ cutter        # intersection
    return parts


def mesh_arrays(m: Manifold):
    mesh = m.to_mesh()
    return np.asarray(mesh.vert_properties)[:, :3], np.asarray(mesh.tri_verts)


# ---------------------------------------------------------------------------
# 3MF output (Bambu Studio flavour: one object, one part per colour)
# ---------------------------------------------------------------------------
def _mesh_xml(oid, verts, tris, uid):
    out = io.StringIO()
    out.write(f'  <object id="{oid}" p:UUID="{uid}" type="model">\n   <mesh>\n    <vertices>\n')
    for x, y, z in verts:
        out.write(f'     <vertex x="{x:.5f}" y="{y:.5f}" z="{z:.5f}"/>\n')
    out.write('    </vertices>\n    <triangles>\n')
    for a, b, c in tris:
        out.write(f'     <triangle v1="{a}" v2="{b}" v3="{c}"/>\n')
    out.write('    </triangles>\n   </mesh>\n  </object>\n')
    return out.getvalue()


def print_settings(cfg):
    """Per-object Bambu Studio settings: Arachne walls keep thin strokes and small
    QR modules; ironing smooths the art when it is printed facing up."""
    s = {"wall_generator": "arachne"}
    if cfg.get("cup_used"):
        s["ironing_type"] = "top"
    return s


def write_3mf(path: Path, parts: dict, name: str, cfg: dict):
    ns = ('xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
          'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" '
          'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" '
          'requiredextensions="p"')
    order = [("body", 1, "marker body"), ("art", 2, "marker art")]
    order = [(k, ext, label) for k, ext, label in order if k in parts]
    objs, comps, cfg_parts = [], [], []
    for i, (key, ext, label) in enumerate(order, start=1):
        v, t = mesh_arrays(parts[key])
        objs.append(_mesh_xml(i, v, t, str(uuid.uuid4())))
        comps.append(f'    <component p:path="/3D/Objects/object_1.model" objectid="{i}" '
                     f'p:UUID="{uuid.uuid4()}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n')
        cfg_parts.append(
            f'    <part id="{i}" subtype="normal_part">\n'
            f'      <metadata key="name" value="{label}"/>\n'
            f'      <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>\n'
            f'      <metadata key="extruder" value="{ext}"/>\n'
            f'    </part>\n')
    asm_id = len(order) + 1
    cx, cy = cfg["plate_center"]
    today = _dt.date.today().isoformat()
    esc = (name.replace("&", "&amp;").replace('"', "&quot;")
           .replace("<", "&lt;").replace(">", "&gt;"))

    # Only claim to be a Bambu Studio project when we also carry its settings:
    # a "Bambu" 3MF without project_settings.config crashes Bambu Studio's
    # loader. Without the claim it is imported as a model (per-part filaments
    # kept) and the printer/filament presets currently selected are used.
    app = (' <metadata name="Application">BambuStudio-02.01.01.52</metadata>\n'
           if cfg.get("template") else "")
    model = (f'<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" {ns}>\n'
             + app +
             ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n'
             f' <metadata name="Title">{esc}</metadata>\n'
             f' <metadata name="CreationDate">{today}</metadata>\n'
             f' <metadata name="ModificationDate">{today}</metadata>\n'
             ' <resources>\n'
             f'  <object id="{asm_id}" p:UUID="{uuid.uuid4()}" type="model">\n   <components>\n'
             + "".join(comps) +
             '   </components>\n  </object>\n </resources>\n'
             f' <build p:UUID="{uuid.uuid4()}">\n'
             f'  <item objectid="{asm_id}" p:UUID="{uuid.uuid4()}" '
             f'transform="1 0 0 0 1 0 0 0 1 {cx} {cy} 0" printable="1"/>\n'
             ' </build>\n</model>\n')
    objects = (f'<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" {ns}>\n'
               ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n'
               + "".join(objs) + ' </resources>\n <build/>\n</model>\n')
    settings = ('<?xml version="1.0" encoding="UTF-8"?>\n<config>\n'
                f'  <object id="{asm_id}">\n'
                f'    <metadata key="name" value="{esc}"/>\n'
                '    <metadata key="extruder" value="1"/>\n'
                + "".join(f'    <metadata key="{k}" value="{v}"/>\n' for k, v in print_settings(cfg).items())
                + "".join(cfg_parts) +
                '  </object>\n  <plate>\n'
                '    <metadata key="plater_id" value="1"/>\n'
                '    <metadata key="plater_name" value=""/>\n'
                '    <metadata key="locked" value="false"/>\n'
                '    <model_instance>\n'
                f'      <metadata key="object_id" value="{asm_id}"/>\n'
                '      <metadata key="instance_id" value="0"/>\n'
                '      <metadata key="identify_id" value="100"/>\n'
                '    </model_instance>\n  </plate>\n</config>\n')
    content_types = ('<?xml version="1.0" encoding="UTF-8"?>\n'
                     '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
                     ' <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
                     ' <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n'
                     ' <Default Extension="png" ContentType="image/png"/>\n'
                     ' <Default Extension="config" ContentType="text/xml"/>\n'
                     '</Types>\n')
    rels = ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
            ' <Relationship Target="/3D/3dmodel.model" Id="rel-1" '
            'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
            '</Relationships>\n')
    model_rels = ('<?xml version="1.0" encoding="UTF-8"?>\n'
                  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
                  ' <Relationship Target="/3D/Objects/object_1.model" Id="rel-1" '
                  'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
                  '</Relationships>\n')

    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", content_types)
        z.writestr("_rels/.rels", rels)
        z.writestr("3D/3dmodel.model", model)
        z.writestr("3D/_rels/3dmodel.model.rels", model_rels)
        z.writestr("3D/Objects/object_1.model", objects)
        z.writestr("Metadata/model_settings.config", settings)
        if cfg.get("template"):
            with zipfile.ZipFile(cfg["template"]) as tz:
                try:
                    z.writestr("Metadata/project_settings.config",
                               tz.read("Metadata/project_settings.config"))
                except KeyError:
                    print(f"  ! template {cfg['template']} has no project settings, ignored")


def write_stl(path: Path, m: Manifold):
    v, t = mesh_arrays(m)
    tri = v[t]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-12
    rec = np.zeros(len(t), dtype=[("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
    rec["n"], rec["v"] = n, tri
    with open(path, "wb") as f:
        f.write(b"disc golf marker".ljust(80, b" "))
        f.write(np.uint32(len(t)).tobytes())
        f.write(rec.tobytes())


def write_preview(path: Path, art, cfg, side="face"):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.patches import Circle, PathPatch
    from matplotlib.path import Path as MPath

    body_c, art_c = cfg["colors"][0], cfg["colors"][1]
    if cfg["mode"] == "engrave":
        art_c = _shade(body_c, 0.55)
    fig, ax = plt.subplots(figsize=(5, 5), dpi=150)
    d = cfg["dims"]
    ax.add_patch(Circle((0, 0), d["R"], color=_shade(body_c, 0.8)))
    cup = side == "cup"
    ax.add_patch(Circle((0, 0), d["R"] - d["rim"] if cup else d["face_radius"], color=body_c))
    ax.add_patch(Circle((0, 0), d["cup_safe"] if cup else cfg["safe_radius"],
                        fill=False, ls="--", lw=0.6, ec="#00000055"))
    polys = list(art.geoms) if isinstance(art, MultiPolygon) else [art]
    for p in polys:
        if p.is_empty:
            continue
        verts, codes = [], []
        for ring in [p.exterior, *p.interiors]:
            c = np.asarray(ring.coords)
            verts += c.tolist()
            codes += [MPath.MOVETO] + [MPath.LINETO] * (len(c) - 2) + [MPath.CLOSEPOLY]
        ax.add_patch(PathPatch(MPath(verts, codes), fc=art_c, ec="none"))
    ax.set_xlim(-d["R"] - 2, d["R"] + 2)
    ax.set_ylim(-d["R"] - 2, d["R"] + 2)
    ax.set_aspect("equal")
    ax.axis("off")
    ax.set_title(f"{cfg['mode']} - {'cup' if cup else 'face'} view (as used)", fontsize=8)
    fig.savefig(path, bbox_inches="tight", facecolor="white")
    plt.close(fig)


def _shade(hexc, k):
    h = hexc.lstrip("#")
    r, g, b = (int(h[i:i + 2], 16) for i in (0, 2, 4))
    return "#%02x%02x%02x" % (int(r * k), int(g * k), int(b * k))


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
class _ItemAction(argparse.Action):
    """Keeps --text / --svg / --arc-* in the order they were given."""

    def __call__(self, parser, ns, value, option_string=None):
        lst = getattr(ns, "items", None) or []
        kind = {"--text": "text", "--svg": "svg", "--arc-top": "arc", "--arc-bottom": "arc"}[option_string]
        spec = {"type": kind}
        if kind == "svg":
            spec["file"] = value
        else:
            spec["text"] = value
        if option_string == "--arc-bottom":
            spec["side"] = "bottom"
        lst.append(spec)
        ns.items = lst


def generate(cfg: dict, base_dir: Path, out: Path):
    c = dict(DEFAULTS)
    c.update({k: v for k, v in cfg.items() if k != "item"})
    c["item"] = cfg.get("item", [])
    if c["mode"] not in ("inlay", "engrave"):
        raise SystemExit("mode must be 'inlay' or 'engrave'")
    if c.get("template"):
        t = Path(c["template"])
        c["template"] = str(t if t.is_absolute() else base_dir / t)
    c["dims"] = disc_dims(float(c["diameter"]), float(c["height"]), c["edge"])
    c["side"] = "cup" if c.get("side") == "cup" else "face"
    if c.get("safe_radius") is None:
        c["safe_radius"] = c["dims"]["safe_radius"]
    print(f"Generating {out.name}  ({c['mode']}, depth {c['depth']} mm, "
          f"{c['dims']['R'] * 2:g} x {c['dims']['H']:g} mm, {c['edge']} edge)")
    arts = {}
    for side in ("face", "cup"):
        specs = [s for s in c["item"] if item_side(s, c) == side]
        sc = dict(c, item=specs, on=side,
                  safe_radius=c["dims"]["cup_safe"] if side == "cup" else c["safe_radius"])
        items = layout(build_items(sc, base_dir), sc) if specs else []
        arts[side] = compose(items, sc) if items else Polygon()
        check_printability(arts[side], sc)
    art = arts["face"]
    c["cup_used"] = not arts["cup"].is_empty
    parts = make_parts(art, arts["cup"], c, base_dir)
    out.parent.mkdir(parents=True, exist_ok=True)
    write_3mf(out, parts, out.stem, c)
    print(f"  wrote {out}")
    for k, m in parts.items():
        print(f"    part '{k}': {m.volume() / 1000:.2f} cm3")
    if c["stl"]:
        for k, m in parts.items():
            p = out.with_name(f"{out.stem}_{k}.stl")
            write_stl(p, m)
            print(f"  wrote {p}")
    if c["preview"]:
        for side, a in arts.items():
            if side == "cup" and a.is_empty:
                continue
            p = out.with_suffix(".png") if side == "face" else out.with_name(out.stem + "_cup.png")
            write_preview(p, a, c, side)
            print(f"  wrote {p}")


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Generate custom disc golf marker 3MF files for Bambu Studio.",
        epilog="Items given on the command line are stacked top to bottom in the order given.")
    ap.add_argument("design", nargs="*", help="design .toml or .json file(s)")
    ap.add_argument("--text", action=_ItemAction, help="a line/block of text (use \\n for line breaks)")
    ap.add_argument("--svg", action=_ItemAction, help="an SVG image")
    ap.add_argument("--arc-top", action=_ItemAction, help="text curved along the top edge")
    ap.add_argument("--arc-bottom", action=_ItemAction, help="text curved along the bottom edge")
    ap.add_argument("--mode", choices=["inlay", "engrave"])
    ap.add_argument("--depth", type=float)
    ap.add_argument("--diameter", type=float, help="marker diameter, default 100 mm")
    ap.add_argument("--height", type=float, help="marker height, default 10 mm")
    ap.add_argument("--edge", choices=["bevel", "rounded", "sharp"], help="face edge shape, default bevel")
    ap.add_argument("--side", choices=["face", "cup"], help="art on the flat face (default) or inside the cup")
    ap.add_argument("--font")
    ap.add_argument("--text-height", type=float, default=8.0, help="cap height for --text (mm)")
    ap.add_argument("--svg-width", type=float, default=35.0, help="width for --svg (mm)")
    ap.add_argument("--invert", action="store_true", help="negative image")
    ap.add_argument("--template", help="Bambu Studio .3mf to copy printer/filament settings from")
    ap.add_argument("--stl", action="store_true", help="also write STL files")
    ap.add_argument("--no-preview", action="store_true")
    ap.add_argument("-o", "--output", help="output .3mf (quick mode) or folder (design files)")
    a = ap.parse_args(argv)

    overrides = {}
    for k in ("mode", "depth", "font", "template", "diameter", "height", "edge", "side"):
        if getattr(a, k) is not None:
            overrides[k] = getattr(a, k)
    if a.invert:
        overrides["invert"] = True
    if a.stl:
        overrides["stl"] = True
    if a.no_preview:
        overrides["preview"] = False

    items = getattr(a, "items", None)
    if items:
        for s in items:
            if s["type"] == "text":
                s["height"] = a.text_height
            elif s["type"] == "svg":
                s["width"] = a.svg_width
        cfg = dict(overrides, item=items)
        out = Path(a.output or "marker.3mf")
        if out.suffix.lower() != ".3mf":
            out = out.with_suffix(".3mf")
        generate(cfg, Path.cwd(), out.resolve())
    if a.design:
        for d in a.design:
            dp = Path(d).resolve()
            if dp.suffix.lower() == ".json":
                cfg = json.loads(dp.read_text(encoding="utf-8"))
            else:
                with open(dp, "rb") as f:
                    cfg = tomllib.load(f)
            cfg.update(overrides)
            if a.output and len(a.design) == 1 and a.output.lower().endswith(".3mf"):
                out = Path(a.output).resolve()
            else:
                name = cfg.get("output", dp.stem + ".3mf")
                folder = Path(a.output).resolve() if a.output else dp.parent
                out = Path(name) if Path(name).is_absolute() else folder / name
            generate(cfg, dp.parent, out)
    if not items and not a.design:
        ap.print_help()
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

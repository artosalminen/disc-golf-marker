# Disc golf marker generator

Design your own 3D printable disc golf marker with text, curved text, SVG images
and QR codes. You get a `.3mf` for Bambu Studio (or STL files).

**Web app: <https://slmnn.fi/disc-golf-marker/>**. It runs entirely in your browser;
nothing is uploaded.

![screenshot](docs/screenshot.png)

- **Two colours (inlay):** the art is a separate part on filament 2, set flush into
  the face. The body uses filament 1. Works on any printer that can print two filaments
  (AMS, dual nozzle such as X2D/H2D, or a manual filament change).
- **One colour (engraved):** the art is cut into the face, so it reads without a second colour.
- **Negative:** colours the face and leaves the art in the body colour.
- An original parametric marker shape (default 100 × 10 mm) with a 2 mm face plate and a
  cup inside the rim. The face edge is a 45° **bevel** (default), **rounded** or **sharp**.
  Sharp gives the largest flat face for art (Ø 92 mm instead of 86 mm at 100 mm). All three
  print without supports.
- **Two sides:** each item has a *Side*. On the flat **face**, it prints on the bed and
  takes on the plate's finish; it is mirrored in the file so it reads correctly when you
  flip the marker. **Cup** items go on the floor inside the cup, where they print facing up
  and are ironed. QR codes go in the cup by default, so they scan well even when printed
  on a textured plate. The preview has *Face* and *Cup* tabs.
- The 3MF asks Bambu Studio for **Arachne** walls (and ironing for cup-side art) as
  per-object settings. Everything else comes from your printer and filament presets.

## Using the web app

1. Pick the style and size, then add items: **Text**, **Curved text** (top or bottom edge),
   **SVG image** and **QR code**.
2. Leave *Y* empty to stack items automatically. Anything too big is shrunk to fit.
   Details thinner than 0.4 mm, letters under 4 mm and QR modules smaller than 0.8 mm get a warning.
3. **Download 3MF** and double-click it to open it in Bambu Studio. It loads as one object
   with two parts, *marker body* (filament 1) and *marker art* (filament 2), and uses your
   currently selected printer and filament presets.
4. **Copy share link** puts the whole design in the link (after `#s=`, compressed),
   the same way as [vehicle-tco](https://slmnn.fi/vehicle-tco/). The part after `#` is never
   sent to the server. Opening a shared link shows that design without overwriting yours
   until you change something.
5. The site remembers your last design in this browser's local storage.
6. **Save design** stores a `.json` file. It includes embedded SVGs and opens again in the
   web app or in the Python tool below.

### "Open in Bambu Studio"

The button opens the design you're editing straight in Bambu Studio, using the same link
format as MakerWorld: `bambustudio://open?file=<url-encoded https URL of a .3mf>` (on macOS:
`bambustudioopen://<url>`). Bambu Studio downloads the file itself, so the page first
uploads the 3MF to temporary storage. The service in [`server/`](server/) runs on Vercel
and stores the file in Vercel Blob under a random name. Files are deleted after about a day.
The first time, Bambu Studio asks you to confirm files from this site, because only
MakerWorld's own servers are on its trusted list. Nothing else is uploaded. The service
accepts files up to 3 MB, at most 500 a day, and 10 a minute per IP (a Vercel Firewall rule). Set
`UPLOAD_URL` in [`web/js/config.js`](web/js/config.js) to `''` to turn the button off.

### Usage statistics

The page counts visits and button clicks (Download 3MF/STL, Open in Bambu Studio, share
links) with [GoatCounter](https://www.goatcounter.com/): no cookies, no personal data, so no
consent banner is needed. Events carry only the style and the kinds of items used, such as
`inlay bevel | arc@face qr@cup`, never the text or images. Share-link designs live in the
`#` part of the address, which is never sent anywhere.

## Printing tips

- The default depth of 0.8 mm gives four art layers at 0.2 mm, so the art colour is fully
  opaque. For white or other light art on a dark body, try 1.0 mm.
- Face-side art copies the plate surface. A textured plate scatters light and can stop
  phones from reading QR codes, so print those on a smooth plate, or use cup-side art.
- PETG can stick too well to smooth PEI. Use glue stick as a release layer.
- Dry PETG (65 °C, 6–8 h) first: wet filament strings and blobs between letters and
  QR modules.
- For fine detail, 0.12–0.16 mm layers and slower top/bottom surfaces (30–50 mm/s) help.
  The file already sets Arachne walls so thin strokes don't drop out.
- QR codes need contrast. Use dark art on a light body, or tick *Negative* on the QR item
  when the art colour is lighter. Scan the on-screen preview before printing.
- SVG: dark shapes become the art and white shapes cut it away, so logos with a white
  background work as-is. Convert text to paths first (Inkscape: *Path → Object to Path*).
  Gradients, bitmaps and masks are ignored.

## Command-line generator (Python)

The same generator as a script, for batches and automation. It supports text, curved text
and SVG items. QR codes are web only: the Python tool skips QR items in saved designs.

```
pip install -r requirements.txt
python marker_gen.py --text "slmnn.fi" --svg logo.svg --arc-bottom "slmnn.fi/disc-golf-marker" -o marker.3mf
python marker_gen.py examples/example.toml          # full layout, see the comments in the file
python marker_gen.py designs/*.json -o out/         # designs saved from the web app
```

Options: `--mode inlay|engrave`, `--depth`, `--diameter`, `--height`, `--edge bevel|rounded|sharp`, `--side face|cup` (default side; per item `on = "cup"`), `--font`
(a bundled font name such as `"Anton"`, a system font, or a `.ttf` path), `--invert`,
`--stl`, and `--template project.3mf`. The template option copies the printer and
filament settings from a Bambu Studio project you saved, such as your printer with two
PETG spools. Every run also writes a PNG preview.

## Repository layout

| Path | What |
|---|---|
| `web/` | The static site (published to GitHub Pages by `.github/workflows/pages.yml`) |
| `web/js/core/` | Generator: disc shape, text/curved text/QR/SVG shapes, layout, 3MF/STL export |
| `web/vendor/`, `web/fonts/` | Third-party libraries and open-licence fonts, see [`web/vendor/README.md`](web/vendor/README.md) |
| `marker_gen.py`, `svg_shapes.py` | Python generator (shares the disc shape and layout rules with `web/js/core`) |
| `examples/` | Example TOML design and SVG |
| `server/` | Vercel upload service for "Open in Bambu Studio" (deploy with the Vercel CLI from that folder) |
| `tools/core-test.mjs` | Headless Node check of the web generator: `node tools/core-test.mjs out.3mf` |

To run the site locally: `python -m http.server -d web 8000`, then open <http://localhost:8000>.

## Licence

MIT (see `LICENSE`). Bundled libraries and fonts keep their own licences.

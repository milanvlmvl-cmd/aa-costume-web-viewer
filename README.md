# AA Costume Web Viewer & Live GIMP Retexture Studio

A zero-install, static web app that parses raw ArcheAge **`.chr`**, **`.mtl`**, and **`.dds`** files directly in the browser (no pre-conversion required), renders them in WebGL2 with Three.js, exports PNGs & CryEngine DDS files, and **live-reloads textures whenever you press `Ctrl+E` in GIMP** (in Chrome / Edge / Brave).

---

## Features
- **Zero Pre-Conversion:** Reads raw CryEngine `0x745` `.chr` meshes, XML `.mtl` materials, and `DXT1`/`DXT5` `.dds` textures directly in pure JavaScript.
- **212-Costume Donor Catalog:** Search by name or `sk_*` code and pick any race/gender variant (`nu_f`, `nu_m`, `el_f`, `ha_f`, `fe_f`, `dw_f`, `wa_f`, etc.).
- **Drag-and-Drop Local Mode:** Drop any raw `.chr` + `.mtl` + `.dds` files straight onto the browser window — works offline with no asset server.
- **Live GIMP Retexture Loop (Chrome / Edge / Brave):**
  1. Click **Export & Live-Watch (GIMP)** on any texture card and save the `.png`.
  2. Open that `.png` in GIMP (or Photoshop / Krita).
  3. Every time you press **`Ctrl+E`** (*Overwrite*) in GIMP, the 3D preview updates automatically!
  4. Click **Save DDS** to encode a game-ready CryEngine `.dds` (`DXT1` + mip chain + `FYRC` + `CExtCEnd`) right in the browser.

---

## Hosting Architecture (\$0/month)

1. **Web App (this repo):** Hosted for free on **GitHub Pages** (auto-deployed via `.github/workflows/pages.yml`) or **Cloudflare Pages** (`wrangler.toml`).
2. **Raw 3.5 Costume Assets (`game/` folder, ~3.5 GB):** Hosted on **Cloudflare R2** (10 GB free storage, **\$0 egress/bandwidth**):
   - Create a Cloudflare R2 bucket (e.g., `aa-costumes`) and enable **Public Development URL** (or a custom domain).
   - Add a **CORS Policy** on the R2 bucket:
     ```json
     [
       {
         "AllowedOrigins": ["*"],
         "AllowedMethods": ["GET", "HEAD"],
         "AllowedHeaders": ["*"],
         "MaxAgeSeconds": 86400
       }
     ]
     ```
   - Upload your extracted `refs/aac35/game` folder using `scripts/upload_to_r2.py` (or `rclone copy`).
   - Put your R2 public URL into `config.js` (`DEFAULT_ASSET_BASE_URL = "https://pub-xxxx.r2.dev"`) and push — or paste it anytime via the **Asset URL…** button in the top toolbar!

---

## Local Testing
```bash
# Serve the web app locally:
python3 -m http.server 8080
# Open http://localhost:8080 in Chrome/Edge
```
To test the Donor Catalog locally against your extracted `refs/aac35/game` folder, symlink `game/` inside this directory (already in `.gitignore`) or pass `?assets=http://localhost:8081`.

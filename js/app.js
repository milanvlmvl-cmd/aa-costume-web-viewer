/**
 * Main controller for the AA Costume Web Viewer & Live GIMP Retexture Studio.
 * Reads raw ArcheAge .chr, .mtl, and .dds files directly in the browser (zero pre-conversion).
 */

import { DEFAULT_ASSET_BASE_URL } from "../config.js";
import { parseChr } from "./chrParser.js";
import { parseMtl, normalizeGamePath } from "./mtlParser.js";
import { decodeDds, decodeImageBlob, encodeCryDds, rgbaToPngBlob } from "./ddsCodec.js";
import { CostumeViewport } from "./viewport.js";
import { WebTextureWatcher, supportsFileSystemAccess } from "./liveWatcher.js";

const RACE_FOLDERS = {
  nu: "nuian",
  el: "elf",
  ha: "hariharan",
  fe: "ferre",
  dw: "dwarf",
  wa: "warborn",
};
const GENDER_FOLDERS = { f: "female", m: "male" };

const $ = (id) => document.getElementById(id);

class App {
  constructor() {
    this.viewport = new CostumeViewport($("viewport-container"));
    this.watcher = new WebTextureWatcher(
      (texKey, file) => this.onWatchedFileSaved(texKey, file),
      (_texKey, err) => this.setStatus(`Live watch warning: ${err.message} (click 'Watch Local File…' to re-link)`)
    );
    this.donors = [];
    this.selectedDonor = null;
    this.preferredVariant = "nu_f";
    this.currentModel = null;
    this.pendingOverrideKey = null;

    this.assetBaseUrl = this._resolveInitialAssetBase();

    this._bindUI();
    this._loadDonors();
  }

  _resolveInitialAssetBase() {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("assets");
    if (fromQuery !== null) {
      return fromQuery.replace(/\/+$/, "");
    }
    const saved = localStorage.getItem("aa_viewer_asset_base");
    if (saved !== null) {
      return saved.replace(/\/+$/, "");
    }
    return (DEFAULT_ASSET_BASE_URL || "").replace(/\/+$/, "");
  }

  _assetUrl(relGamePath) {
    const clean = relGamePath.replace(/^\/+/, "");
    return this.assetBaseUrl ? `${this.assetBaseUrl}/${clean}` : `./${clean}`;
  }

  setStatus(msg) {
    $("status-bar").textContent = msg;
  }

  _bindUI() {
    const liveHint = $("live-support-hint");
    if (supportsFileSystemAccess()) {
      liveHint.textContent = "Live GIMP Reload Ready: click 'Export & Watch PNG', open in GIMP, press Ctrl+E!";
    } else {
      liveHint.textContent = "Firefox/Safari: export PNG, edit in GIMP, then drag-and-drop PNG back onto the texture card.";
    }

    // Left tabs
    document.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-tab]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const target = btn.dataset.tab;
        $("tab-donors").classList.toggle("active", target === "donors");
        $("tab-local").classList.toggle("active", target === "local");
      });
    });

    // Right tabs
    document.querySelectorAll("[data-rtab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-rtab]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const target = btn.dataset.rtab;
        $("rtab-textures").classList.toggle("active", target === "textures");
        $("rtab-materials").classList.toggle("active", target === "materials");
      });
    });

    // Toolbar actions
    $("btn-open-local").addEventListener("click", () => $("hidden-file-input").click());
    $("btn-pick-folder").addEventListener("click", () => $("hidden-file-input").click());
    $("hidden-file-input").addEventListener("change", (e) => {
      if (e.target.files?.length) {
        this.loadLocalFiles(Array.from(e.target.files));
        e.target.value = "";
      }
    });

    $("hidden-tex-override").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (file && this.pendingOverrideKey) {
        await this.applyTextureFile(this.pendingOverrideKey, file, false);
      }
      this.pendingOverrideKey = null;
      e.target.value = "";
    });

    $("btn-export-all").addEventListener("click", () => this.exportAllTextures());
    $("btn-reset-cam").addEventListener("click", () => this.viewport.frameModel(this.currentModel));

    $("btn-wireframe").addEventListener("click", (e) => {
      const active = e.target.classList.toggle("active");
      this.viewport.setWireframe(active);
    });

    $("btn-grid").addEventListener("click", (e) => {
      const active = e.target.classList.toggle("active");
      this.viewport.setShowGrid(active);
    });

    $("btn-bg").addEventListener("click", (e) => {
      const name = this.viewport.cycleBackground();
      e.target.textContent = `BG: ${name}`;
    });

    $("select-shading").addEventListener("change", (e) => {
      this.viewport.setShadingMode(Number(e.target.value));
    });

    $("slider-light").addEventListener("input", (e) => {
      this.viewport.setLightAzimuth(Number(e.target.value));
    });

    $("btn-asset-url").addEventListener("click", () => {
      const entered = window.prompt(
        "Enter the base URL where your raw 3.5 'game/' folder is hosted (e.g. Cloudflare R2 public URL https://pub-xxxx.r2.dev).\nLeave empty for same-origin / local files:",
        this.assetBaseUrl
      );
      if (entered !== null) {
        this.assetBaseUrl = entered.trim().replace(/\/+$/, "");
        localStorage.setItem("aa_viewer_asset_base", this.assetBaseUrl);
        this.setStatus(
          this.assetBaseUrl
            ? `Asset URL set to: ${this.assetBaseUrl}`
            : "Asset URL cleared (using same-origin / local files)"
        );
      }
    });

    // Donor search & load
    $("donor-search").addEventListener("input", (e) => this._renderDonorList(e.target.value));
    $("variant-select").addEventListener("change", (e) => {
      if (e.target.value) this.preferredVariant = e.target.value;
    });
    $("btn-load-donor").addEventListener("click", () => this.loadSelectedDonor());

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
      if (e.key === "r" || e.key === "R") {
        this.viewport.frameModel(this.currentModel);
      } else if (e.key === "w" || e.key === "W") {
        $("btn-wireframe").click();
      }
    });

    // Global drag & drop onto window / drop zone
    const dropZone = $("drop-zone");
    ["dragenter", "dragover"].forEach((ev) => {
      window.addEventListener(ev, (e) => {
        e.preventDefault();
        dropZone.classList.add("dragover");
      });
    });
    ["dragleave", "drop"].forEach((ev) => {
      window.addEventListener(ev, (e) => {
        e.preventDefault();
        dropZone.classList.remove("dragover");
      });
    });
    window.addEventListener("drop", (e) => {
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length) {
        this.loadLocalFiles(files);
      }
    });
  }

  async _loadDonors() {
    try {
      const res = await fetch("./donors.json");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      this.donors = Array.isArray(data) ? data : data.donors || [];
      this._renderDonorList("");
      this.setStatus(`Loaded Donor Catalog (${this.donors.length} costumes)`);
    } catch (err) {
      this.setStatus(`Donor catalog unavailable (${err.message}). You can still drag-and-drop local .chr/.mtl/.dds files.`);
    }
  }

  _renderDonorList(filterText) {
    const q = filterText.trim().toLowerCase();
    const list = $("donor-list");
    list.innerHTML = "";
    const filtered = this.donors.filter((d) => {
      if (!q) return true;
      return (d.code || "").toLowerCase().includes(q) || (d.display_name || "").toLowerCase().includes(q);
    });

    filtered.forEach((rec, idx) => {
      const el = document.createElement("div");
      el.className = "list-item";
      const label = rec.display_name && rec.display_name !== rec.code ? `${rec.display_name} (${rec.code})` : rec.code;
      el.textContent = label;
      el.title = rec.code;
      el.addEventListener("click", () => this._selectDonor(rec, el));
      el.addEventListener("dblclick", () => {
        this._selectDonor(rec, el);
        this.loadSelectedDonor();
      });
      list.appendChild(el);
      if (idx === 0 && !this.selectedDonor) {
        this._selectDonor(rec, el);
      }
    });
  }

  _selectDonor(rec, itemEl) {
    this.selectedDonor = rec;
    document.querySelectorAll("#donor-list .list-item").forEach((n) => n.classList.remove("selected"));
    itemEl.classList.add("selected");
    const sel = $("variant-select");
    sel.innerHTML = "";
    const raw = rec.variants || ["nu_f", "nu_m"];
    // Put nu_f first in the list, keeping all other variants available
    const variants = raw.includes("nu_f") ? ["nu_f", ...raw.filter((v) => v !== "nu_f")] : [...raw];
    variants.forEach((v) => {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      sel.appendChild(opt);
    });
    if (variants.includes(this.preferredVariant)) {
      sel.value = this.preferredVariant;
    } else if (variants.includes("nu_f")) {
      sel.value = "nu_f";
    } else if (variants.includes("nu_m")) {
      sel.value = "nu_m";
    }
  }

  async loadSelectedDonor() {
    if (!this.selectedDonor) return;
    const code = this.selectedDonor.code;
    const variant = $("variant-select").value;
    if (!code || !variant) return;

    const [race, gender] = variant.split("_");
    const rFolder = RACE_FOLDERS[race];
    const gFolder = GENDER_FOLDERS[gender];
    const baseDir = `game/objects/characters/${rFolder}/${gFolder}/costume/${variant}_${code}`;
    const chrRel = `${baseDir}/${variant}_${code}.chr`;
    const mtlRel = `${baseDir}/${variant}_${code}.mtl`;

    this.setStatus(`Downloading ${variant}_${code}.chr & .mtl…`);
    try {
      const chrRes = await fetch(this._assetUrl(chrRel));
      if (!chrRes.ok) {
        throw new Error(
          `Could not fetch ${this._assetUrl(chrRel)} (HTTP ${chrRes.status}). ` +
          `Configure your R2/CDN URL via 'Asset URL…' or drop local .chr/.mtl/.dds files.`
        );
      }
      const chrBuf = await chrRes.arrayBuffer();

      let mtlText = null;
      const mtlRes = await fetch(this._assetUrl(mtlRel));
      if (mtlRes.ok) {
        mtlText = await mtlRes.text();
      }

      await this._assembleAndShowModel({
        name: `${variant}_${code}`,
        chrBuf,
        mtlText,
        fetchTexture: async (texInfo) => {
          // 1. Exact game/ path from .mtl
          const candidates = [this._assetUrl(texInfo.normalizedPath)];
          // 2. Fallback inside costume folder
          const sibling = this._assetUrl(`${baseDir}/${texInfo.fileName.toLowerCase()}`);
          if (!candidates.includes(sibling)) candidates.push(sibling);

          for (const url of candidates) {
            try {
              const r = await fetch(url);
              if (r.ok) {
                const buf = await r.arrayBuffer();
                return decodeDds(buf);
              }
            } catch {
              // try next candidate
            }
          }
          return null;
        },
      });
    } catch (err) {
      this.setStatus(`Load failed: ${err.message}`);
      alert(err.message);
    }
  }

  async loadLocalFiles(files) {
    const chrFile = files.find((f) => /\.(chr|cgf|skin)$/i.test(f.name));
    if (!chrFile) {
      // Maybe the user dropped a single PNG/DDS to override the main diffuse of the currently loaded model
      if (this.currentModel && files.length === 1 && /\.(png|dds|jpg|jpeg|webp)$/i.test(files[0].name)) {
        const firstDiffuse = Array.from(this.currentModel.textures.values()).find(
          (t) => t.mapKind.toLowerCase() === "diffuse" && !t.displayName.toLowerCase().includes("nude")
        );
        if (firstDiffuse) {
          await this.applyTextureFile(firstDiffuse.key, files[0], false);
          return;
        }
      }
      this.setStatus("Drop a .chr file (along with its .mtl and .dds textures) to preview a model.");
      return;
    }

    const mtlFile = files.find((f) => f.name.toLowerCase().endsWith(".mtl")) || null;
    const byName = new Map();
    for (const f of files) {
      byName.set(f.name.toLowerCase(), f);
    }

    $("local-file-summary").textContent = `Loaded ${files.length} local file(s): ${chrFile.name}`;
    this.setStatus(`Parsing ${chrFile.name}…`);

    try {
      const chrBuf = await chrFile.arrayBuffer();
      const mtlText = mtlFile ? await mtlFile.text() : null;

      await this._assembleAndShowModel({
        name: chrFile.name.replace(/\.[^.]+$/, ""),
        chrBuf,
        mtlText,
        fetchTexture: async (texInfo) => {
          const local = byName.get(texInfo.fileName.toLowerCase());
          if (local) {
            return decodeImageBlob(local, local.name);
          }
          // Fallback: try fetching from configured remote Asset URL (handy for nude skins!)
          if (this.assetBaseUrl) {
            try {
              const r = await fetch(this._assetUrl(texInfo.normalizedPath));
              if (r.ok) return decodeDds(await r.arrayBuffer());
            } catch {
              // ignore
            }
          }
          return null;
        },
      });
    } catch (err) {
      this.setStatus(`Failed to parse ${chrFile.name}: ${err.message}`);
      alert(`Failed to parse ${chrFile.name}:\n${err.message}`);
    }
  }

  async _assembleAndShowModel({ name, chrBuf, mtlText, fetchTexture }) {
    this.watcher.clear();
    const mesh = parseChr(chrBuf);
    const materials = mtlText ? parseMtl(mtlText) : [];

    let maxMatId = -1;
    for (const s of mesh.subsets) {
      if (s.matId > maxMatId) maxMatId = s.matId;
    }
    while (materials.length <= maxMatId) {
      const idx = materials.length;
      materials.push({
        index: idx,
        name: `Material_${idx}`,
        shader: "Illum",
        isCut: false,
        isSkin: false,
        visible: true,
        splitSpecular: false,
        diffuseColor: [1, 1, 1],
        specularColor: [1, 1, 1],
        specularLevel: 1,
        shininess: 32,
        alphaTest: 0,
        textures: [],
        diffuseKey: null,
        normalKey: null,
        specularKey: null,
      });
    }

    // Deduplicate textures and fetch/decode them in parallel
    const textures = new Map();
    const tasks = [];

    for (const mat of materials) {
      for (const t of mat.textures) {
        const key = t.normalizedPath;
        if (!textures.has(key)) {
          const asset = {
            key,
            displayName: t.fileName,
            mapKind: t.map,
            rgba: null,
            origRgba: null,
            width: 0,
            height: 0,
            origWidth: 0,
            origHeight: 0,
            overrideName: null,
          };
          textures.set(key, asset);
          tasks.push(
            (async () => {
              const decoded = await fetchTexture(t);
              if (decoded) {
                asset.rgba = decoded.rgba;
                asset.origRgba = new Uint8ClampedArray(decoded.rgba);
                asset.width = decoded.width;
                asset.height = decoded.height;
                asset.origWidth = decoded.width;
                asset.origHeight = decoded.height;
              }
            })()
          );
        }

        if (t.mapLow === "diffuse") mat.diffuseKey = key;
        else if (t.mapLow === "normalmap" || t.mapLow === "bumpmap") mat.normalKey = key;
        else if (t.mapLow === "specular") mat.specularKey = key;
      }
    }

    this.setStatus(`Decoding ${tasks.length} texture(s) for ${name}…`);
    await Promise.all(tasks);

    this.currentModel = {
      name,
      ...mesh,
      materials,
      textures,
    };

    $("viewport-overlay").classList.add("hidden");
    $("btn-export-all").disabled = false;
    this.viewport.setModel(this.currentModel);
    this._renderInspector();

    const loadedTexCount = Array.from(textures.values()).filter((t) => t.rgba).length;
    this.setStatus(
      `Loaded ${name} • ${mesh.numVerts.toLocaleString()} verts, ${(mesh.numIndices / 3).toLocaleString()} tris, ` +
      `${materials.length} materials, ${loadedTexCount}/${textures.size} textures`
    );
  }

  _renderInspector() {
    const texList = $("textures-list");
    const matList = $("materials-list");
    texList.innerHTML = "";
    matList.innerHTML = "";

    const m = this.currentModel;
    if (!m) return;

    if (m.textures.size === 0) {
      texList.innerHTML = `<div class="empty-msg">No textures referenced in .mtl</div>`;
    } else {
      for (const asset of m.textures.values()) {
        texList.appendChild(this._createTextureCard(asset));
      }
    }

    for (const mat of m.materials) {
      const label = document.createElement("label");
      label.className = "mat-row";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = mat.visible;
      cb.addEventListener("change", () => {
        mat.visible = cb.checked;
        this.viewport.setMaterialVisible(mat.index, cb.checked);
      });
      label.appendChild(cb);
      label.appendChild(document.createTextNode(`[${mat.index}] ${mat.name} (${mat.shader})`));
      matList.appendChild(label);
    }
  }

  _createTextureCard(asset) {
    const card = document.createElement("div");
    card.className = "tex-card";
    card.dataset.key = asset.key;

    const top = document.createElement("div");
    top.className = "tex-top";

    const thumb = document.createElement("canvas");
    thumb.className = "tex-thumb";
    thumb.width = 64;
    thumb.height = 64;
    this._drawThumb(thumb, asset);
    top.appendChild(thumb);

    const info = document.createElement("div");
    info.className = "tex-info";

    const nameEl = document.createElement("div");
    nameEl.className = "tex-name";
    nameEl.textContent = asset.displayName;
    info.appendChild(nameEl);

    const metaEl = document.createElement("div");
    metaEl.className = "tex-meta";
    metaEl.textContent = `${asset.mapKind} • ${asset.rgba ? `${asset.width}×${asset.height}` : "missing"}`;
    info.appendChild(metaEl);

    const statusEl = document.createElement("div");
    statusEl.className = "tex-status";
    const watched = this.watcher.getWatchedName(asset.key);
    if (watched) {
      statusEl.classList.add("live");
      statusEl.textContent = `● LIVE: ${watched}`;
    } else if (asset.overrideName) {
      statusEl.classList.add("live");
      statusEl.textContent = `Loaded: ${asset.overrideName}`;
    } else if (!asset.rgba) {
      statusEl.classList.add("missing");
      statusEl.textContent = "Texture not found";
    } else {
      statusEl.textContent = "Original game texture";
    }
    info.appendChild(statusEl);
    top.appendChild(info);
    card.appendChild(top);

    const row1 = document.createElement("div");
    row1.className = "tex-actions";

    const btnWatch = document.createElement("button");
    btnWatch.className = "btn btn-primary";
    btnWatch.textContent = supportsFileSystemAccess() ? "Export & Live-Watch (GIMP)" : "Export PNG";
    btnWatch.disabled = !asset.rgba;
    btnWatch.addEventListener("click", () => this.exportAndWatchTexture(asset));
    row1.appendChild(btnWatch);

    if (supportsFileSystemAccess()) {
      const btnPng = document.createElement("button");
      btnPng.className = "btn";
      btnPng.textContent = "Download PNG";
      btnPng.disabled = !asset.rgba;
      btnPng.addEventListener("click", () => this.downloadPng(asset));
      row1.appendChild(btnPng);
    }
    card.appendChild(row1);

    const row2 = document.createElement("div");
    row2.className = "tex-actions";

    const btnLoad = document.createElement("button");
    btnLoad.className = "btn";
    btnLoad.textContent = supportsFileSystemAccess() ? "Watch Local File…" : "Load PNG/DDS…";
    btnLoad.addEventListener("click", () => this.pickTextureOverride(asset));
    row2.appendChild(btnLoad);

    if (watched) {
      const btnReload = document.createElement("button");
      btnReload.className = "btn";
      btnReload.textContent = "↻ Reload";
      btnReload.title = "Force re-read watched file now";
      btnReload.addEventListener("click", () => this.watcher.forceReload(asset.key));
      row2.appendChild(btnReload);
    }

    const btnDds = document.createElement("button");
    btnDds.className = "btn";
    btnDds.textContent = "Save DDS";
    btnDds.disabled = !asset.rgba;
    btnDds.addEventListener("click", () => this.downloadCryDds(asset));
    row2.appendChild(btnDds);

    const btnReset = document.createElement("button");
    btnReset.className = "btn";
    btnReset.textContent = "Reset";
    btnReset.disabled = !asset.overrideName && !watched;
    btnReset.addEventListener("click", () => this.resetTexture(asset));
    row2.appendChild(btnReset);

    card.appendChild(row2);

    // Allow dropping an edited PNG/DDS directly onto this texture card!
    card.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.stopPropagation();
      card.style.borderColor = "#2563eb";
    });
    card.addEventListener("dragleave", () => {
      card.style.borderColor = "";
    });
    card.addEventListener("drop", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      card.style.borderColor = "";
      const f = e.dataTransfer?.files?.[0];
      if (f) {
        await this.applyTextureFile(asset.key, f, false);
      }
    });

    return card;
  }

  _drawThumb(canvas, asset) {
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#14171d";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!asset.rgba) return;
    const tmp = document.createElement("canvas");
    tmp.width = asset.width;
    tmp.height = asset.height;
    tmp.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(asset.rgba), asset.width, asset.height), 0, 0);
    ctx.drawImage(tmp, 0, 0, canvas.width, canvas.height);
  }

  async exportAndWatchTexture(asset) {
    if (!asset.rgba) return;
    const pngName = asset.displayName.replace(/\.[^.]+$/, "") + ".png";
    const blob = await rgbaToPngBlob(asset.rgba, asset.width, asset.height);

    if (!supportsFileSystemAccess()) {
      this._triggerDownload(blob, pngName);
      this.setStatus(`Exported ${pngName}. Edit in GIMP, then drag-and-drop it onto the texture card to update.`);
      return;
    }

    try {
      const res = await this.watcher.exportAndWatch(asset.key, pngName, blob);
      if (res.supported) {
        asset.overrideName = res.fileName;
        this._renderInspector();
        this.setStatus(
          `Exported & LIVE-watching ${res.fileName} — open it in GIMP and press Ctrl+E (Overwrite) to see instant updates!`
        );
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        this.setStatus(`Export failed: ${err.message}`);
      }
    }
  }

  async downloadPng(asset) {
    if (!asset.rgba) return;
    const pngName = asset.displayName.replace(/\.[^.]+$/, "") + ".png";
    const blob = await rgbaToPngBlob(asset.rgba, asset.width, asset.height);
    this._triggerDownload(blob, pngName);
    this.setStatus(`Downloaded ${pngName}`);
  }

  async exportAllTextures() {
    if (!this.currentModel) return;
    let n = 0;
    for (const asset of this.currentModel.textures.values()) {
      if (!asset.rgba) continue;
      await this.downloadPng(asset);
      n++;
    }
    this.setStatus(`Exported ${n} PNG texture(s)`);
  }

  async downloadCryDds(asset) {
    if (!asset.rgba) return;
    this.setStatus(`Encoding CryEngine DDS for ${asset.displayName}…`);
    await new Promise((r) => setTimeout(r, 15)); // let status paint
    const ddsBytes = encodeCryDds(asset.rgba, asset.width, asset.height, asset.mapKind);
    const ddsName = asset.displayName.replace(/\.[^.]+$/, "") + ".dds";
    this._triggerDownload(new Blob([ddsBytes], { type: "application/octet-stream" }), ddsName);
    this.setStatus(`Saved CryEngine DDS: ${ddsName} (${(ddsBytes.byteLength / 1024).toFixed(0)} KB)`);
  }

  async pickTextureOverride(asset) {
    if (supportsFileSystemAccess()) {
      try {
        const file = await this.watcher.pickAndWatch(asset.key);
        if (file) {
          await this.applyTextureFile(asset.key, file, true);
        }
      } catch (err) {
        if (err.name !== "AbortError") this.setStatus(`Pick failed: ${err.message}`);
      }
    } else {
      this.pendingOverrideKey = asset.key;
      $("hidden-tex-override").click();
    }
  }

  async onWatchedFileSaved(texKey, file) {
    await this.applyTextureFile(texKey, file, true);
  }

  async applyTextureFile(texKey, file, isLive) {
    if (!this.currentModel || !this.currentModel.textures.has(texKey)) return;
    const asset = this.currentModel.textures.get(texKey);
    try {
      const decoded = await decodeImageBlob(file, file.name);
      asset.rgba = decoded.rgba;
      asset.width = decoded.width;
      asset.height = decoded.height;
      asset.overrideName = file.name;
      this.viewport.updateTexture(texKey, decoded.rgba, decoded.width, decoded.height);
      this._renderInspector();
      const ts = new Date().toLocaleTimeString();
      this.setStatus(
        `[${ts}] ${isLive ? "Live-reloaded" : "Loaded"} ${file.name} (${decoded.width}×${decoded.height})`
      );
    } catch (err) {
      this.setStatus(`Waiting for valid image on ${file.name}: ${err.message}`);
    }
  }

  resetTexture(asset) {
    this.watcher.unwatch(asset.key);
    asset.overrideName = null;
    if (asset.origRgba) {
      asset.rgba = new Uint8ClampedArray(asset.origRgba);
      asset.width = asset.origWidth;
      asset.height = asset.origHeight;
      this.viewport.updateTexture(asset.key, asset.rgba, asset.width, asset.height);
    }
    this._renderInspector();
    this.setStatus(`Reset ${asset.displayName} to original game texture`);
  }

  _triggerDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}

const ACCESS_HASH = "595806e08cc49bb2181dbf2b365328c0f92b3b85a688d890059c3613ca35e6da";
const ACCESS_STORAGE_KEY = "aa_viewer_unlocked_v1";

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function bootWithAccessGate() {
  const unlock = () => {
    document.body.classList.remove("locked");
    new App();
  };

  if (localStorage.getItem(ACCESS_STORAGE_KEY) === ACCESS_HASH) {
    unlock();
    return;
  }

  const form = $("access-form");
  const input = $("access-input");
  const errEl = $("access-error");

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errEl.textContent = "";
    const entered = input.value.trim();
    try {
      const h = await sha256Hex(entered);
      if (h === ACCESS_HASH) {
        localStorage.setItem(ACCESS_STORAGE_KEY, ACCESS_HASH);
        unlock();
      } else {
        errEl.textContent = "Incorrect keyphrase.";
        input.select();
      }
    } catch {
      errEl.textContent = "Browser crypto unavailable (use HTTPS or localhost).";
    }
  });
}

bootWithAccessGate();

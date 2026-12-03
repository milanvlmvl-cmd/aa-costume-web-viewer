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
import { createZip } from "./zipCodec.js";
import {
  drawUvLayoutToCanvas,
  getMaterialUvResolution,
  renderUvMapPngBlob,
  renderAllUvMaps,
  sanitizeFilePart,
} from "./uvExporter.js";
import {
  exportModelToObj,
  parseObjToModelData,
  exportModelToGlb,
  parseGlbToModelData,
} from "./meshCodec.js";
import { exportBundleZip, inspectBundleZip } from "./bundleCodec.js";

const CRY_MTL_RE = /<Material\b|<SubMaterials\b/i;
const utf8Decoder = new TextDecoder("utf-8");

function sliceBuffer(u8) {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

function parseWavefrontMtlText(mtlText) {
  const map = new Map(); // lowerMatName -> { diffuse, normal, specular }
  let current = null;
  for (const rawLine of mtlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sp = line.search(/\s/);
    const cmd = (sp < 0 ? line : line.slice(0, sp)).toLowerCase();
    const rest = sp < 0 ? "" : line.slice(sp + 1).trim();
    if (cmd === "newmtl") {
      current = { name: rest, diffuse: null, normal: null, specular: null };
      map.set(rest.toLowerCase(), current);
    } else if (current && (cmd === "map_kd" || cmd === "map_bump" || cmd === "bump" || cmd === "map_ks")) {
      const filePart = rest.split(/\s+/).pop()?.replace(/\\/g, "/").split("/").pop();
      if (!filePart) continue;
      if (cmd === "map_kd") current.diffuse = filePart;
      else if (cmd === "map_bump" || cmd === "bump") current.normal = filePart;
      else if (cmd === "map_ks") current.specular = filePart;
    }
  }
  return map;
}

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
        $("rtab-mesh-uv").classList.toggle("active", target === "mesh-uv");
        $("rtab-materials").classList.toggle("active", target === "materials");
        if (target === "mesh-uv") {
          this.renderUvPreview();
        }
      });
    });

    // Toolbar & bundle/mesh actions
    $("btn-open-local").addEventListener("click", () => $("hidden-file-input").click());
    $("btn-pick-folder").addEventListener("click", () => $("hidden-file-input").click());
    $("hidden-file-input").addEventListener("change", (e) => {
      if (e.target.files?.length) {
        this.loadLocalFiles(Array.from(e.target.files));
        e.target.value = "";
      }
    });

    $("btn-upload-bundle").addEventListener("click", () => $("hidden-bundle-input").click());
    $("btn-panel-upload-bundle").addEventListener("click", () => $("hidden-bundle-input").click());
    $("hidden-bundle-input").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (file) {
        await this.loadBundleZip(file);
      }
      e.target.value = "";
    });

    $("btn-export-bundle").addEventListener("click", () => this.exportBundle());
    $("btn-panel-export-bundle").addEventListener("click", () => this.exportBundle());

    $("btn-export-obj").addEventListener("click", () => this.exportObjMesh());
    $("btn-export-glb").addEventListener("click", () => this.exportGlbMesh());
    $("btn-export-chr").addEventListener("click", () => this.exportRawChr());
    $("btn-upload-mesh").addEventListener("click", () => $("hidden-mesh-input").click());
    $("btn-reset-mesh").addEventListener("click", () => this.resetMesh());
    $("hidden-mesh-input").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (file) {
        await this.uploadMeshFile(file);
      }
      e.target.value = "";
    });

    $("uv-mat-select").addEventListener("change", () => this.renderUvPreview());
    $("uv-show-backdrop").addEventListener("change", () => this.renderUvPreview());
    $("btn-export-uv").addEventListener("click", () => this.exportSelectedUv());
    $("btn-export-all-uvs").addEventListener("click", () => this.exportAllUvsZip());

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
        rawChrBuf: chrBuf,
        mtlText,
        rawMtlText: mtlText,
        sourceFormat: "chr",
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
    const zipFile = files.find((f) => /\.zip$/i.test(f.name));
    if (zipFile && !files.some((f) => /\.(chr|cgf|skin)$/i.test(f.name))) {
      await this.loadBundleZip(zipFile);
      return;
    }

    const chrFile = files.find((f) => /\.(chr|cgf|skin)$/i.test(f.name));
    const objOrGlbFile = files.find((f) => /\.(obj|glb|gltf)$/i.test(f.name));

    if (!chrFile && !objOrGlbFile) {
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
      this.setStatus("Drop a .chr/.obj/.glb mesh, a .zip bundle, or a texture image to load.");
      return;
    }

    // If a model is already loaded and the user drops a single .obj/.glb, swap/update its mesh while keeping textures
    if (!chrFile && objOrGlbFile && this.currentModel && files.length === 1) {
      await this.uploadMeshFile(objOrGlbFile);
      return;
    }

    const byName = new Map();
    const byStem = new Map();
    for (const f of files) {
      const low = f.name.toLowerCase();
      byName.set(low, f);
      const stem = low.replace(/\.[^.]+$/, "");
      if (!byStem.has(stem)) byStem.set(stem, f);
    }

    let cryMtlText = null;
    let wavefrontMtl = null;
    for (const f of files) {
      if (!f.name.toLowerCase().endsWith(".mtl")) continue;
      const txt = await f.text();
      if (CRY_MTL_RE.test(txt) && !cryMtlText) {
        cryMtlText = txt;
      } else if (!wavefrontMtl) {
        wavefrontMtl = parseWavefrontMtlText(txt);
      }
    }

    const localTexFetcher = async (texInfo) => {
      const low = texInfo.fileName.toLowerCase();
      const stem = low.replace(/\.[^.]+$/, "");
      const local = byName.get(low) || byStem.get(stem);
      if (local) {
        return decodeImageBlob(local, local.name);
      }
      // Fallback: try fetching from configured remote Asset URL (handy for nude skins!)
      if (this.assetBaseUrl && texInfo.normalizedPath) {
        try {
          const r = await fetch(this._assetUrl(texInfo.normalizedPath));
          if (r.ok) return decodeDds(await r.arrayBuffer());
        } catch {
          // ignore
        }
      }
      return null;
    };

    if (chrFile) {
      $("local-file-summary").textContent = `Loaded ${files.length} local file(s): ${chrFile.name}`;
      this.setStatus(`Parsing ${chrFile.name}…`);
      try {
        const chrBuf = await chrFile.arrayBuffer();
        await this._assembleAndShowModel({
          name: chrFile.name.replace(/\.[^.]+$/, ""),
          chrBuf,
          rawChrBuf: chrBuf,
          mtlText: cryMtlText,
          rawMtlText: cryMtlText,
          sourceFormat: "chr",
          fetchTexture: localTexFetcher,
        });
      } catch (err) {
        this.setStatus(`Failed to parse ${chrFile.name}: ${err.message}`);
        alert(`Failed to parse ${chrFile.name}:\n${err.message}`);
      }
      return;
    }

    // Standalone .obj / .glb load
    $("local-file-summary").textContent = `Loaded ${files.length} local file(s): ${objOrGlbFile.name}`;
    this.setStatus(`Parsing ${objOrGlbFile.name}…`);
    try {
      const isObj = /\.obj$/i.test(objOrGlbFile.name);
      const meshData = isObj
        ? parseObjToModelData(await objOrGlbFile.text(), null)
        : await parseGlbToModelData(await objOrGlbFile.arrayBuffer(), null);

      await this._assembleAndShowModel({
        name: objOrGlbFile.name.replace(/\.[^.]+$/, ""),
        mesh: meshData,
        mtlText: cryMtlText,
        rawMtlText: cryMtlText,
        wavefrontMtl,
        embeddedTextures: meshData.embeddedTextures || null,
        sourceFormat: isObj ? "obj" : "glb",
        fetchTexture: localTexFetcher,
      });
    } catch (err) {
      this.setStatus(`Failed to parse ${objOrGlbFile.name}: ${err.message}`);
      alert(`Failed to parse ${objOrGlbFile.name}:\n${err.message}`);
    }
  }

  _buildDefaultMaterial(idx, name = `Material_${idx}`) {
    return {
      index: idx,
      name,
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
    };
  }

  _applyEmbeddedTextures(materials, textures, embeddedTextures) {
    if (!Array.isArray(embeddedTextures) || embeddedTextures.length === 0) return;
    for (const emb of embeddedTextures) {
      const mat = materials[emb.matId];
      if (!mat) continue;
      const kindLow = (emb.mapKind || "Diffuse").toLowerCase();
      const existingKey =
        kindLow === "diffuse" ? mat.diffuseKey : kindLow === "normalmap" ? mat.normalKey : mat.specularKey;
      const existingAsset = existingKey ? textures.get(existingKey) : null;
      if (existingAsset && existingAsset.rgba) continue;

      const key = existingKey || `embedded/${emb.matId}_${kindLow}_${(emb.name || "tex").toLowerCase()}`;
      const displayName = existingAsset?.displayName || `${sanitizeFilePart(emb.name || mat.name)}.png`;
      const asset = existingAsset || {
        key,
        displayName,
        mapKind: emb.mapKind || "Diffuse",
        rgba: null,
        origRgba: null,
        width: 0,
        height: 0,
        origWidth: 0,
        origHeight: 0,
        overrideName: null,
      };
      asset.rgba = emb.rgba;
      asset.origRgba = asset.origRgba || new Uint8ClampedArray(emb.rgba);
      asset.width = emb.width;
      asset.height = emb.height;
      asset.origWidth = asset.origWidth || emb.width;
      asset.origHeight = asset.origHeight || emb.height;
      textures.set(key, asset);

      if (kindLow === "diffuse") mat.diffuseKey = key;
      else if (kindLow === "normalmap") mat.normalKey = key;
      else if (kindLow === "specular") mat.specularKey = key;
    }
  }

  async _assembleAndShowModel({
    name,
    mesh = null,
    chrBuf = null,
    rawChrBuf = null,
    mtlText = null,
    rawMtlText = null,
    sourceFormat = "chr",
    manifestMaterials = null,
    manifestTextures = null,
    wavefrontMtl = null,
    embeddedTextures = null,
    fetchTexture,
  }) {
    this.watcher.clear();
    if (!mesh && chrBuf) {
      mesh = parseChr(chrBuf);
    }
    const validCryMtl = mtlText && CRY_MTL_RE.test(mtlText) ? mtlText : null;
    const materials = validCryMtl ? parseMtl(validCryMtl) : [];

    // Reconstruct materials from bundle manifest if no CryEngine XML .mtl was included
    if (materials.length === 0 && Array.isArray(manifestMaterials) && manifestMaterials.length > 0) {
      const texByKey = new Map();
      if (Array.isArray(manifestTextures)) {
        for (const mt of manifestTextures) {
          if (mt?.key) texByKey.set(mt.key, mt);
        }
      }
      for (let i = 0; i < manifestMaterials.length; i++) {
        const mm = manifestMaterials[i];
        const mat = this._buildDefaultMaterial(mm.index ?? i, mm.name || `Material_${i}`);
        mat.shader = mm.shader || "Illum";
        mat.isCut = Boolean(mm.isCut);
        mat.isSkin = Boolean(mm.isSkin);
        mat.visible = mm.visible !== undefined ? Boolean(mm.visible) : !mat.isCut;
        const addMap = (mapLabel, key) => {
          if (!key) return;
          const info = texByKey.get(key);
          const fileName = info?.fileName || key.split("/").pop() || key;
          mat.textures.push({
            map: mapLabel,
            mapLow: mapLabel.toLowerCase(),
            file: fileName,
            normalizedPath: key,
            fileName,
          });
        };
        addMap("Diffuse", mm.diffuseKey);
        addMap("Normalmap", mm.normalKey);
        addMap("Specular", mm.specularKey);
        materials.push(mat);
      }
    }

    let maxMatId = -1;
    for (const s of mesh.subsets) {
      if (s.matId > maxMatId) maxMatId = s.matId;
    }
    while (materials.length <= maxMatId) {
      const idx = materials.length;
      const mName = mesh.materialNames?.[idx] || `Material_${idx}`;
      materials.push(this._buildDefaultMaterial(idx, mName));
    }

    // Apply Wavefront .mtl texture refs if materials don't already have textures
    if (wavefrontMtl && wavefrontMtl.size > 0) {
      for (const mat of materials) {
        if (mat.textures.length > 0) continue;
        const wf = wavefrontMtl.get(mat.name.toLowerCase()) || wavefrontMtl.get(sanitizeFilePart(mat.name).toLowerCase());
        if (!wf) continue;
        const pushWf = (mapLabel, fileName) => {
          if (!fileName) return;
          mat.textures.push({
            map: mapLabel,
            mapLow: mapLabel.toLowerCase(),
            file: fileName,
            normalizedPath: `wf/${fileName.toLowerCase()}`,
            fileName,
          });
        };
        pushWf("Diffuse", wf.diffuse);
        pushWf("Normalmap", wf.normal);
        pushWf("Specular", wf.specular);
      }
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
              const decoded = fetchTexture ? await fetchTexture(t) : null;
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

    // Fill any missing slots (or standalone GLB materials) from GLB embedded textures
    this._applyEmbeddedTextures(materials, textures, embeddedTextures);

    this.currentModel = {
      name,
      ...mesh,
      materials,
      textures,
      rawChrBuf: rawChrBuf ?? chrBuf ?? null,
      rawMtlText: rawMtlText ?? validCryMtl ?? null,
      sourceFormat,
      meshModified: false,
      origMeshSnapshot: {
        numVerts: mesh.numVerts,
        numIndices: mesh.numIndices,
        positions: new Float32Array(mesh.positions),
        normals: new Float32Array(mesh.normals),
        uvs: new Float32Array(mesh.uvs),
        tangents: new Float32Array(mesh.tangents),
        indices: new Uint32Array(mesh.indices),
        subsets: mesh.subsets.map((s) => ({ ...s })),
        bboxMin: [...mesh.bboxMin],
        bboxMax: [...mesh.bboxMax],
        sourceFormat,
      },
    };

    $("viewport-overlay").classList.add("hidden");
    this._syncModelActionButtons();
    this.viewport.setModel(this.currentModel);
    this._renderInspector();
    this._populateUvMaterialSelect();
    this.renderUvPreview();

    const loadedTexCount = Array.from(textures.values()).filter((t) => t.rgba).length;
    this.setStatus(
      `Loaded ${name} • ${mesh.numVerts.toLocaleString()} verts, ${(mesh.numIndices / 3).toLocaleString()} tris, ` +
      `${materials.length} materials, ${loadedTexCount}/${textures.size} textures`
    );
  }

  _syncModelActionButtons() {
    const m = this.currentModel;
    const hasModel = Boolean(m);
    $("btn-export-all").disabled = !hasModel;
    $("btn-export-bundle").disabled = !hasModel;
    $("btn-panel-export-bundle").disabled = !hasModel;
    $("btn-export-obj").disabled = !hasModel;
    $("btn-export-glb").disabled = !hasModel;
    $("btn-export-chr").disabled = !(hasModel && m.rawChrBuf);
    $("btn-upload-mesh").disabled = !hasModel;
    $("btn-reset-mesh").disabled = !(hasModel && m.meshModified);
    $("uv-mat-select").disabled = !hasModel;
    $("uv-size-select").disabled = !hasModel;
    $("btn-export-uv").disabled = !hasModel;
    $("btn-export-all-uvs").disabled = !hasModel;
  }

  _renderInspector() {
    const texList = $("textures-list");
    const matList = $("materials-list");
    texList.innerHTML = "";
    matList.innerHTML = "";

    const m = this.currentModel;
    if (!m) return;

    const tris = Math.round(m.numIndices / 3);
    const fmt = (m.sourceFormat || "chr").toUpperCase();
    $("mesh-stats").textContent =
      `${m.name} (${fmt}${m.meshModified ? ", modified" : ""}) • ` +
      `${m.numVerts.toLocaleString()} verts • ${tris.toLocaleString()} tris • ` +
      `${m.subsets.length} subset(s)`;

    if (m.textures.size === 0) {
      texList.innerHTML = `<div class="empty-msg">No textures referenced</div>`;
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
      this.renderUvPreview();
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
    this.renderUvPreview();
    this.setStatus(`Reset ${asset.displayName} to original game texture`);
  }

  _populateUvMaterialSelect() {
    const sel = $("uv-mat-select");
    const prev = sel.value;
    sel.innerHTML = "";
    const allOpt = document.createElement("option");
    allOpt.value = "all";
    allOpt.textContent = "All Materials (excl. Cut)";
    sel.appendChild(allOpt);

    const m = this.currentModel;
    if (!m) return;

    const usedMatIds = new Set();
    for (const s of m.subsets) {
      if (s.numIndices > 0) usedMatIds.add(s.matId);
    }
    for (const mat of m.materials) {
      if (!usedMatIds.has(mat.index)) continue;
      const opt = document.createElement("option");
      opt.value = String(mat.index);
      opt.textContent = `[${mat.index}] ${mat.name}${mat.isCut ? " (Cut)" : ""}`;
      sel.appendChild(opt);
    }
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    } else {
      sel.value = "all";
    }
  }

  _selectedUvMatIndex() {
    const val = $("uv-mat-select").value;
    if (!val || val === "all") return null;
    const parsed = Number.parseInt(val, 10);
    return Number.isNaN(parsed) ? null : parsed;
  }

  _selectedUvSize() {
    const val = $("uv-size-select").value;
    if (!val || val === "auto") return null;
    const parsed = Number.parseInt(val, 10);
    return Number.isNaN(parsed) ? null : parsed;
  }

  _pickUvBackdropAsset(matIndex) {
    const m = this.currentModel;
    if (!m) return null;
    if (matIndex !== null) {
      const mat = m.materials[matIndex];
      const key = mat?.diffuseKey || mat?.normalKey || mat?.specularKey;
      const asset = key ? m.textures.get(key) : null;
      return asset?.rgba ? asset : null;
    }
    for (const mat of m.materials) {
      if (mat.isCut || !mat.diffuseKey) continue;
      const asset = m.textures.get(mat.diffuseKey);
      if (asset?.rgba && !asset.displayName.toLowerCase().includes("nude")) {
        return asset;
      }
    }
    for (const asset of m.textures.values()) {
      if (asset.rgba) return asset;
    }
    return null;
  }

  renderUvPreview() {
    const canvas = $("uv-preview-canvas");
    if (!canvas) return;
    const m = this.currentModel;
    const ctx = canvas.getContext("2d");
    if (!m) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const matIndex = this._selectedUvMatIndex();
    const showBackdrop = $("uv-show-backdrop").checked;
    const backdropAsset = showBackdrop ? this._pickUvBackdropAsset(matIndex) : null;
    drawUvLayoutToCanvas(canvas, m, {
      matIndex,
      backdropAsset,
      backdropOpacity: 0.45,
      backgroundColor: null,
      lineWidth: 1.0,
      fillAlpha: 0.10,
      showGrid: true,
    });
  }

  async exportSelectedUv() {
    const m = this.currentModel;
    if (!m) return;
    const matIndex = this._selectedUvMatIndex();
    const explicitSize = this._selectedUvSize();
    const dims = explicitSize
      ? { width: explicitSize, height: explicitSize }
      : getMaterialUvResolution(m, matIndex);

    this.setStatus(`Rendering UV map (${dims.width}×${dims.height})…`);
    await new Promise((r) => setTimeout(r, 15));

    const blob = await renderUvMapPngBlob(m, {
      matIndex,
      width: dims.width,
      height: dims.height,
      backgroundColor: null,
    });

    const suffix =
      matIndex === null
        ? "uv_all"
        : `uv_mat${matIndex}_${sanitizeFilePart(m.materials[matIndex]?.name || "mat")}`;
    const fileName = `${m.name}_${suffix}.png`;
    this._triggerDownload(blob, fileName);
    this.setStatus(`Exported transparent UV PNG: ${fileName} (${dims.width}×${dims.height})`);
  }

  async exportAllUvsZip() {
    const m = this.currentModel;
    if (!m) return;
    const size = this._selectedUvSize();
    this.setStatus("Rendering all UV layout PNGs…");
    await new Promise((r) => setTimeout(r, 15));

    const maps = await renderAllUvMaps(m, { size });
    if (maps.length === 0) {
      this.setStatus("No UV subsets found to export.");
      return;
    }
    const zipBlob = await createZip(maps.map((uv) => ({ name: uv.fileName, data: uv.blob })));
    const fileName = `${m.name}_uvs.zip`;
    this._triggerDownload(zipBlob, fileName);
    this.setStatus(`Exported ${maps.length} UV map(s) to ${fileName}`);
  }

  exportObjMesh() {
    const m = this.currentModel;
    if (!m) return;
    const { objText, mtlText, objFileName, mtlFileName } = exportModelToObj(m);
    this._triggerDownload(new Blob([objText], { type: "text/plain;charset=utf-8" }), objFileName);
    setTimeout(() => {
      this._triggerDownload(new Blob([mtlText], { type: "text/plain;charset=utf-8" }), mtlFileName);
    }, 150);
    this.setStatus(`Exported ${objFileName} + ${mtlFileName}`);
  }

  async exportGlbMesh() {
    const m = this.currentModel;
    if (!m) return;
    this.setStatus(`Exporting ${m.name}.glb…`);
    await new Promise((r) => setTimeout(r, 15));
    try {
      const blob = await exportModelToGlb(m, { includeTextures: true });
      const fileName = `${m.name}.glb`;
      this._triggerDownload(blob, fileName);
      this.setStatus(`Exported ${fileName} (${(blob.size / 1024).toFixed(0)} KB)`);
    } catch (err) {
      this.setStatus(`GLB export failed: ${err.message}`);
      alert(`GLB export failed:\n${err.message}`);
    }
  }

  exportRawChr() {
    const m = this.currentModel;
    if (!m || !m.rawChrBuf) return;
    const chrName = `${m.name}.chr`;
    this._triggerDownload(new Blob([m.rawChrBuf], { type: "application/octet-stream" }), chrName);
    if (m.rawMtlText) {
      setTimeout(() => {
        this._triggerDownload(new Blob([m.rawMtlText], { type: "text/xml;charset=utf-8" }), `${m.name}.mtl`);
      }, 150);
    }
    this.setStatus(`Exported raw ${chrName}${m.rawMtlText ? ` + ${m.name}.mtl` : ""}`);
  }

  async uploadMeshFile(file) {
    if (!this.currentModel) {
      await this.loadLocalFiles([file]);
      return;
    }

    const m = this.currentModel;
    this.setStatus(`Loading replacement mesh ${file.name}…`);
    try {
      let meshData;
      let fmt;
      if (/\.obj$/i.test(file.name)) {
        meshData = parseObjToModelData(await file.text(), m);
        fmt = "obj";
      } else if (/\.(glb|gltf)$/i.test(file.name)) {
        meshData = await parseGlbToModelData(await file.arrayBuffer(), m);
        fmt = "glb";
      } else if (/\.(chr|cgf|skin)$/i.test(file.name)) {
        const chrBuf = await file.arrayBuffer();
        meshData = parseChr(chrBuf);
        m.rawChrBuf = chrBuf;
        fmt = "chr";
      } else {
        throw new Error(`Unsupported mesh format: ${file.name}`);
      }

      this._applyMeshDataToCurrentModel(meshData, fmt);
      this.setStatus(
        `Replaced mesh with ${file.name} (${fmt.toUpperCase()}) • ` +
        `${meshData.numVerts.toLocaleString()} verts, ${Math.round(meshData.numIndices / 3).toLocaleString()} tris`
      );
    } catch (err) {
      this.setStatus(`Mesh upload failed: ${err.message}`);
      alert(`Mesh upload failed:\n${err.message}`);
    }
  }

  _applyMeshDataToCurrentModel(meshData, fmt) {
    const m = this.currentModel;
    if (!m) return;

    m.numVerts = meshData.numVerts;
    m.numIndices = meshData.numIndices;
    m.positions = meshData.positions;
    m.normals = meshData.normals;
    m.uvs = meshData.uvs;
    m.tangents = meshData.tangents;
    m.indices = meshData.indices;
    m.subsets = meshData.subsets;
    m.bboxMin = meshData.bboxMin;
    m.bboxMax = meshData.bboxMax;
    m.sourceFormat = fmt;
    m.meshModified = true;

    let maxMatId = -1;
    for (const s of m.subsets) {
      if (s.matId > maxMatId) maxMatId = s.matId;
    }
    while (m.materials.length <= maxMatId) {
      const idx = m.materials.length;
      const matName = meshData.materialNames?.[idx] || `Material_${idx}`;
      m.materials.push(this._buildDefaultMaterial(idx, matName));
    }

    this._applyEmbeddedTextures(m.materials, m.textures, meshData.embeddedTextures);

    this._syncModelActionButtons();
    this.viewport.setModel(m);
    this._renderInspector();
    this._populateUvMaterialSelect();
    this.renderUvPreview();
  }

  resetMesh() {
    const m = this.currentModel;
    if (!m || !m.origMeshSnapshot) return;
    const s = m.origMeshSnapshot;
    m.numVerts = s.numVerts;
    m.numIndices = s.numIndices;
    m.positions = new Float32Array(s.positions);
    m.normals = new Float32Array(s.normals);
    m.uvs = new Float32Array(s.uvs);
    m.tangents = new Float32Array(s.tangents);
    m.indices = new Uint32Array(s.indices);
    m.subsets = s.subsets.map((sub) => ({ ...sub }));
    m.bboxMin = [...s.bboxMin];
    m.bboxMax = [...s.bboxMax];
    m.sourceFormat = s.sourceFormat;
    m.meshModified = false;

    this._syncModelActionButtons();
    this.viewport.setModel(m);
    this._renderInspector();
    this._populateUvMaterialSelect();
    this.renderUvPreview();
    this.setStatus(`Reset mesh for ${m.name} back to original`);
  }

  async exportBundle() {
    const m = this.currentModel;
    if (!m) return;
    const uvSize = this._selectedUvSize();
    this.setStatus(`Bundling textures, meshes (.obj/.glb/.chr), and UV maps into ${m.name}_bundle.zip…`);
    await new Promise((r) => setTimeout(r, 20));
    try {
      const { blob, fileName, counts } = await exportBundleZip(m, { uvSize });
      this._triggerDownload(blob, fileName);
      this.setStatus(
        `Exported ${fileName} (${(blob.size / 1024).toFixed(0)} KB • ` +
        `${counts.textures} textures, ${counts.meshes} mesh files, ${counts.uvs} UV maps)`
      );
    } catch (err) {
      this.setStatus(`Bundle export failed: ${err.message}`);
      alert(`Bundle export failed:\n${err.message}`);
    }
  }

  async loadBundleZip(file) {
    this.setStatus(`Extracting bundle ${file.name}…`);
    try {
      const buf = await file.arrayBuffer();
      const info = await inspectBundleZip(buf);

      const texByPath = new Map();
      const texByName = new Map();
      const texByStem = new Map();
      for (const entry of info.textureFiles) {
        texByPath.set(entry.lowerPath, entry);
        texByName.set(entry.lowerBase, entry);
        const stem = entry.lowerBase.replace(/\.[^.]+$/, "");
        if (!texByStem.has(stem)) texByStem.set(stem, entry);
      }

      const manifestKeyToEntry = new Map();
      if (Array.isArray(info.manifest?.textures)) {
        for (const mt of info.manifest.textures) {
          const matched =
            (mt.path && texByPath.get(mt.path.toLowerCase())) ||
            (mt.fileName && texByName.get(mt.fileName.toLowerCase()));
          if (matched && mt.key) {
            manifestKeyToEntry.set(mt.key, matched);
          }
        }
      }

      const decodeZipEntry = async (entry) => {
        const blob = new Blob([sliceBuffer(entry.data)]);
        return decodeImageBlob(blob, entry.baseName);
      };

      // Case A: textures-only ZIP uploaded onto an already loaded costume
      if (!info.meshSource) {
        if (!this.currentModel) {
          throw new Error("This .zip contains no mesh (.chr/.glb/.obj). Load a costume first to apply a textures-only .zip.");
        }
        let applied = 0;
        for (const asset of this.currentModel.textures.values()) {
          const lowName = asset.displayName.toLowerCase();
          const stem = lowName.replace(/\.[^.]+$/, "");
          const entry = manifestKeyToEntry.get(asset.key) || texByName.get(lowName) || texByStem.get(stem);
          if (!entry) continue;
          const decoded = await decodeZipEntry(entry);
          asset.rgba = decoded.rgba;
          asset.width = decoded.width;
          asset.height = decoded.height;
          asset.overrideName = entry.baseName;
          this.viewport.updateTexture(asset.key, decoded.rgba, decoded.width, decoded.height);
          applied++;
        }
        this._renderInspector();
        this.renderUvPreview();
        this.setStatus(`Applied ${applied} texture(s) from ${file.name}`);
        return;
      }

      // Case B: full bundle (or mesh + textures zip)
      const modelName =
        info.manifest?.name ||
        (info.chrFile?.baseName || info.glbFile?.baseName || info.objFile?.baseName || file.name)
          .replace(/\.[^.]+$/, "");

      const zipTexFetcher = async (texInfo) => {
        const lowName = texInfo.fileName.toLowerCase();
        const stem = lowName.replace(/\.[^.]+$/, "");
        const entry =
          manifestKeyToEntry.get(texInfo.normalizedPath) ||
          texByName.get(lowName) ||
          texByStem.get(stem);
        if (entry) {
          return decodeZipEntry(entry);
        }
        if (this.assetBaseUrl && texInfo.normalizedPath) {
          try {
            const r = await fetch(this._assetUrl(texInfo.normalizedPath));
            if (r.ok) return decodeDds(await r.arrayBuffer());
          } catch {
            // ignore
          }
        }
        return null;
      };

      const rawChrBuf = info.chrFile ? sliceBuffer(info.chrFile.data) : null;
      const cryMtlText = info.cryMtlFile ? utf8Decoder.decode(info.cryMtlFile.data) : null;
      const wfMtlEntry = info.entries.find(
        (e) => /\.mtl$/i.test(e.lowerBase) && !CRY_MTL_RE.test(utf8Decoder.decode(e.data))
      );
      const wavefrontMtl = wfMtlEntry ? parseWavefrontMtlText(utf8Decoder.decode(wfMtlEntry.data)) : null;

      let mesh = null;
      if (info.meshSource === "chr") {
        mesh = parseChr(rawChrBuf);
      } else if (info.meshSource === "glb") {
        const fakeModel = cryMtlText
          ? { materials: parseMtl(cryMtlText) }
          : info.manifest?.materials
            ? { materials: info.manifest.materials }
            : null;
        mesh = await parseGlbToModelData(sliceBuffer(info.glbFile.data), fakeModel);
      } else if (info.meshSource === "obj") {
        const fakeModel = cryMtlText
          ? { materials: parseMtl(cryMtlText) }
          : info.manifest?.materials
            ? { materials: info.manifest.materials }
            : null;
        mesh = parseObjToModelData(utf8Decoder.decode(info.objFile.data), fakeModel);
      }

      $("local-file-summary").textContent = `Loaded bundle ${file.name} (mesh: ${info.meshSource.toUpperCase()})`;

      await this._assembleAndShowModel({
        name: modelName,
        mesh,
        rawChrBuf,
        mtlText: cryMtlText,
        rawMtlText: cryMtlText,
        sourceFormat: info.meshSource,
        manifestMaterials: info.manifest?.materials || null,
        manifestTextures: info.manifest?.textures || null,
        wavefrontMtl,
        embeddedTextures: mesh.embeddedTextures || null,
        fetchTexture: zipTexFetcher,
      });

      this.setStatus(
        `Loaded bundle ${file.name} (${info.meshSource.toUpperCase()} mesh, ${info.textureFiles.length} texture file(s))`
      );
    } catch (err) {
      this.setStatus(`Bundle load failed: ${err.message}`);
      alert(`Bundle load failed:\n${err.message}`);
    }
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

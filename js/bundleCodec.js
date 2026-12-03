/**
 * Pure-JS ES module for bundling and inspecting AA Costume Studio ZIP packages.
 * Combines zipCodec.js, meshCodec.js, uvExporter.js, and ddsCodec.js.
 */

import { createZip, extractZip, crc32 } from "./zipCodec.js";
import { exportModelToObj, exportModelToGlb } from "./meshCodec.js";
import { renderAllUvMaps } from "./uvExporter.js";
import { rgbaToPngBlob } from "./ddsCodec.js";

const textEncoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

const IMAGE_EXT_RE = /\.(png|dds|jpg|jpeg|webp|bmp)$/i;
const CHR_EXT_RE = /\.(chr|cgf|skin)$/i;
const OBJ_EXT_RE = /\.obj$/i;
const GLB_EXT_RE = /\.(glb|gltf)$/i;
const MTL_EXT_RE = /\.mtl$/i;
const UV_FILENAME_RE = /_uv_(?:all|mat\d+).*\.png$/i;
const CRY_MTL_CONTENT_RE = /<Material\b|<SubMaterials\b/i;

/**
 * Convert a string, Blob, ArrayBuffer, or Uint8Array/ArrayBufferView into a Uint8Array.
 *
 * @param {string | Blob | ArrayBuffer | Uint8Array | ArrayBufferView} data
 * @returns {Promise<Uint8Array>}
 */
async function toUint8(data) {
  if (typeof data === "string") {
    return textEncoder.encode(data);
  }
  if (data instanceof Uint8Array) {
    return data;
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError("Unsupported data type for ZIP entry conversion");
}

/**
 * Derive a unique PNG filename from a texture asset, replacing any extension with `.png`.
 *
 * @param {object} asset
 * @param {Set<string>} usedNames
 * @returns {string}
 */
function buildUniquePngName(asset, usedNames) {
  const rawName = String(asset.displayName || asset.key || "texture")
    .split(/[\\/]/)
    .pop() || "texture";
  const stem = rawName.replace(/\.[^.]+$/, "") || "texture";
  let candidate = `${stem}.png`;
  if (usedNames.has(candidate.toLowerCase())) {
    let idx = 1;
    while (usedNames.has(`${stem}_${idx}.png`.toLowerCase())) {
      idx++;
    }
    candidate = `${stem}_${idx}.png`;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Check whether a normalized lowercase path lies inside a named folder
 * (at archive root or nested under a wrapper folder).
 *
 * @param {string} lowerPath
 * @param {string} folder
 * @returns {boolean}
 */
function isInFolder(lowerPath, folder) {
  return lowerPath.startsWith(`${folder}/`) || lowerPath.includes(`/${folder}/`);
}

/**
 * Pick the first matching entry, preferring entries located inside `meshes/`.
 *
 * @template T
 * @param {T[]} items
 * @param {(item: T) => boolean} predicate
 * @returns {T | null}
 */
function pickPreferMeshes(items, predicate) {
  let fallback = null;
  for (const item of items) {
    if (!predicate(item)) continue;
    if (isInFolder(item.lowerPath, "meshes")) {
      return item;
    }
    if (!fallback) {
      fallback = item;
    }
  }
  return fallback;
}

/**
 * Export a loaded costume model as a self-contained ZIP bundle with textures,
 * OBJ+MTL, GLB, raw CHR/MTL, UV layout PNGs, and a CRC-32 manifest.json.
 *
 * @param {object} model
 * @param {object} [options]
 * @returns {Promise<{ blob: Blob, fileName: string, counts: { textures: number, meshes: number, uvs: number }, manifest: object }>}
 */
export async function exportBundleZip(model, options = {}) {
  const {
    uvSize = null,
    includeTextures = true,
    includeGlb = true,
    includeObj = true,
    includeChr = true,
    includeUvs = true,
  } = options;

  const modelName = model?.name || "model";
  const entries = [];

  const manifest = {
    format: "aa-costume-bundle",
    version: 1,
    name: modelName,
    exportedAt: new Date().toISOString(),
    sourceFormat: model?.sourceFormat || "chr",
    textures: [],
    materials: (Array.isArray(model?.materials) ? model.materials : []).map((m) => ({
      index: m.index,
      name: m.name,
      shader: m.shader,
      isCut: m.isCut,
      isSkin: m.isSkin,
      visible: m.visible,
      diffuseKey: m.diffuseKey,
      normalKey: m.normalKey,
      specularKey: m.specularKey,
    })),
    meshes: {
      obj: null,
      objMtl: null,
      glb: null,
      chr: null,
      mtl: null,
    },
    uvs: [],
  };

  let texCount = 0;
  let meshCount = 0;
  let uvCount = 0;

  if (includeTextures && model?.textures) {
    const usedNames = new Set();
    for (const asset of model.textures.values()) {
      if (!asset?.rgba) continue;
      const pngName = buildUniquePngName(asset, usedNames);
      const path = `textures/${pngName}`;
      const pngBlob = await rgbaToPngBlob(asset.rgba, asset.width, asset.height);
      const bytes = await toUint8(pngBlob);
      const entryCrc = crc32(bytes);

      entries.push({ name: path, data: bytes });
      manifest.textures.push({
        key: asset.key,
        fileName: pngName,
        path,
        mapKind: asset.mapKind,
        width: asset.width,
        height: asset.height,
        crc32: entryCrc,
      });
      texCount++;
    }
  }

  if (includeObj) {
    const { objText, mtlText, objFileName, mtlFileName } = exportModelToObj(model, {
      textureDirPrefix: "../textures/",
    });

    const objPath = `meshes/${objFileName}`;
    const objBytes = await toUint8(objText);
    const objCrc = crc32(objBytes);
    entries.push({ name: objPath, data: objBytes });
    manifest.meshes.obj = { path: objPath, crc32: objCrc };
    meshCount++;

    const mtlPath = `meshes/${mtlFileName}`;
    const mtlBytes = await toUint8(mtlText);
    const mtlCrc = crc32(mtlBytes);
    entries.push({ name: mtlPath, data: mtlBytes });
    manifest.meshes.objMtl = { path: mtlPath, crc32: mtlCrc };
    meshCount++;
  }

  if (includeGlb) {
    const glbBlob = await exportModelToGlb(model, { includeTextures: true });
    const glbBytes = await toUint8(glbBlob);
    const glbCrc = crc32(glbBytes);
    const glbPath = `meshes/${modelName}.glb`;

    entries.push({ name: glbPath, data: glbBytes });
    manifest.meshes.glb = { path: glbPath, crc32: glbCrc };
    meshCount++;
  }

  if (includeChr) {
    if (model?.rawChrBuf) {
      const chrBytes = await toUint8(model.rawChrBuf);
      const chrCrc = crc32(chrBytes);
      const chrPath = `meshes/${modelName}.chr`;

      entries.push({ name: chrPath, data: chrBytes });
      manifest.meshes.chr = { path: chrPath, crc32: chrCrc };
      meshCount++;
    }
    if (model?.rawMtlText) {
      const rawMtlBytes = await toUint8(model.rawMtlText);
      const rawMtlCrc = crc32(rawMtlBytes);
      const rawMtlPath = `meshes/${modelName}.mtl`;

      entries.push({ name: rawMtlPath, data: rawMtlBytes });
      manifest.meshes.mtl = { path: rawMtlPath, crc32: rawMtlCrc };
      meshCount++;
    }
  }

  if (includeUvs) {
    const uvMaps = await renderAllUvMaps(model, { size: uvSize });
    for (const uv of uvMaps) {
      const uvBytes = await toUint8(uv.blob);
      const uvCrc = crc32(uvBytes);
      const uvPath = `uvs/${uv.fileName}`;

      entries.push({ name: uvPath, data: uvBytes });
      manifest.uvs.push({
        fileName: uv.fileName,
        path: uvPath,
        matIndex: uv.matIndex,
        label: uv.label,
        width: uv.width,
        height: uv.height,
        crc32: uvCrc,
      });
      uvCount++;
    }
  }

  const manifestBytes = await toUint8(JSON.stringify(manifest, null, 2));
  entries.push({ name: "manifest.json", data: manifestBytes });

  const blob = await createZip(entries);
  return {
    blob,
    fileName: `${modelName}_bundle.zip`,
    counts: {
      textures: texCount,
      meshes: meshCount,
      uvs: uvCount,
    },
    manifest,
  };
}

/**
 * Inspect an uploaded ZIP archive, parse any bundle manifest.json, classify files
 * (supporting both standard bundle folders and arbitrary user ZIP layouts), and
 * select the best mesh source (detecting edited OBJ/GLB via CRC-32 comparison).
 *
 * @param {ArrayBuffer | Uint8Array} zipBuffer
 * @returns {Promise<{
 *   manifest: object | null,
 *   meshSource: "obj" | "glb" | "chr" | null,
 *   chrFile: object | null,
 *   cryMtlFile: object | null,
 *   objFile: object | null,
 *   glbFile: object | null,
 *   textureFiles: object[],
 *   uvFiles: object[],
 *   entries: object[]
 * }>}
 */
export async function inspectBundleZip(zipBuffer) {
  const rawEntries = await extractZip(zipBuffer);

  const entries = rawEntries.map((entry) => {
    const path = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
    const lowerPath = path.toLowerCase();
    const baseName = path.split("/").pop() || "";
    const lowerBase = baseName.toLowerCase();
    return {
      name: entry.name,
      path,
      lowerPath,
      baseName,
      lowerBase,
      data: entry.data,
      crc32: entry.crc32,
    };
  });

  // Find manifest.json at root or inside a single top-level directory
  const manifestEntry =
    entries.find((e) => e.lowerPath === "manifest.json") ||
    entries.find((e) => /^[^/]+\/manifest\.json$/.test(e.lowerPath)) ||
    null;

  let manifest = null;
  if (manifestEntry) {
    try {
      const parsed = JSON.parse(utf8Decoder.decode(manifestEntry.data));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        manifest = parsed;
      }
    } catch {
      manifest = null;
    }
  }

  const chrFile = pickPreferMeshes(entries, (e) => CHR_EXT_RE.test(e.lowerBase));
  const objFile = pickPreferMeshes(entries, (e) => OBJ_EXT_RE.test(e.lowerBase));
  const glbFile = pickPreferMeshes(entries, (e) => GLB_EXT_RE.test(e.lowerBase));

  const cryMtlFile = pickPreferMeshes(entries, (e) => {
    if (!MTL_EXT_RE.test(e.lowerBase)) return false;
    const text = utf8Decoder.decode(e.data);
    return CRY_MTL_CONTENT_RE.test(text);
  });

  const uvFileSet = new Set();
  const uvFiles = [];
  for (const entry of entries) {
    if (isInFolder(entry.lowerPath, "uvs") || UV_FILENAME_RE.test(entry.lowerBase)) {
      uvFiles.push(entry);
      uvFileSet.add(entry);
    }
  }

  const textureFiles = entries.filter(
    (entry) => !uvFileSet.has(entry) && IMAGE_EXT_RE.test(entry.lowerBase)
  );

  // Smart mesh source selection using CRC-32 comparison against manifest
  const isModifiedFromManifest = (entry, kind) => {
    const expectedCrc = manifest?.meshes?.[kind]?.crc32;
    return expectedCrc != null && entry != null && entry.crc32 !== expectedCrc;
  };

  let meshSource = null;
  if (isModifiedFromManifest(objFile, "obj")) {
    meshSource = "obj";
  } else if (isModifiedFromManifest(glbFile, "glb")) {
    meshSource = "glb";
  } else if (chrFile) {
    meshSource = "chr";
  } else if (glbFile) {
    meshSource = "glb";
  } else if (objFile) {
    meshSource = "obj";
  }

  return {
    manifest,
    meshSource,
    chrFile,
    cryMtlFile,
    objFile,
    glbFile,
    textureFiles,
    uvFiles,
    entries,
  };
}

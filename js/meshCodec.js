/**
 * Pure-JS mesh import/export codec for Wavefront OBJ (+ MTL) and binary glTF (.glb).
 * Handles CryEngine Z-up <-> Y-up coordinate conversions, UV flips (OBJ only),
 * material matching, subset preservation, and embedded texture round-tripping.
 */

import * as THREE from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { computeNormals, computeTangents } from "./chrParser.js";

function toPngFileName(fileName) {
  if (!fileName) return "texture.png";
  if (/\.dds$/i.test(fileName)) return fileName.replace(/\.dds$/i, ".png");
  if (/\.png$/i.test(fileName)) return fileName;
  return `${fileName}.png`;
}

function buildSafeMatNames(model) {
  const matNames = new Map(); // matId -> safeName
  const used = new Set();

  const register = (matId, rawName) => {
    if (matNames.has(matId)) return matNames.get(matId);
    let base = (rawName || `Material_${matId}`).trim().replace(/\s+/g, "_");
    base = base.replace(/[^\w.\-]/g, "_") || `Material_${matId}`;
    let candidate = base;
    if (used.has(candidate)) {
      candidate = `${base}_${matId}`;
      let suffix = 1;
      while (used.has(candidate)) {
        candidate = `${base}_${matId}_${suffix++}`;
      }
    }
    used.add(candidate);
    matNames.set(matId, candidate);
    return candidate;
  };

  if (Array.isArray(model.materials)) {
    for (let i = 0; i < model.materials.length; i++) {
      const m = model.materials[i];
      const id = m?.index ?? i;
      register(id, m?.name);
    }
  }
  if (Array.isArray(model.subsets)) {
    for (const sub of model.subsets) {
      if (sub.numIndices > 0 && !matNames.has(sub.matId)) {
        register(sub.matId, `Material_${sub.matId}`);
      }
    }
  }
  return matNames;
}

function createMaterialResolver(existingModel) {
  const existing = Array.isArray(existingModel?.materials) ? existingModel.materials : [];
  const exactMap = new Map();
  const sanitizedMap = new Map();
  const indexMap = new Map();
  const materialNames = existing.map((m, i) => m?.name || `Material_${m?.index ?? i}`);

  for (let i = 0; i < existing.length; i++) {
    const m = existing[i];
    const id = m?.index ?? i;
    const raw = (m?.name || `Material_${id}`).trim();
    const low = raw.toLowerCase();
    const san = raw.replace(/\s+/g, "_").replace(/[^\w.\-]/g, "_").toLowerCase();
    if (!exactMap.has(low)) exactMap.set(low, id);
    if (!sanitizedMap.has(san)) sanitizedMap.set(san, id);
    indexMap.set(id, m);
  }

  const assignedDynamic = new Map(); // lowName -> matId

  return {
    resolve(rawName) {
      const clean = (rawName || "").trim();
      if (!clean) {
        if (existing.length > 0) return 0;
        const fallbackName = "Material_0";
        if (!assignedDynamic.has(fallbackName.toLowerCase())) {
          const id = materialNames.length;
          materialNames.push(fallbackName);
          assignedDynamic.set(fallbackName.toLowerCase(), id);
        }
        return assignedDynamic.get(fallbackName.toLowerCase());
      }

      const low = clean.toLowerCase();
      if (exactMap.has(low)) return exactMap.get(low);
      if (sanitizedMap.has(low)) return sanitizedMap.get(low);

      const idxMatch = /^(?:material_|mat_?)(\d+)$/i.exec(clean);
      if (idxMatch) {
        const parsedIdx = Number.parseInt(idxMatch[1], 10);
        if (indexMap.has(parsedIdx)) return parsedIdx;
      }

      if (assignedDynamic.has(low)) return assignedDynamic.get(low);

      const newId = materialNames.length;
      materialNames.push(clean);
      assignedDynamic.set(low, newId);
      return newId;
    },
    materialNames,
  };
}

function computeBoundingBox(positions) {
  if (!positions || positions.length < 3) {
    return { bboxMin: [0, 0, 0], bboxMax: [0, 0, 0] };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return {
    bboxMin: [minX, minY, minZ],
    bboxMax: [maxX, maxY, maxZ],
  };
}

function buildSubsetsFromBuckets(buckets) {
  const subsets = [];
  let totalIndices = 0;
  for (const list of buckets.values()) {
    totalIndices += list.length;
  }

  const indices = new Uint32Array(totalIndices);
  let cursor = 0;
  for (const [matId, list] of buckets.entries()) {
    if (list.length === 0) continue;
    const firstIndex = cursor;
    let minV = Infinity;
    let maxV = -1;
    for (let i = 0; i < list.length; i++) {
      const vi = list[i];
      indices[cursor++] = vi;
      if (vi < minV) minV = vi;
      if (vi > maxV) maxV = vi;
    }
    subsets.push({
      firstIndex,
      numIndices: list.length,
      firstVert: minV === Infinity ? 0 : minV,
      numVerts: maxV >= minV ? maxV - minV + 1 : 0,
      matId,
    });
  }

  return { indices, subsets };
}

/**
 * Export a loaded model to Wavefront OBJ + companion MTL text.
 */
export function exportModelToObj(model, { textureDirPrefix = "" } = {}) {
  const modelName = model?.name || "model";
  const objFileName = `${modelName}.obj`;
  const mtlFileName = `${modelName}.obj.mtl`;

  const positions = model.positions || new Float32Array(0);
  const normals = model.normals || new Float32Array(0);
  const uvs = model.uvs || new Float32Array(0);
  const indices = model.indices || new Uint32Array(0);
  const vCount = Math.floor(positions.length / 3);

  const safeMatNames = buildSafeMatNames(model);
  const objLines = [
    `# Exported from AA Costume Studio`,
    `mtllib ${mtlFileName}`,
    `o ${modelName}`,
    "",
  ];

  // CryEngine Z-up (x, y, z) -> OBJ Y-up (x, z, -y)
  for (let i = 0; i < vCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    objLines.push(`v ${x.toFixed(6)} ${z.toFixed(6)} ${(-y).toFixed(6)}`);
  }

  // CryEngine UV (u, v) V=0 top -> OBJ UV (u, 1 - v) V=0 bottom
  for (let i = 0; i < vCount; i++) {
    const u = uvs.length >= (i + 1) * 2 ? uvs[i * 2] : 0;
    const v = uvs.length >= (i + 1) * 2 ? uvs[i * 2 + 1] : 0;
    objLines.push(`vt ${u.toFixed(6)} ${(1.0 - v).toFixed(6)}`);
  }

  // Normals: CryEngine Z-up (x, y, z) -> OBJ Y-up (x, z, -y)
  for (let i = 0; i < vCount; i++) {
    const nx = normals.length >= (i + 1) * 3 ? normals[i * 3] : 0;
    const ny = normals.length >= (i + 1) * 3 ? normals[i * 3 + 1] : 0;
    const nz = normals.length >= (i + 1) * 3 ? normals[i * 3 + 2] : 1;
    objLines.push(`vn ${nx.toFixed(6)} ${nz.toFixed(6)} ${(-ny).toFixed(6)}`);
  }

  const subsets = Array.isArray(model.subsets) && model.subsets.length > 0
    ? model.subsets
    : [{ firstIndex: 0, numIndices: indices.length, matId: 0 }];

  for (const sub of subsets) {
    if (!sub || sub.numIndices <= 0) continue;
    const safeName = safeMatNames.get(sub.matId) || `Material_${sub.matId}`;
    objLines.push("");
    objLines.push(`g ${safeName}`);
    objLines.push(`usemtl ${safeName}`);

    const end = Math.min(sub.firstIndex + sub.numIndices, indices.length);
    for (let i = Math.max(0, sub.firstIndex); i + 2 < end; i += 3) {
      const a = indices[i] + 1;
      const b = indices[i + 1] + 1;
      const c = indices[i + 2] + 1;
      objLines.push(`f ${a}/${a}/${a} ${b}/${b}/${b} ${c}/${c}/${c}`);
    }
  }
  objLines.push("");

  // Build companion MTL text
  const mtlLines = [`# Companion MTL for ${objFileName}`, ""];
  const matsById = new Map();
  if (Array.isArray(model.materials)) {
    for (let i = 0; i < model.materials.length; i++) {
      const m = model.materials[i];
      matsById.set(m?.index ?? i, m);
    }
  }

  for (const [matId, safeName] of safeMatNames.entries()) {
    const mat = matsById.get(matId);
    const kd = mat?.diffuseColor || [1, 1, 1];
    const ks = mat?.specularColor || [1, 1, 1];
    const ns = typeof mat?.shininess === "number" ? mat.shininess : 32;

    mtlLines.push(`newmtl ${safeName}`);
    mtlLines.push(`Ka 0.000000 0.000000 0.000000`);
    mtlLines.push(`Kd ${kd[0].toFixed(6)} ${kd[1].toFixed(6)} ${kd[2].toFixed(6)}`);
    mtlLines.push(`Ks ${ks[0].toFixed(6)} ${ks[1].toFixed(6)} ${ks[2].toFixed(6)}`);
    mtlLines.push(`Ns ${ns.toFixed(4)}`);
    mtlLines.push(`d 1.000000`);
    mtlLines.push(`illum 2`);

    const diffAsset = mat?.diffuseKey ? model.textures?.get(mat.diffuseKey) : null;
    if (diffAsset) {
      mtlLines.push(`map_Kd ${textureDirPrefix}${toPngFileName(diffAsset.displayName)}`);
    }
    const nrmAsset = mat?.normalKey ? model.textures?.get(mat.normalKey) : null;
    if (nrmAsset) {
      mtlLines.push(`map_Bump ${textureDirPrefix}${toPngFileName(nrmAsset.displayName)}`);
    }
    const specAsset = mat?.specularKey ? model.textures?.get(mat.specularKey) : null;
    if (specAsset) {
      mtlLines.push(`map_Ks ${textureDirPrefix}${toPngFileName(specAsset.displayName)}`);
    }
    mtlLines.push("");
  }

  return {
    objText: objLines.join("\n"),
    mtlText: mtlLines.join("\n"),
    objFileName,
    mtlFileName,
  };
}

/**
 * Parse Wavefront OBJ text back into CryEngine Z-up model geometry data.
 */
export function parseObjToModelData(objText, existingModel = null) {
  const rawPos = [];
  const rawUv = [];
  const rawNrm = [];

  const resolver = createMaterialResolver(existingModel);
  const buckets = new Map(); // matId -> number[]

  const vertMap = new Map(); // "v/vt/vn" -> outVertIndex
  const outPos = [];
  const outUv = [];
  const outNrm = [];
  const missingNormalVerts = [];

  let currentUsemtl = null;
  let currentGroup = null;
  let activeMatId = null;

  const ensureActiveBucket = () => {
    if (activeMatId === null) {
      activeMatId = resolver.resolve(currentUsemtl ?? currentGroup ?? "Material_0");
    }
    let list = buckets.get(activeMatId);
    if (!list) {
      list = [];
      buckets.set(activeMatId, list);
    }
    return list;
  };

  const resolveRelIndex = (str, count) => {
    if (!str) return -1;
    const idx = Number.parseInt(str, 10);
    if (Number.isNaN(idx) || idx === 0) return -1;
    return idx > 0 ? idx - 1 : count + idx;
  };

  const internVertex = (token) => {
    const parts = token.split("/");
    const vCount = rawPos.length / 3;
    const vtCount = rawUv.length / 2;
    const vnCount = rawNrm.length / 3;

    const vIdx = resolveRelIndex(parts[0], vCount);
    if (vIdx < 0 || vIdx >= vCount) {
      throw new Error(`OBJ face references invalid vertex index "${token}"`);
    }
    const vtIdx = parts.length > 1 ? resolveRelIndex(parts[1], vtCount) : -1;
    const vnIdx = parts.length > 2 ? resolveRelIndex(parts[2], vnCount) : -1;

    const key = `${vIdx}/${vtIdx}/${vnIdx}`;
    const existing = vertMap.get(key);
    if (existing !== undefined) return existing;

    const outIdx = outPos.length / 3;
    vertMap.set(key, outIdx);

    // Raw coordinates are already converted to CryEngine Z-up on parse
    outPos.push(rawPos[vIdx * 3], rawPos[vIdx * 3 + 1], rawPos[vIdx * 3 + 2]);

    if (vtIdx >= 0 && vtIdx < vtCount) {
      outUv.push(rawUv[vtIdx * 2], rawUv[vtIdx * 2 + 1]);
    } else {
      outUv.push(0, 0);
    }

    if (vnIdx >= 0 && vnIdx < vnCount) {
      const nx = rawNrm[vnIdx * 3];
      const ny = rawNrm[vnIdx * 3 + 1];
      const nz = rawNrm[vnIdx * 3 + 2];
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-6) {
        outNrm.push(nx / len, ny / len, nz / len);
      } else {
        outNrm.push(0, 0, 0);
        missingNormalVerts.push(outIdx);
      }
    } else {
      outNrm.push(0, 0, 0);
      missingNormalVerts.push(outIdx);
    }

    return outIdx;
  };

  const lines = objText.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    let line = lines[lineIdx];
    const hash = line.indexOf("#");
    if (hash !== -1) line = line.slice(0, hash);
    line = line.trim();
    if (!line) continue;

    const parts = line.split(/\s+/);
    const cmd = parts[0];

    if (cmd === "v" && parts.length >= 4) {
      const x = Number.parseFloat(parts[1]);
      const y = Number.parseFloat(parts[2]);
      const z = Number.parseFloat(parts[3]);
      // OBJ Y-up (x, y, z) -> CryEngine Z-up (x, -z, y)
      rawPos.push(x, -z, y);
    } else if (cmd === "vt" && parts.length >= 3) {
      const u = Number.parseFloat(parts[1]);
      const v = Number.parseFloat(parts[2]);
      // OBJ UV (u, v) -> CryEngine UV (u, 1 - v)
      rawUv.push(u, 1.0 - v);
    } else if (cmd === "vn" && parts.length >= 4) {
      const nx = Number.parseFloat(parts[1]);
      const ny = Number.parseFloat(parts[2]);
      const nz = Number.parseFloat(parts[3]);
      // OBJ Y-up (x, y, z) -> CryEngine Z-up (x, -z, y)
      rawNrm.push(nx, -nz, ny);
    } else if (cmd === "usemtl") {
      currentUsemtl = line.slice(6).trim();
      activeMatId = resolver.resolve(currentUsemtl);
    } else if (cmd === "g" || cmd === "o") {
      currentGroup = line.slice(cmd.length).trim();
      if (currentUsemtl === null) {
        activeMatId = null;
      }
    } else if (cmd === "f" && parts.length >= 4) {
      const bucket = ensureActiveBucket();
      const faceVerts = [];
      for (let i = 1; i < parts.length; i++) {
        faceVerts.push(internVertex(parts[i]));
      }
      // Fan triangulation for n-gons
      for (let i = 1; i + 1 < faceVerts.length; i++) {
        bucket.push(faceVerts[0], faceVerts[i], faceVerts[i + 1]);
      }
    }
  }

  const numVerts = outPos.length / 3;
  const positions = new Float32Array(outPos);
  const uvs = new Float32Array(outUv);
  let normals = new Float32Array(outNrm);
  const { indices, subsets } = buildSubsetsFromBuckets(buckets);

  let allNormalsZero = true;
  for (let i = 0; i < normals.length; i += 3) {
    if (Math.hypot(normals[i], normals[i + 1], normals[i + 2]) > 1e-6) {
      allNormalsZero = false;
      break;
    }
  }

  if (allNormalsZero || missingNormalVerts.length === numVerts) {
    normals = computeNormals(positions, indices);
  } else if (missingNormalVerts.length > 0) {
    const computed = computeNormals(positions, indices);
    for (const vi of missingNormalVerts) {
      normals[vi * 3] = computed[vi * 3];
      normals[vi * 3 + 1] = computed[vi * 3 + 1];
      normals[vi * 3 + 2] = computed[vi * 3 + 2];
    }
  }

  const tangents = computeTangents(positions, normals, uvs, indices);
  const { bboxMin, bboxMax } = computeBoundingBox(positions);

  return {
    numVerts,
    numIndices: indices.length,
    positions,
    normals,
    uvs,
    tangents,
    indices,
    subsets,
    bboxMin,
    bboxMax,
    materialNames: resolver.materialNames,
  };
}

function makeCanvasTextureFromAsset(asset, colorSpace) {
  if (!asset || !asset.rgba || asset.width <= 0 || asset.height <= 0) return null;
  const canvas = document.createElement("canvas");
  canvas.width = asset.width;
  canvas.height = asset.height;
  const ctx = canvas.getContext("2d");
  const imgData = new ImageData(new Uint8ClampedArray(asset.rgba), asset.width, asset.height);
  ctx.putImageData(imgData, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.name = toPngFileName(asset.displayName);
  tex.flipY = false; // CryEngine / glTF V=0 is top
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = colorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Export a loaded model to a binary glTF 2.0 (.glb) Blob.
 */
export async function exportModelToGlb(model, { includeTextures = true } = {}) {
  const disposables = [];
  const group = new THREE.Group();
  group.name = model?.name || "Costume";

  try {
    const srcPos = model.positions || new Float32Array(0);
    const srcNrm = model.normals || new Float32Array(0);
    const srcUv = model.uvs || new Float32Array(0);
    const srcIdx = model.indices || new Uint32Array(0);
    const vCount = Math.floor(srcPos.length / 3);

    // CryEngine Z-up (x, y, z) -> glTF Y-up (x, z, -y)
    const positions = new Float32Array(vCount * 3);
    const normals = new Float32Array(vCount * 3);
    const uvs = new Float32Array(vCount * 2);

    for (let i = 0; i < vCount; i++) {
      positions[i * 3] = srcPos[i * 3];
      positions[i * 3 + 1] = srcPos[i * 3 + 2];
      positions[i * 3 + 2] = -srcPos[i * 3 + 1];

      if (srcNrm.length >= (i + 1) * 3) {
        normals[i * 3] = srcNrm[i * 3];
        normals[i * 3 + 1] = srcNrm[i * 3 + 2];
        normals[i * 3 + 2] = -srcNrm[i * 3 + 1];
      } else {
        normals[i * 3 + 1] = 1;
      }

      if (srcUv.length >= (i + 1) * 2) {
        uvs[i * 2] = srcUv[i * 2];
        uvs[i * 2 + 1] = srcUv[i * 2 + 1];
      }
    }

    const geom = new THREE.BufferGeometry();
    disposables.push(geom);
    geom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geom.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    geom.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    geom.setIndex(new THREE.BufferAttribute(new Uint32Array(srcIdx), 1));

    const matsById = new Map();
    if (Array.isArray(model.materials)) {
      for (let i = 0; i < model.materials.length; i++) {
        const m = model.materials[i];
        matsById.set(m?.index ?? i, m);
      }
    }

    const subsets = (Array.isArray(model.subsets) && model.subsets.length > 0
      ? model.subsets
      : [{ firstIndex: 0, numIndices: srcIdx.length, matId: 0 }]
    ).filter((s) => s && s.numIndices > 0 && s.firstIndex >= 0 && s.firstIndex + s.numIndices <= srcIdx.length);

    const matSlotById = new Map();
    const materialsArray = [];

    for (const sub of subsets) {
      let slot = matSlotById.get(sub.matId);
      if (slot === undefined) {
        const mat = matsById.get(sub.matId);
        const alphaTest = mat?.alphaTest || 0;
        const stdMat = new THREE.MeshStandardMaterial({
          name: mat?.name || `Material_${sub.matId}`,
          side: THREE.DoubleSide,
          alphaTest,
          transparent: false,
          roughness: 0.7,
          metalness: 0.0,
        });
        if (mat?.diffuseColor) {
          stdMat.color.setRGB(mat.diffuseColor[0], mat.diffuseColor[1], mat.diffuseColor[2]);
        }

        if (includeTextures && model.textures) {
          if (mat?.diffuseKey) {
            const tex = makeCanvasTextureFromAsset(model.textures.get(mat.diffuseKey), THREE.SRGBColorSpace);
            if (tex) {
              stdMat.map = tex;
              disposables.push(tex);
            }
          }
          if (mat?.normalKey) {
            const tex = makeCanvasTextureFromAsset(model.textures.get(mat.normalKey), THREE.NoColorSpace);
            if (tex) {
              stdMat.normalMap = tex;
              disposables.push(tex);
            }
          }
          if (mat?.specularKey) {
            const tex = makeCanvasTextureFromAsset(model.textures.get(mat.specularKey), THREE.NoColorSpace);
            if (tex) {
              stdMat.roughnessMap = tex;
              disposables.push(tex);
            }
          }
        }

        disposables.push(stdMat);
        slot = materialsArray.length;
        materialsArray.push(stdMat);
        matSlotById.set(sub.matId, slot);
      }

      geom.addGroup(sub.firstIndex, sub.numIndices, slot);
    }

    if (materialsArray.length === 0) {
      const fallbackMat = new THREE.MeshStandardMaterial({
        name: "Material_0",
        side: THREE.DoubleSide,
      });
      disposables.push(fallbackMat);
      materialsArray.push(fallbackMat);
    }

    const mesh = new THREE.Mesh(geom, materialsArray.length === 1 ? materialsArray[0] : materialsArray);
    mesh.name = model?.name || "Costume";
    group.add(mesh);

    const exporter = new GLTFExporter();
    const glbArrayBuffer = await exporter.parseAsync(group, { binary: true });
    return new Blob([glbArrayBuffer], { type: "model/gltf-binary" });
  } finally {
    for (const item of disposables) {
      item.dispose();
    }
  }
}

function extractTexturePixels(tex) {
  const img = tex?.image;
  if (!img) return null;

  const width = img.width || img.naturalWidth || img.videoWidth || 0;
  const height = img.height || img.naturalHeight || img.videoHeight || 0;
  if (width <= 0 || height <= 0) return null;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");

  if (img.data && !("tagName" in img) && typeof ImageBitmap !== "undefined" && !(img instanceof ImageBitmap)) {
    const imgData = new ImageData(new Uint8ClampedArray(img.data), width, height);
    ctx.putImageData(imgData, 0, 0);
    if (tex.flipY) {
      const flipped = document.createElement("canvas");
      flipped.width = width;
      flipped.height = height;
      const fctx = flipped.getContext("2d");
      fctx.translate(0, height);
      fctx.scale(1, -1);
      fctx.drawImage(canvas, 0, 0);
      return { width, height, rgba: new Uint8ClampedArray(fctx.getImageData(0, 0, width, height).data) };
    }
    return { width, height, rgba: new Uint8ClampedArray(imgData.data) };
  }

  if (tex.flipY) {
    ctx.translate(0, height);
    ctx.scale(1, -1);
  }
  ctx.drawImage(img, 0, 0, width, height);
  const out = ctx.getImageData(0, 0, width, height);
  return { width, height, rgba: new Uint8ClampedArray(out.data) };
}

function disposeSceneResources(root) {
  if (!root) return;
  const seenMats = new Set();
  const seenTexs = new Set();

  root.traverse((obj) => {
    if (obj.geometry) obj.geometry.dispose();
    const mats = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
    for (const m of mats) {
      if (!m || seenMats.has(m)) continue;
      seenMats.add(m);
      for (const val of Object.values(m)) {
        if (val && val.isTexture && !seenTexs.has(val)) {
          seenTexs.add(val);
          val.dispose();
        }
      }
      m.dispose();
    }
  });
}

/**
 * Parse a binary glTF 2.0 (.glb) buffer back into CryEngine Z-up model geometry & embedded textures.
 */
export async function parseGlbToModelData(glbBuffer, existingModel = null) {
  const arrayBuffer = ArrayBuffer.isView(glbBuffer)
    ? glbBuffer.buffer.slice(glbBuffer.byteOffset, glbBuffer.byteOffset + glbBuffer.byteLength)
    : glbBuffer;

  const loader = new GLTFLoader();
  const gltf = await loader.parseAsync(arrayBuffer, "");

  try {
    gltf.scene.updateWorldMatrix(true, true);

    const meshes = [];
    gltf.scene.traverse((obj) => {
      if (obj.isMesh && obj.geometry) {
        meshes.push(obj);
      }
    });

    if (meshes.length === 0) {
      throw new Error("GLB contains no mesh geometry");
    }

    const resolver = createMaterialResolver(existingModel);
    const threeMatToId = new Map(); // THREE.Material -> matId
    const extractedKeys = new Set(); // `${matId}:${mapKind}`
    const embeddedTextures = [];

    const resolveThreeMaterial = (threeMat) => {
      if (threeMat && threeMatToId.has(threeMat)) {
        return threeMatToId.get(threeMat);
      }
      const matName = threeMat?.name || "";
      const matId = resolver.resolve(matName);
      if (threeMat) {
        threeMatToId.set(threeMat, matId);
        const displayMatName = resolver.materialNames[matId] || `Material_${matId}`;

        const candidates = [
          { mapKind: "Diffuse", tex: threeMat.map },
          { mapKind: "Normalmap", tex: threeMat.normalMap },
          { mapKind: "Specular", tex: threeMat.roughnessMap || threeMat.metalnessMap },
        ];
        for (const { mapKind, tex } of candidates) {
          if (!tex) continue;
          const dedupKey = `${matId}:${mapKind}`;
          if (extractedKeys.has(dedupKey)) continue;
          const pixels = extractTexturePixels(tex);
          if (pixels) {
            extractedKeys.add(dedupKey);
            embeddedTextures.push({
              matId,
              mapKind,
              name: tex.name || `${displayMatName}_${mapKind.toLowerCase()}.png`,
              width: pixels.width,
              height: pixels.height,
              rgba: pixels.rgba,
            });
          }
        }
      }
      return matId;
    };

    const outPos = [];
    const outNrm = [];
    const outUv = [];
    const missingNormalVerts = [];
    const buckets = new Map(); // matId -> number[]

    const tmpPos = new THREE.Vector3();
    const tmpNrm = new THREE.Vector3();
    const normalMatrix = new THREE.Matrix3();

    for (const mesh of meshes) {
      const geom = mesh.geometry;
      const posAttr = geom.getAttribute("position");
      if (!posAttr || posAttr.count === 0) continue;

      const nrmAttr = geom.getAttribute("normal");
      const uvAttr = geom.getAttribute("uv");
      const indexAttr = geom.getIndex();

      const vertBase = outPos.length / 3;
      const worldMat = mesh.matrixWorld;
      normalMatrix.getNormalMatrix(worldMat);

      for (let i = 0; i < posAttr.count; i++) {
        tmpPos.fromBufferAttribute(posAttr, i).applyMatrix4(worldMat);
        // glTF Y-up (x, y, z) -> CryEngine Z-up (x, -z, y)
        outPos.push(tmpPos.x, -tmpPos.z, tmpPos.y);

        if (nrmAttr) {
          tmpNrm.fromBufferAttribute(nrmAttr, i).applyMatrix3(normalMatrix);
          const len = tmpNrm.length();
          if (len > 1e-6) {
            tmpNrm.divideScalar(len);
            outNrm.push(tmpNrm.x, -tmpNrm.z, tmpNrm.y);
          } else {
            outNrm.push(0, 0, 0);
            missingNormalVerts.push(vertBase + i);
          }
        } else {
          outNrm.push(0, 0, 0);
          missingNormalVerts.push(vertBase + i);
        }

        if (uvAttr) {
          outUv.push(uvAttr.getX(i), uvAttr.getY(i));
        } else {
          outUv.push(0, 0);
        }
      }

      const totalGeomIndices = indexAttr ? indexAttr.count : posAttr.count;
      const groups = geom.groups && geom.groups.length > 0
        ? geom.groups
        : [{ start: 0, count: totalGeomIndices, materialIndex: 0 }];

      for (const grp of groups) {
        const start = Math.max(0, grp.start);
        const end = Math.min(totalGeomIndices, grp.start + grp.count);
        if (end <= start) continue;

        const threeMat = Array.isArray(mesh.material)
          ? (mesh.material[grp.materialIndex] ?? mesh.material[0])
          : mesh.material;
        const matId = resolveThreeMaterial(threeMat);

        let list = buckets.get(matId);
        if (!list) {
          list = [];
          buckets.set(matId, list);
        }
        for (let k = start; k < end; k++) {
          const localIdx = indexAttr ? indexAttr.getX(k) : k;
          list.push(vertBase + localIdx);
        }
      }
    }

    const numVerts = outPos.length / 3;
    const positions = new Float32Array(outPos);
    const uvs = new Float32Array(outUv);
    let normals = new Float32Array(outNrm);
    const { indices, subsets } = buildSubsetsFromBuckets(buckets);

    let allNormalsZero = true;
    for (let i = 0; i < normals.length; i += 3) {
      if (Math.hypot(normals[i], normals[i + 1], normals[i + 2]) > 1e-6) {
        allNormalsZero = false;
        break;
      }
    }

    if (allNormalsZero || missingNormalVerts.length === numVerts) {
      normals = computeNormals(positions, indices);
    } else if (missingNormalVerts.length > 0) {
      const computed = computeNormals(positions, indices);
      for (const vi of missingNormalVerts) {
        normals[vi * 3] = computed[vi * 3];
        normals[vi * 3 + 1] = computed[vi * 3 + 1];
        normals[vi * 3 + 2] = computed[vi * 3 + 2];
      }
    }

    const tangents = computeTangents(positions, normals, uvs, indices);
    const { bboxMin, bboxMax } = computeBoundingBox(positions);

    return {
      numVerts,
      numIndices: indices.length,
      positions,
      normals,
      uvs,
      tangents,
      indices,
      subsets,
      bboxMin,
      bboxMax,
      materialNames: resolver.materialNames,
      embeddedTextures,
    };
  } finally {
    disposeSceneResources(gltf.scene);
  }
}

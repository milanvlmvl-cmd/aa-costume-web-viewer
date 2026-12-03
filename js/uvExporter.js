/**
 * Pure-JS UV layout exporter for CryEngine .chr models.
 * Renders transparent PNG UV wireframes (suitable for GIMP/Photoshop overlays)
 * at each material's native texture resolution.
 */

export const UV_PALETTE = [
  "#22d3ee",
  "#fbbf24",
  "#fb7185",
  "#4ade80",
  "#a78bfa",
  "#fb923c",
  "#38bdf8",
  "#f472b6",
];

const MIN_UV_RES = 512;
const MAX_UV_RES = 4096;

/**
 * Sanitize a material name or identifier into a safe filename segment.
 */
export function sanitizeFilePart(str) {
  const cleaned = String(str ?? "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "mat";
}

function clampUvResolution(width, height) {
  let w = Math.round(width);
  let h = Math.round(height);
  if (!(w > 0 && h > 0)) {
    return { width: 2048, height: 2048 };
  }

  const minDim = Math.min(w, h);
  if (minDim < MIN_UV_RES) {
    const scale = MIN_UV_RES / minDim;
    w = Math.round(w * scale);
    h = Math.round(h * scale);
  }

  const maxDim = Math.max(w, h);
  if (maxDim > MAX_UV_RES) {
    const scale = MAX_UV_RES / maxDim;
    w = Math.round(w * scale);
    h = Math.round(h * scale);
  }

  return {
    width: Math.max(MIN_UV_RES, Math.min(MAX_UV_RES, w)),
    height: Math.max(MIN_UV_RES, Math.min(MAX_UV_RES, h)),
  };
}

function createCanvas(width, height) {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(width, height);
  }
  throw new Error("Canvas creation is not supported in this environment");
}

function canvasToPngBlob(canvas) {
  if (typeof canvas.toBlob === "function") {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Failed to encode canvas to PNG Blob"));
      }, "image/png");
    });
  }
  if (typeof canvas.convertToBlob === "function") {
    return canvas.convertToBlob({ type: "image/png" });
  }
  return Promise.reject(new Error("Canvas PNG export is not supported in this environment"));
}

/**
 * Determine the target UV export resolution for a material (or the whole model).
 * Clamps dimensions to [512, 4096] while preserving aspect ratio where possible.
 */
export function getMaterialUvResolution(model, matIndex, fallbackSize = 2048) {
  const textures = model?.textures;
  const materials = model?.materials;

  if (matIndex !== null && matIndex !== undefined) {
    const mat = materials?.[matIndex];
    if (mat && textures) {
      const keys = [mat.diffuseKey, mat.normalKey, mat.specularKey];
      for (const key of keys) {
        if (!key) continue;
        const asset = textures.get(key);
        if (asset && asset.width > 0 && asset.height > 0) {
          return clampUvResolution(asset.width, asset.height);
        }
      }
    }
    return { width: fallbackSize, height: fallbackSize };
  }

  if (textures && textures.size > 0) {
    const diffuseKeys = new Set();
    if (materials) {
      for (const mat of materials) {
        if (mat?.diffuseKey) diffuseKeys.add(mat.diffuseKey);
      }
    }

    const pickLargest = (predicate) => {
      let best = null;
      let bestArea = -1;
      let bestMaxDim = -1;
      for (const asset of textures.values()) {
        if (!asset || !(asset.width > 0 && asset.height > 0)) continue;
        if (!predicate(asset)) continue;
        const area = asset.width * asset.height;
        const maxDim = Math.max(asset.width, asset.height);
        if (area > bestArea || (area === bestArea && maxDim > bestMaxDim)) {
          best = asset;
          bestArea = area;
          bestMaxDim = maxDim;
        }
      }
      return best;
    };

    const bestDiffuse = pickLargest(
      (asset) => asset.mapKind?.toLowerCase() === "diffuse" || diffuseKeys.has(asset.key)
    );
    if (bestDiffuse) {
      return clampUvResolution(bestDiffuse.width, bestDiffuse.height);
    }

    const bestAny = pickLargest(() => true);
    if (bestAny) {
      return clampUvResolution(bestAny.width, bestAny.height);
    }
  }

  return { width: fallbackSize, height: fallbackSize };
}

/**
 * Draw UV wireframe layout for a model (all non-Cut materials or a specific matIndex)
 * onto an existing 2D canvas.
 */
export function drawUvLayoutToCanvas(canvas, model, options = {}) {
  const {
    matIndex = null,
    backdropAsset = null,
    backdropOpacity = 0.45,
    backgroundColor = null,
    lineWidth = 1.0,
    fillAlpha = 0.08,
    showGrid = false,
  } = options;

  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, w, h);

  if (backgroundColor !== null && backgroundColor !== undefined) {
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, w, h);
  }

  if (backdropAsset?.rgba && backdropAsset.width > 0 && backdropAsset.height > 0) {
    const tmp = createCanvas(backdropAsset.width, backdropAsset.height);
    const tmpCtx = tmp.getContext("2d");
    const imgData = new ImageData(
      new Uint8ClampedArray(backdropAsset.rgba),
      backdropAsset.width,
      backdropAsset.height
    );
    tmpCtx.putImageData(imgData, 0, 0);
    ctx.globalAlpha = backdropOpacity;
    ctx.drawImage(tmp, 0, 0, w, h);
    ctx.globalAlpha = 1;
  }

  if (showGrid) {
    ctx.save();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
    ctx.lineWidth = Math.max(1, w / 1024);
    ctx.beginPath();
    for (let i = 1; i < 4; i++) {
      const gx = (w * i) / 4;
      const gy = (h * i) / 4;
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.moveTo(0, gy);
      ctx.lineTo(w, gy);
    }
    ctx.stroke();
    ctx.strokeRect(0, 0, w, h);
    ctx.restore();
  }

  const subsets = model?.subsets;
  const indices = model?.indices;
  const uvs = model?.uvs;
  const materials = model?.materials;
  if (!subsets || !indices || !uvs) {
    ctx.globalAlpha = 1;
    return;
  }

  const filterByMat = matIndex !== null && matIndex !== undefined;
  const scaledLineWidth = Math.max(1, (w / 1024) * lineWidth);

  for (const sub of subsets) {
    if (!sub || sub.numIndices <= 0) continue;

    if (filterByMat) {
      if (sub.matId !== matIndex) continue;
    } else if (materials?.[sub.matId]?.isCut === true) {
      continue;
    }

    const colorIdx = ((sub.matId % UV_PALETTE.length) + UV_PALETTE.length) % UV_PALETTE.length;
    const color = UV_PALETTE[colorIdx];
    const first = sub.firstIndex ?? 0;
    const end = Math.min(first + sub.numIndices, indices.length);

    ctx.beginPath();
    for (let i = first; i + 2 < end; i += 3) {
      const i0 = indices[i] * 2;
      const i1 = indices[i + 1] * 2;
      const i2 = indices[i + 2] * 2;
      if (i0 + 1 >= uvs.length || i1 + 1 >= uvs.length || i2 + 1 >= uvs.length) continue;

      const x0 = uvs[i0] * w;
      const y0 = uvs[i0 + 1] * h;
      const x1 = uvs[i1] * w;
      const y1 = uvs[i1 + 1] * h;
      const x2 = uvs[i2] * w;
      const y2 = uvs[i2 + 1] * h;

      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.closePath();
    }

    if (fillAlpha > 0) {
      ctx.globalAlpha = fillAlpha;
      ctx.fillStyle = color;
      ctx.fill();
    }

    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = scaledLineWidth;
    ctx.lineJoin = "round";
    ctx.stroke();
  }

  ctx.globalAlpha = 1;
}

/**
 * Render a model's UV wireframe layout into a PNG Blob.
 */
export async function renderUvMapPngBlob(model, options = {}) {
  const matIndex = options.matIndex ?? null;
  let width;
  let height;

  if (options.width > 0 && options.height > 0) {
    width = options.width;
    height = options.height;
  } else if (options.size > 0) {
    width = options.size;
    height = options.size;
  } else {
    ({ width, height } = getMaterialUvResolution(model, matIndex));
  }

  const canvas = createCanvas(width, height);
  drawUvLayoutToCanvas(canvas, model, {
    ...options,
    backgroundColor: options.backgroundColor ?? null,
  });

  return canvasToPngBlob(canvas);
}

/**
 * Render the combined UV map plus one UV map per non-Cut material with geometry.
 * Returns Array<{ fileName, matIndex, label, blob, width, height }>.
 */
export async function renderAllUvMaps(model, { size = null } = {}) {
  const results = [];
  const fixedSize = typeof size === "number" && size > 0 ? size : null;

  const resolveDims = (matIndex) =>
    fixedSize !== null
      ? { width: fixedSize, height: fixedSize }
      : getMaterialUvResolution(model, matIndex);

  const allDims = resolveDims(null);
  const allBlob = await renderUvMapPngBlob(model, {
    matIndex: null,
    width: allDims.width,
    height: allDims.height,
  });
  results.push({
    fileName: `${model.name}_uv_all.png`,
    matIndex: null,
    label: "All Materials",
    blob: allBlob,
    width: allDims.width,
    height: allDims.height,
  });

  const activeMatIds = new Set();
  for (const sub of model?.subsets ?? []) {
    if (sub && sub.numIndices > 0) {
      activeMatIds.add(sub.matId);
    }
  }

  for (const mat of model?.materials ?? []) {
    if (!mat || mat.isCut === true) continue;
    if (!activeMatIds.has(mat.index)) continue;

    const dims = resolveDims(mat.index);
    const blob = await renderUvMapPngBlob(model, {
      matIndex: mat.index,
      width: dims.width,
      height: dims.height,
    });
    results.push({
      fileName: `${model.name}_uv_mat${mat.index}_${sanitizeFilePart(mat.name)}.png`,
      matIndex: mat.index,
      label: mat.name,
      blob,
      width: dims.width,
      height: dims.height,
    });
  }

  return results;
}

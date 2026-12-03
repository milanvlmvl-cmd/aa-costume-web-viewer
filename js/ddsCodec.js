/**
 * Pure-JS DDS (DXT1/BC1, DXT5/BC3, uncompressed RGBA) decoder AND
 * CryEngine-compliant DXT1/BC1 DDS encoder ("FYRC" + "CExtCEnd" + mip chain).
 */

const CRY_NORMALMAP = 0x40;
const CRY_SRGB = 0x800;

function decodeRgb565(c) {
  const r = (c >> 11) & 31;
  const g = (c >> 5) & 63;
  const b = c & 31;
  return [
    (r << 3) | (r >> 2),
    (g << 2) | (g >> 4),
    (b << 3) | (b >> 2),
  ];
}

function encodeRgb565(r, g, b) {
  const r5 = Math.max(0, Math.min(31, Math.round((r * 31) / 255)));
  const g6 = Math.max(0, Math.min(63, Math.round((g * 63) / 255)));
  const b5 = Math.max(0, Math.min(31, Math.round((b * 31) / 255)));
  return (r5 << 11) | (g6 << 5) | b5;
}

export function decodeDds(buffer) {
  const dv = new DataView(buffer);
  if (buffer.byteLength < 128 || dv.getUint32(0, true) !== 0x20534444) {
    throw new Error("Not a valid DDS file");
  }
  const height = dv.getUint32(12, true);
  const width = dv.getUint32(16, true);
  const pfFlags = dv.getUint32(80, true);
  const fourcc = String.fromCharCode(
    dv.getUint8(84), dv.getUint8(85), dv.getUint8(86), dv.getUint8(87)
  );

  const rgba = new Uint8ClampedArray(width * height * 4);

  if (pfFlags & 0x4) {
    // FourCC compressed
    if (fourcc === "DXT1") {
      decodeBc1(dv, 128, width, height, rgba);
    } else if (fourcc === "DXT5") {
      decodeBc3(dv, 128, width, height, rgba);
    } else {
      throw new Error(`Unsupported DDS FourCC: ${fourcc}`);
    }
  } else if (pfFlags & 0x40) {
    // Uncompressed RGB/RGBA
    const bpp = dv.getUint32(88, true);
    const bytesPerPx = bpp / 8;
    const src = new Uint8Array(buffer, 128);
    for (let i = 0; i < width * height; i++) {
      const s = i * bytesPerPx;
      rgba[i * 4] = src[s + 2] ?? 0;
      rgba[i * 4 + 1] = src[s + 1] ?? 0;
      rgba[i * 4 + 2] = src[s] ?? 0;
      rgba[i * 4 + 3] = bytesPerPx >= 4 ? src[s + 3] : 255;
    }
  } else {
    throw new Error("Unsupported DDS pixel format");
  }

  return { width, height, rgba, fourcc };
}

function decodeBc1(dv, offset, width, height, out) {
  const bw = Math.max(1, (width + 3) >> 2);
  const bh = Math.max(1, (height + 3) >> 2);
  let pos = offset;

  const pal = new Uint8Array(16);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const c0 = dv.getUint16(pos, true);
      const c1 = dv.getUint16(pos + 2, true);
      const bits = dv.getUint32(pos + 4, true);
      pos += 8;

      const [r0, g0, b0] = decodeRgb565(c0);
      const [r1, g1, b1] = decodeRgb565(c1);
      pal[0] = r0; pal[1] = g0; pal[2] = b0; pal[3] = 255;
      pal[4] = r1; pal[5] = g1; pal[6] = b1; pal[7] = 255;

      if (c0 > c1) {
        pal[8] = (2 * r0 + r1 + 1) / 3;
        pal[9] = (2 * g0 + g1 + 1) / 3;
        pal[10] = (2 * b0 + b1 + 1) / 3;
        pal[11] = 255;
        pal[12] = (r0 + 2 * r1 + 1) / 3;
        pal[13] = (g0 + 2 * g1 + 1) / 3;
        pal[14] = (b0 + 2 * b1 + 1) / 3;
        pal[15] = 255;
      } else {
        pal[8] = (r0 + r1) >> 1;
        pal[9] = (g0 + g1) >> 1;
        pal[10] = (b0 + b1) >> 1;
        pal[11] = 255;
        pal[12] = 0; pal[13] = 0; pal[14] = 0; pal[15] = 0;
      }

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const idx = ((bits >>> ((py * 4 + px) * 2)) & 3) * 4;
          const dst = (y * width + x) * 4;
          out[dst] = pal[idx];
          out[dst + 1] = pal[idx + 1];
          out[dst + 2] = pal[idx + 2];
          out[dst + 3] = pal[idx + 3];
        }
      }
    }
  }
}

function decodeBc3(dv, offset, width, height, out) {
  const bw = Math.max(1, (width + 3) >> 2);
  const bh = Math.max(1, (height + 3) >> 2);
  let pos = offset;

  const alphaPal = new Uint8Array(8);
  const pal = new Uint8Array(12);

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const a0 = dv.getUint8(pos);
      const a1 = dv.getUint8(pos + 1);
      // 48-bit alpha index table (low 32 + high 16)
      const aLo = dv.getUint32(pos + 2, true);
      const aHi = dv.getUint16(pos + 6, true);

      alphaPal[0] = a0;
      alphaPal[1] = a1;
      if (a0 > a1) {
        for (let k = 1; k <= 6; k++) {
          alphaPal[k + 1] = Math.round(((7 - k) * a0 + k * a1) / 7);
        }
      } else {
        for (let k = 1; k <= 4; k++) {
          alphaPal[k + 1] = Math.round(((5 - k) * a0 + k * a1) / 5);
        }
        alphaPal[6] = 0;
        alphaPal[7] = 255;
      }

      const c0 = dv.getUint16(pos + 8, true);
      const c1 = dv.getUint16(pos + 10, true);
      const cBits = dv.getUint32(pos + 12, true);
      pos += 16;

      const [r0, g0, b0] = decodeRgb565(c0);
      const [r1, g1, b1] = decodeRgb565(c1);
      pal[0] = r0; pal[1] = g0; pal[2] = b0;
      pal[3] = r1; pal[4] = g1; pal[5] = b1;
      pal[6] = (2 * r0 + r1 + 1) / 3;
      pal[7] = (2 * g0 + g1 + 1) / 3;
      pal[8] = (2 * b0 + b1 + 1) / 3;
      pal[9] = (r0 + 2 * r1 + 1) / 3;
      pal[10] = (g0 + 2 * g1 + 1) / 3;
      pal[11] = (b0 + 2 * b1 + 1) / 3;

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const pIdx = py * 4 + px;
          const cIdx = ((cBits >>> (pIdx * 2)) & 3) * 3;
          const bitPos = pIdx * 3;
          let aIdx;
          if (bitPos <= 29) {
            aIdx = (aLo >>> bitPos) & 7;
          } else if (bitPos >= 32) {
            aIdx = (aHi >>> (bitPos - 32)) & 7;
          } else {
            const loBits = aLo >>> bitPos;
            const hiBits = aHi << (32 - bitPos);
            aIdx = (loBits | hiBits) & 7;
          }
          const dst = (y * width + x) * 4;
          out[dst] = pal[cIdx];
          out[dst + 1] = pal[cIdx + 1];
          out[dst + 2] = pal[cIdx + 2];
          out[dst + 3] = alphaPal[aIdx];
        }
      }
    }
  }
}

export function rgbaToPngBlob(rgba, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Canvas toBlob failed"));
    }, "image/png");
  });
}

export async function decodeImageBlob(blob, fileName = "") {
  if (fileName.toLowerCase().endsWith(".dds")) {
    const buf = await blob.arrayBuffer();
    return decodeDds(buf);
  }
  const bmp = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bmp, 0, 0);
  const imgData = ctx.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close();
  return { width: imgData.width, height: imgData.height, rgba: imgData.data };
}

/**
 * Fast CryEngine-compliant DXT1/BC1 DDS encoder with mip chain down to 8x4,
 * "FYRC" tag at offset 124, CryEngine image flags at offset 36, and "CExtCEnd" trailer.
 */
export function encodeCryDds(rgba, width, height, mapKind = "Diffuse") {
  const isNormal = mapKind.toLowerCase().includes("normal");
  let hasAlpha = false;
  if (!isNormal) {
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] < 128) {
        hasAlpha = true;
        break;
      }
    }
  }

  // Build mip chain down to 8x4
  const levels = [];
  let curW = width;
  let curH = height;
  let curData = rgba;
  const minW = width >= 8 ? 8 : 1;
  const minH = height >= 4 ? 4 : 1;

  while (true) {
    levels.push({ w: curW, h: curH, rgba: curData });
    if (curW <= minW && curH <= minH) break;
    const nw = Math.max(1, curW >> 1);
    const nh = Math.max(1, curH >> 1);
    curData = downsample2x(curData, curW, curH, nw, nh, isNormal);
    curW = nw;
    curH = nh;
  }

  const encodedBlocks = levels.map((lv) => encodeBc1Level(lv.rgba, lv.w, lv.h, hasAlpha));
  const dataSize = encodedBlocks.reduce((s, b) => s + b.byteLength, 0);

  const out = new Uint8Array(128 + dataSize + 8);
  const dv = new DataView(out.buffer);
  const flags = 0x1 | 0x2 | 0x4 | 0x1000 | (levels.length > 1 ? 0x20000 : 0);
  const caps = 0x1000 | (levels.length > 1 ? 0x8 | 0x400000 : 0);

  // "DDS "
  out.set([0x44, 0x44, 0x53, 0x20], 0);
  dv.setUint32(4, 124, true);
  dv.setUint32(8, flags, true);
  dv.setUint32(12, height, true);
  dv.setUint32(16, width, true);
  dv.setUint32(28, levels.length, true);
  dv.setUint32(36, isNormal ? CRY_NORMALMAP : CRY_SRGB, true);
  dv.setUint32(76, 32, true);
  dv.setUint32(80, 0x4, true);
  // "DXT1"
  out.set([0x44, 0x58, 0x54, 0x31], 84);
  dv.setUint32(108, caps, true);
  // "FYRC"
  out.set([0x46, 0x59, 0x52, 0x43], 124);

  let off = 128;
  for (const blk of encodedBlocks) {
    out.set(blk, off);
    off += blk.byteLength;
  }
  // "CExtCEnd"
  out.set([0x43, 0x45, 0x78, 0x74, 0x43, 0x45, 0x6e, 0x64], off);
  return out;
}

function downsample2x(src, sw, sh, dw, dh, isNormal) {
  const dst = new Uint8ClampedArray(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const sy0 = Math.min(sh - 1, y * 2);
    const sy1 = Math.min(sh - 1, y * 2 + 1);
    for (let x = 0; x < dw; x++) {
      const sx0 = Math.min(sw - 1, x * 2);
      const sx1 = Math.min(sw - 1, x * 2 + 1);
      const i00 = (sy0 * sw + sx0) * 4;
      const i10 = (sy0 * sw + sx1) * 4;
      const i01 = (sy1 * sw + sx0) * 4;
      const i11 = (sy1 * sw + sx1) * 4;
      const d = (y * dw + x) * 4;
      if (isNormal) {
        let nx = (src[i00] + src[i10] + src[i01] + src[i11]) / 510.0 - 2.0;
        let ny = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1]) / 510.0 - 2.0;
        let nz = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2]) / 510.0 - 2.0;
        const l = Math.hypot(nx, ny, nz) || 1.0;
        dst[d] = Math.round(((nx / l) * 0.5 + 0.5) * 255);
        dst[d + 1] = Math.round(((ny / l) * 0.5 + 0.5) * 255);
        dst[d + 2] = Math.round(((nz / l) * 0.5 + 0.5) * 255);
        dst[d + 3] = 255;
      } else {
        dst[d] = (src[i00] + src[i10] + src[i01] + src[i11] + 2) >> 2;
        dst[d + 1] = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1] + 2) >> 2;
        dst[d + 2] = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2] + 2) >> 2;
        dst[d + 3] = (src[i00 + 3] + src[i10 + 3] + src[i01 + 3] + src[i11 + 3] + 2) >> 2;
      }
    }
  }
  return dst;
}

function encodeBc1Level(rgba, width, height, useAlpha) {
  const bw = Math.max(1, (width + 3) >> 2);
  const bh = Math.max(1, (height + 3) >> 2);
  const out = new Uint8Array(bw * bh * 8);
  const dv = new DataView(out.buffer);
  let pos = 0;

  const pxR = new Uint8Array(16);
  const pxG = new Uint8Array(16);
  const pxB = new Uint8Array(16);
  const pxA = new Uint8Array(16);

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      let minR = 255, minG = 255, minB = 255;
      let maxR = 0, maxG = 0, maxB = 0;
      let blockTransparent = false;

      for (let py = 0; py < 4; py++) {
        const y = Math.min(height - 1, by * 4 + py);
        for (let px = 0; px < 4; px++) {
          const x = Math.min(width - 1, bx * 4 + px);
          const s = (y * width + x) * 4;
          const idx = py * 4 + px;
          const r = rgba[s], g = rgba[s + 1], b = rgba[s + 2], a = rgba[s + 3];
          pxR[idx] = r; pxG[idx] = g; pxB[idx] = b; pxA[idx] = a;
          if (useAlpha && a < 128) {
            blockTransparent = true;
          } else {
            if (r < minR) minR = r; if (r > maxR) maxR = r;
            if (g < minG) minG = g; if (g > maxG) maxG = g;
            if (b < minB) minB = b; if (b > maxB) maxB = b;
          }
        }
      }

      // Inset bounding box slightly for cleaner gradients
      const inR = (maxR - minR) >> 4;
      const inG = (maxG - minG) >> 4;
      const inB = (maxB - minB) >> 4;
      let c0 = encodeRgb565(maxR - inR, maxG - inG, maxB - inB);
      let c1 = encodeRgb565(minR + inR, minG + inG, minB + inB);

      if (blockTransparent) {
        if (c0 > c1) [c0, c1] = [c1, c0];
      } else {
        if (c0 < c1) [c0, c1] = [c1, c0];
        if (c0 === c1) c0 = c0 < 0xFFFF ? c0 + 1 : c0;
      }

      const [r0, g0, b0] = decodeRgb565(c0);
      const [r1, g1, b1] = decodeRgb565(c1);
      const pal = blockTransparent
        ? [
            [r0, g0, b0],
            [r1, g1, b1],
            [(r0 + r1) >> 1, (g0 + g1) >> 1, (b0 + b1) >> 1],
          ]
        : [
            [r0, g0, b0],
            [r1, g1, b1],
            [(2 * r0 + r1 + 1) / 3, (2 * g0 + g1 + 1) / 3, (2 * b0 + b1 + 1) / 3],
            [(r0 + 2 * r1 + 1) / 3, (g0 + 2 * g1 + 1) / 3, (b0 + 2 * b1 + 1) / 3],
          ];

      let bits = 0;
      for (let i = 0; i < 16; i++) {
        let best = 0;
        if (blockTransparent && pxA[i] < 128) {
          best = 3;
        } else {
          let bestErr = 1e9;
          for (let p = 0; p < pal.length; p++) {
            const dr = pxR[i] - pal[p][0];
            const dg = pxG[i] - pal[p][1];
            const db = pxB[i] - pal[p][2];
            const err = dr * dr + dg * dg + db * db;
            if (err < bestErr) {
              bestErr = err;
              best = p;
            }
          }
        }
        bits |= best << (i * 2);
      }

      dv.setUint16(pos, c0, true);
      dv.setUint16(pos + 2, c1, true);
      dv.setUint32(pos + 4, bits >>> 0, true);
      pos += 8;
    }
  }
  return out;
}

/**
 * Pure-JS CryEngine 0x745 (.chr / .cgf) binary mesh parser.
 * Reads positions, normals, UVs, tangents, triangle indices, and material subsets
 * directly from raw ArcheAge .chr ArrayBuffers with zero server-side conversion.
 */

const CHUNK_MESH = 0xCCCC0000;
const CHUNK_SOURCE_INFO = 0xCCCC0013;
const CHUNK_DATA_STREAM = 0xCCCC0016;
const CHUNK_MESH_SUBSETS = 0xCCCC0017;

const STREAM_POSITIONS = 0;
const STREAM_NORMALS = 1;
const STREAM_TEXCOORDS = 2;
const STREAM_INDICES = 5;
const STREAM_TANGENTS = 6;

export function parseChr(buffer) {
  const dv = new DataView(buffer);
  if (buffer.byteLength < 24) {
    throw new Error("File too small to be a CryTek .chr");
  }

  // Check "CryTek\0\0"
  const sig = String.fromCharCode(
    dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3),
    dv.getUint8(4), dv.getUint8(5), dv.getUint8(6), dv.getUint8(7)
  );
  if (sig !== "CryTek\0\0") {
    throw new Error("Invalid signature: not a CryTek chunk file");
  }

  const version = dv.getUint32(12, true);
  if (version !== 0x745) {
    throw new Error(`Unsupported CryTek chunk version 0x${version.toString(16)}`);
  }

  const tableOffset = dv.getUint32(16, true);
  const chunkCount = dv.getUint32(tableOffset, true);

  const chunksById = new Map();
  let meshChunk = null;

  for (let i = 0; i < chunkCount; i++) {
    const base = tableOffset + 4 + i * 20;
    const type = dv.getUint32(base, true);
    const cver = dv.getUint32(base + 4, true);
    const offset = dv.getUint32(base + 8, true);
    const id = dv.getUint32(base + 12, true);
    const size = dv.getUint32(base + 16, true);

    const hasHeader = type !== CHUNK_SOURCE_INFO;
    const bodyOffset = hasHeader ? offset + 16 : offset;
    const bodySize = hasHeader ? size - 16 : size;

    const rec = { type, version: cver, id, bodyOffset, bodySize };
    chunksById.set(id, rec);
    if (type === CHUNK_MESH && !meshChunk) {
      meshChunk = rec;
    }
  }

  if (!meshChunk) {
    throw new Error("No Mesh chunk (0xCCCC0000) found in .chr");
  }

  // Parse Mesh chunk body
  const mOff = meshChunk.bodyOffset;
  const numVerts = dv.getInt32(mOff + 8, true);
  const numIndices = dv.getInt32(mOff + 12, true);
  const subsetsChunkId = dv.getInt32(mOff + 20, true);

  const streamChunkIds = new Int32Array(16);
  for (let i = 0; i < 16; i++) {
    streamChunkIds[i] = dv.getInt32(mOff + 28 + i * 4, true);
  }

  const bboxMin = [
    dv.getFloat32(mOff + 108, true),
    dv.getFloat32(mOff + 112, true),
    dv.getFloat32(mOff + 116, true),
  ];
  const bboxMax = [
    dv.getFloat32(mOff + 120, true),
    dv.getFloat32(mOff + 124, true),
    dv.getFloat32(mOff + 128, true),
  ];

  function readStream(streamType) {
    const cid = streamChunkIds[streamType];
    if (!cid || cid <= 0) return null;
    const c = chunksById.get(cid);
    if (!c || c.type !== CHUNK_DATA_STREAM) return null;
    const o = c.bodyOffset;
    const count = dv.getUint32(o + 8, true);
    const esize = dv.getUint32(o + 12, true);
    return { count, esize, dataOffset: o + 24 };
  }

  // Positions (N * 3 float32)
  const posS = readStream(STREAM_POSITIONS);
  if (!posS || posS.esize !== 12) {
    throw new Error("Missing or invalid positions stream");
  }
  const positions = new Float32Array(posS.count * 3);
  for (let i = 0; i < posS.count * 3; i++) {
    positions[i] = dv.getFloat32(posS.dataOffset + i * 4, true);
  }

  // Indices (M uint32)
  const idxS = readStream(STREAM_INDICES);
  if (!idxS) {
    throw new Error("Missing indices stream");
  }
  const indices = new Uint32Array(idxS.count);
  if (idxS.esize === 2) {
    for (let i = 0; i < idxS.count; i++) {
      indices[i] = dv.getUint16(idxS.dataOffset + i * 2, true);
    }
  } else if (idxS.esize === 4) {
    for (let i = 0; i < idxS.count; i++) {
      indices[i] = dv.getUint32(idxS.dataOffset + i * 4, true);
    }
  } else {
    throw new Error(`Unsupported index element size ${idxS.esize}`);
  }

  // Normals (N * 3 float32)
  const nrmS = readStream(STREAM_NORMALS);
  let normals;
  if (nrmS && nrmS.esize === 12 && nrmS.count === posS.count) {
    normals = new Float32Array(nrmS.count * 3);
    for (let i = 0; i < nrmS.count * 3; i++) {
      normals[i] = dv.getFloat32(nrmS.dataOffset + i * 4, true);
    }
  } else {
    normals = computeNormals(positions, indices);
  }

  // Texcoords (N * 2 float32)
  const uvS = readStream(STREAM_TEXCOORDS);
  const uvs = new Float32Array(posS.count * 2);
  if (uvS && uvS.esize === 8 && uvS.count === posS.count) {
    for (let i = 0; i < uvS.count * 2; i++) {
      uvs[i] = dv.getFloat32(uvS.dataOffset + i * 4, true);
    }
  }

  // Tangents (N * 4 float32: xyz + handedness w)
  const tanS = readStream(STREAM_TANGENTS);
  let tangents;
  if (tanS && tanS.esize === 16 && tanS.count === posS.count) {
    tangents = new Float32Array(posS.count * 4);
    for (let i = 0; i < posS.count; i++) {
      const o = tanS.dataOffset + i * 16;
      let tx = dv.getInt16(o, true) / 32767.0;
      let ty = dv.getInt16(o + 2, true) / 32767.0;
      let tz = dv.getInt16(o + 4, true) / 32767.0;
      const bx = dv.getInt16(o + 8, true) / 32767.0;
      const by = dv.getInt16(o + 10, true) / 32767.0;
      const bz = dv.getInt16(o + 12, true) / 32767.0;

      const tLen = Math.hypot(tx, ty, tz);
      if (tLen > 1e-6) {
        tx /= tLen;
        ty /= tLen;
        tz /= tLen;
      } else {
        tx = 1;
        ty = 0;
        tz = 0;
      }

      const nx = normals[i * 3];
      const ny = normals[i * 3 + 1];
      const nz = normals[i * 3 + 2];
      // cross(N, T) dot B -> handedness
      const cx = ny * tz - nz * ty;
      const cy = nz * tx - nx * tz;
      const cz = nx * ty - ny * tx;
      const w = (cx * bx + cy * by + cz * bz) < 0 ? -1.0 : 1.0;

      tangents[i * 4] = tx;
      tangents[i * 4 + 1] = ty;
      tangents[i * 4 + 2] = tz;
      tangents[i * 4 + 3] = w;
    }
  } else {
    tangents = computeTangents(positions, normals, uvs, indices);
  }

  // MeshSubsets
  const subsets = [];
  const subChunk = chunksById.get(subsetsChunkId);
  if (subChunk && subChunk.type === CHUNK_MESH_SUBSETS) {
    const o = subChunk.bodyOffset;
    const count = dv.getUint32(o + 4, true);
    for (let i = 0; i < count; i++) {
      const sOff = o + 16 + i * 36;
      subsets.push({
        firstIndex: dv.getInt32(sOff, true),
        numIndices: dv.getInt32(sOff + 4, true),
        firstVert: dv.getInt32(sOff + 8, true),
        numVerts: dv.getInt32(sOff + 12, true),
        matId: dv.getInt32(sOff + 16, true),
      });
    }
  } else {
    subsets.push({
      firstIndex: 0,
      numIndices: indices.length,
      firstVert: 0,
      numVerts: posS.count,
      matId: 0,
    });
  }

  return {
    numVerts: posS.count,
    numIndices: idxS.count,
    positions,
    normals,
    uvs,
    tangents,
    indices,
    subsets,
    bboxMin,
    bboxMax,
  };
}

export function computeNormals(positions, indices) {
  const nrm = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i] * 3;
    const i1 = indices[i + 1] * 3;
    const i2 = indices[i + 2] * 3;
    const ax = positions[i1] - positions[i0];
    const ay = positions[i1 + 1] - positions[i0 + 1];
    const az = positions[i1 + 2] - positions[i0 + 2];
    const bx = positions[i2] - positions[i0];
    const by = positions[i2 + 1] - positions[i0 + 1];
    const bz = positions[i2 + 2] - positions[i0 + 2];
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    nrm[i0] += nx; nrm[i0 + 1] += ny; nrm[i0 + 2] += nz;
    nrm[i1] += nx; nrm[i1 + 1] += ny; nrm[i1 + 2] += nz;
    nrm[i2] += nx; nrm[i2 + 1] += ny; nrm[i2 + 2] += nz;
  }
  for (let i = 0; i < nrm.length; i += 3) {
    const l = Math.hypot(nrm[i], nrm[i + 1], nrm[i + 2]);
    if (l > 1e-8) {
      nrm[i] /= l; nrm[i + 1] /= l; nrm[i + 2] /= l;
    } else {
      nrm[i + 2] = 1;
    }
  }
  return nrm;
}

export function computeTangents(positions, normals, uvs, indices) {
  const vCount = positions.length / 3;
  const tanAcc = new Float32Array(vCount * 3);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i], b = indices[i + 1], c = indices[i + 2];
    const dp1x = positions[b * 3] - positions[a * 3];
    const dp1y = positions[b * 3 + 1] - positions[a * 3 + 1];
    const dp1z = positions[b * 3 + 2] - positions[a * 3 + 2];
    const dp2x = positions[c * 3] - positions[a * 3];
    const dp2y = positions[c * 3 + 1] - positions[a * 3 + 1];
    const dp2z = positions[c * 3 + 2] - positions[a * 3 + 2];
    const du1 = uvs[b * 2] - uvs[a * 2];
    const dv1 = uvs[b * 2 + 1] - uvs[a * 2 + 1];
    const du2 = uvs[c * 2] - uvs[a * 2];
    const dv2 = uvs[c * 2 + 1] - uvs[a * 2 + 1];
    const det = du1 * dv2 - dv1 * du2;
    if (Math.abs(det) < 1e-8) continue;
    const inv = 1.0 / det;
    const tx = (dp1x * dv2 - dp2x * dv1) * inv;
    const ty = (dp1y * dv2 - dp2y * dv1) * inv;
    const tz = (dp1z * dv2 - dp2z * dv1) * inv;
    for (const idx of [a, b, c]) {
      tanAcc[idx * 3] += tx;
      tanAcc[idx * 3 + 1] += ty;
      tanAcc[idx * 3 + 2] += tz;
    }
  }
  const out = new Float32Array(vCount * 4);
  for (let i = 0; i < vCount; i++) {
    const nx = normals[i * 3], ny = normals[i * 3 + 1], nz = normals[i * 3 + 2];
    let tx = tanAcc[i * 3], ty = tanAcc[i * 3 + 1], tz = tanAcc[i * 3 + 2];
    const dot = nx * tx + ny * ty + nz * tz;
    tx -= nx * dot; ty -= ny * dot; tz -= nz * dot;
    const l = Math.hypot(tx, ty, tz);
    if (l > 1e-6) {
      out[i * 4] = tx / l;
      out[i * 4 + 1] = ty / l;
      out[i * 4 + 2] = tz / l;
    } else {
      out[i * 4] = 1;
    }
    out[i * 4 + 3] = 1.0;
  }
  return out;
}

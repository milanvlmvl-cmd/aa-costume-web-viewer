/**
 * Pure-JS ES module for creating and extracting PKZIP archives with zero dependencies.
 * Supports STORE (method 0) and DEFLATE (method 8 via Web Streams CompressionStream/DecompressionStream),
 * UTF-8 filenames (general purpose bit 11 / 0x0800), and IEEE 802.3 CRC-32 verification.
 */

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const COMPRESSED_EXTENSIONS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".zip",
    ".glb",
]);

const textEncoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const latin1Decoder = new TextDecoder("latin1");

/**
 * Precomputed IEEE 802.3 CRC-32 lookup table (reflected polynomial 0xEDB88320).
 */
const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[i] = c >>> 0;
    }
    return table;
})();

/**
 * Normalize an ArrayBuffer or ArrayBufferView into a Uint8Array.
 *
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} input
 * @returns {Uint8Array}
 */
function toUint8Array(input) {
    if (input instanceof Uint8Array) {
        return input;
    }
    if (input instanceof ArrayBuffer) {
        return new Uint8Array(input);
    }
    if (ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new TypeError("Expected a Uint8Array or ArrayBuffer");
}

/**
 * Compute standard IEEE 802.3 CRC-32 over the given bytes.
 *
 * @param {Uint8Array | ArrayBuffer} bytes
 * @returns {number} Unsigned 32-bit CRC-32 integer (`>>> 0`)
 */
export function crc32(bytes) {
    const data = toUint8Array(bytes);
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i++) {
        crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Convert a JS Date into packed MS-DOS time and date 16-bit integers.
 *
 * @param {Date} [date]
 * @returns {{ time: number, date: number }}
 */
function toDosDateTime(date = new Date()) {
    const year = Math.min(2107, Math.max(1980, date.getFullYear()));
    const month = date.getMonth() + 1;
    const day = date.getDate();
    const hours = date.getHours();
    const minutes = date.getMinutes();
    const seconds = date.getSeconds();

    const dosTime =
        ((hours & 0x1f) << 11) |
        ((minutes & 0x3f) << 5) |
        ((seconds >> 1) & 0x1f);
    const dosDate =
        (((year - 1980) & 0x7f) << 9) |
        ((month & 0x0f) << 5) |
        (day & 0x1f);

    return { time: dosTime, date: dosDate };
}

/**
 * Check whether an entry filename has an already-compressed extension.
 *
 * @param {string} name
 * @returns {boolean}
 */
function hasCompressedExtension(name) {
    const dotIndex = name.lastIndexOf(".");
    if (dotIndex === -1) return false;
    const slashIndex = name.lastIndexOf("/");
    if (dotIndex < slashIndex) return false;
    return COMPRESSED_EXTENSIONS.has(name.slice(dotIndex).toLowerCase());
}

/**
 * Pipe a Uint8Array through a TransformStream (CompressionStream / DecompressionStream)
 * and collect all output chunks into a single Uint8Array.
 *
 * @param {Uint8Array} bytes
 * @param {TransformStream<Uint8Array, Uint8Array>} stream
 * @returns {Promise<Uint8Array>}
 */
async function runTransformStream(bytes, stream) {
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    const readAll = async () => {
        const chunks = [];
        let totalLength = 0;
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
                chunks.push(value);
                totalLength += value.byteLength;
            }
        }
        const out = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return out;
    };

    const writeAll = async () => {
        try {
            await writer.write(bytes);
            await writer.close();
        } catch (err) {
            try {
                await writer.abort(err);
            } catch {
                // Ignore abort errors after write failure
            }
            throw err;
        }
    };

    const [, output] = await Promise.all([writeAll(), readAll()]);
    return output;
}

/**
 * Compress bytes with raw DEFLATE using CompressionStream("deflate-raw").
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
async function deflateRaw(bytes) {
    return runTransformStream(bytes, new CompressionStream("deflate-raw"));
}

/**
 * Decompress raw DEFLATE bytes using DecompressionStream("deflate-raw").
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
async function inflateRaw(bytes) {
    if (typeof DecompressionStream !== "function") {
        throw new Error(
            "Cannot extract DEFLATE entry: DecompressionStream is not supported in this environment"
        );
    }
    return runTransformStream(bytes, new DecompressionStream("deflate-raw"));
}

/**
 * Convert an entry's data payload into a Uint8Array.
 *
 * @param {Uint8Array | ArrayBuffer | string | Blob} data
 * @returns {Promise<Uint8Array>}
 */
async function normalizeEntryData(data) {
    if (typeof data === "string") {
        return textEncoder.encode(data);
    }
    if (data instanceof Uint8Array) {
        return data;
    }
    if (data instanceof ArrayBuffer) {
        return new Uint8Array(data);
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
        return new Uint8Array(await data.arrayBuffer());
    }
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    throw new TypeError("Unsupported ZIP entry data type");
}

/**
 * Decode a ZIP entry filename from raw header bytes.
 *
 * @param {Uint8Array} nameBytes
 * @param {number} flags
 * @returns {string}
 */
function decodeEntryName(nameBytes, flags) {
    if ((flags & FLAG_UTF8) !== 0) {
        return utf8Decoder.decode(nameBytes);
    }
    try {
        return utf8FatalDecoder.decode(nameBytes);
    } catch {
        return latin1Decoder.decode(nameBytes);
    }
}

/**
 * Create a PKZIP archive Blob from an array of entry descriptors.
 *
 * @param {Array<{ name: string, data: Uint8Array | ArrayBuffer | string | Blob, compress?: boolean }>} entries
 * @returns {Promise<Blob>}
 */
export async function createZip(entries) {
    if (!Array.isArray(entries)) {
        throw new TypeError("entries must be an array");
    }

    const { time: dosTime, date: dosDate } = toDosDateTime(new Date());
    const canDeflate = typeof CompressionStream === "function";

    const prepared = [];
    let localSectionSize = 0;
    let centralDirSize = 0;

    for (const entry of entries) {
        const normalizedName = String(entry.name).replace(/^\/+/, "");
        const nameBytes = textEncoder.encode(normalizedName);
        const rawBytes = await normalizeEntryData(entry.data);
        const uncompressedCrc = crc32(rawBytes);

        let method = METHOD_STORE;
        let payload = rawBytes;

        const shouldCompress =
            rawBytes.byteLength > 0 &&
            entry.compress !== false &&
            !hasCompressedExtension(normalizedName) &&
            canDeflate;

        if (shouldCompress) {
            try {
                const compressed = await deflateRaw(rawBytes);
                if (compressed.byteLength < rawBytes.byteLength) {
                    method = METHOD_DEFLATE;
                    payload = compressed;
                }
            } catch {
                // Fall back to STORE if deflate-raw is unsupported or fails
                method = METHOD_STORE;
                payload = rawBytes;
            }
        }

        const localHeaderOffset = localSectionSize;
        localSectionSize += 30 + nameBytes.byteLength + payload.byteLength;
        centralDirSize += 46 + nameBytes.byteLength;

        prepared.push({
            nameBytes,
            rawSize: rawBytes.byteLength,
            payload,
            crc: uncompressedCrc,
            method,
            localHeaderOffset,
        });
    }

    const centralDirOffset = localSectionSize;
    const totalSize = localSectionSize + centralDirSize + 22;
    const out = new Uint8Array(totalSize);
    const view = new DataView(out.buffer);

    let offset = 0;
    for (const item of prepared) {
        // Local File Header (30 bytes + filename)
        view.setUint32(offset, LOCAL_FILE_HEADER_SIG, true);
        view.setUint16(offset + 4, 20, true); // Version needed to extract (2.0)
        view.setUint16(offset + 6, FLAG_UTF8, true);
        view.setUint16(offset + 8, item.method, true);
        view.setUint16(offset + 10, dosTime, true);
        view.setUint16(offset + 12, dosDate, true);
        view.setUint32(offset + 14, item.crc, true);
        view.setUint32(offset + 18, item.payload.byteLength, true);
        view.setUint32(offset + 22, item.rawSize, true);
        view.setUint16(offset + 26, item.nameBytes.byteLength, true);
        view.setUint16(offset + 28, 0, true); // Extra field length
        offset += 30;

        out.set(item.nameBytes, offset);
        offset += item.nameBytes.byteLength;

        out.set(item.payload, offset);
        offset += item.payload.byteLength;
    }

    for (const item of prepared) {
        // Central Directory File Header (46 bytes + filename)
        view.setUint32(offset, CENTRAL_DIR_HEADER_SIG, true);
        view.setUint16(offset + 4, 20, true); // Version made by
        view.setUint16(offset + 6, 20, true); // Version needed to extract
        view.setUint16(offset + 8, FLAG_UTF8, true);
        view.setUint16(offset + 10, item.method, true);
        view.setUint16(offset + 12, dosTime, true);
        view.setUint16(offset + 14, dosDate, true);
        view.setUint32(offset + 16, item.crc, true);
        view.setUint32(offset + 20, item.payload.byteLength, true);
        view.setUint32(offset + 24, item.rawSize, true);
        view.setUint16(offset + 28, item.nameBytes.byteLength, true);
        view.setUint16(offset + 30, 0, true); // Extra field length
        view.setUint16(offset + 32, 0, true); // File comment length
        view.setUint16(offset + 34, 0, true); // Disk number start
        view.setUint16(offset + 36, 0, true); // Internal file attributes
        view.setUint32(offset + 38, 0, true); // External file attributes
        view.setUint32(offset + 42, item.localHeaderOffset, true);
        offset += 46;

        out.set(item.nameBytes, offset);
        offset += item.nameBytes.byteLength;
    }

    // End of Central Directory Record (22 bytes)
    view.setUint32(offset, EOCD_SIG, true);
    view.setUint16(offset + 4, 0, true); // Number of this disk
    view.setUint16(offset + 6, 0, true); // Disk where central directory starts
    view.setUint16(offset + 8, prepared.length, true); // Entries on this disk
    view.setUint16(offset + 10, prepared.length, true); // Total entries
    view.setUint32(offset + 12, centralDirSize, true);
    view.setUint32(offset + 16, centralDirOffset, true);
    view.setUint16(offset + 20, 0, true); // Comment length

    return new Blob([out], { type: "application/zip" });
}

/**
 * Locate the End of Central Directory (EOCD) record offset by scanning backwards.
 *
 * @param {Uint8Array} bytes
 * @param {DataView} view
 * @returns {number}
 */
function findEocdOffset(bytes, view) {
    if (bytes.byteLength < 22) {
        throw new Error("Invalid ZIP archive: buffer is smaller than minimum EOCD size (22 bytes)");
    }

    const minOffset = Math.max(0, bytes.byteLength - 65557);
    for (let pos = bytes.byteLength - 22; pos >= minOffset; pos--) {
        if (view.getUint32(pos, true) === EOCD_SIG) {
            const commentLen = view.getUint16(pos + 20, true);
            if (pos + 22 + commentLen === bytes.byteLength) {
                return pos;
            }
        }
    }

    throw new Error("Invalid ZIP archive: End of Central Directory signature not found");
}

/**
 * Extract all files from a PKZIP archive buffer, verifying CRC-32 checksums.
 * Skips directory entries, `__MACOSX/` metadata entries, and `.DS_Store` files.
 *
 * @param {ArrayBuffer | Uint8Array} buffer
 * @returns {Promise<Array<{ name: string, data: Uint8Array, crc32: number }>>}
 */
export async function extractZip(buffer) {
    const bytes = toUint8Array(buffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    const eocdOffset = findEocdOffset(bytes, view);
    const diskNumber = view.getUint16(eocdOffset + 4, true);
    const cdDiskNumber = view.getUint16(eocdOffset + 6, true);
    const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);

    if (diskNumber !== 0 || cdDiskNumber !== 0 || entriesOnDisk !== totalEntries) {
        throw new Error("Unsupported ZIP archive: multi-disk archives are not supported");
    }
    if (cdOffset + cdSize > eocdOffset) {
        throw new Error("Invalid ZIP archive: Central Directory extends past EOCD record");
    }

    const results = [];
    let cdPos = cdOffset;

    for (let i = 0; i < totalEntries; i++) {
        if (cdPos + 46 > eocdOffset) {
            throw new Error(`Invalid ZIP archive: truncated Central Directory entry at index ${i}`);
        }
        if (view.getUint32(cdPos, true) !== CENTRAL_DIR_HEADER_SIG) {
            throw new Error(`Invalid ZIP archive: bad Central Directory signature at offset ${cdPos}`);
        }

        const flags = view.getUint16(cdPos + 8, true);
        const method = view.getUint16(cdPos + 10, true);
        const expectedCrc32 = view.getUint32(cdPos + 16, true);
        const compressedSize = view.getUint32(cdPos + 20, true);
        const uncompressedSize = view.getUint32(cdPos + 24, true);
        const nameLen = view.getUint16(cdPos + 28, true);
        const extraLen = view.getUint16(cdPos + 30, true);
        const commentLen = view.getUint16(cdPos + 32, true);
        const localHeaderOffset = view.getUint32(cdPos + 42, true);

        const nameStart = cdPos + 46;
        const nextCdPos = nameStart + nameLen + extraLen + commentLen;
        if (nextCdPos > eocdOffset) {
            throw new Error(`Invalid ZIP archive: Central Directory entry "${i}" exceeds directory bounds`);
        }

        const name = decodeEntryName(bytes.subarray(nameStart, nameStart + nameLen), flags);
        cdPos = nextCdPos;

        // Skip directories, macOS resource fork metadata, and .DS_Store files
        const baseName = name.split("/").pop();
        if (
            name.endsWith("/") ||
            name.startsWith("__MACOSX/") ||
            name === "__MACOSX" ||
            baseName === ".DS_Store"
        ) {
            continue;
        }

        if ((flags & FLAG_ENCRYPTED) !== 0) {
            throw new Error(`Unsupported ZIP entry "${name}": encrypted entries are not supported`);
        }

        if (localHeaderOffset + 30 > cdOffset) {
            throw new Error(`Invalid ZIP entry "${name}": Local File Header offset out of bounds`);
        }
        if (view.getUint32(localHeaderOffset, true) !== LOCAL_FILE_HEADER_SIG) {
            throw new Error(`Invalid ZIP entry "${name}": bad Local File Header signature`);
        }

        const localNameLen = view.getUint16(localHeaderOffset + 26, true);
        const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + compressedSize;

        if (dataEnd > cdOffset) {
            throw new Error(`Invalid ZIP entry "${name}": compressed data extends past Local File section`);
        }

        const compressedPayload = bytes.subarray(dataStart, dataEnd);
        let data;

        if (method === METHOD_STORE) {
            data = compressedPayload.slice();
        } else if (method === METHOD_DEFLATE) {
            data = compressedSize === 0 ? new Uint8Array(0) : await inflateRaw(compressedPayload);
        } else {
            throw new Error(
                `Unsupported ZIP compression method ${method} for entry "${name}"`
            );
        }

        if (data.byteLength !== uncompressedSize) {
            throw new Error(
                `ZIP entry "${name}" size mismatch: expected ${uncompressedSize} bytes, got ${data.byteLength}`
            );
        }

        const actualCrc32 = crc32(data);
        if (actualCrc32 !== expectedCrc32) {
            const expectedHex = expectedCrc32.toString(16).padStart(8, "0");
            const actualHex = actualCrc32.toString(16).padStart(8, "0");
            throw new Error(
                `CRC-32 mismatch for ZIP entry "${name}": expected 0x${expectedHex}, got 0x${actualHex}`
            );
        }

        results.push({
            name,
            data,
            crc32: actualCrc32,
        });
    }

    return results;
}

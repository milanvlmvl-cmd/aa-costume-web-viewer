/**
 * Live local-file watcher using the browser File System Access API (Chrome / Edge / Brave).
 * Exports a PNG via showSaveFilePicker (or binds an existing file via showOpenFilePicker)
 * and polls file.lastModified + file.size every 500ms so pressing Ctrl+E in GIMP updates
 * the 3D WebGL preview automatically with zero desktop installs.
 */

export function supportsFileSystemAccess() {
  return typeof window.showSaveFilePicker === "function" && typeof window.showOpenFilePicker === "function";
}

export class WebTextureWatcher {
  constructor(onFileChanged) {
    this.onFileChanged = onFileChanged; // async (texKey, file) => void
    this.watches = new Map(); // texKey -> { handle, lastModified, size, name, busy }
    this._timer = setInterval(() => this._poll(), 500);
  }

  async exportAndWatch(texKey, suggestedName, pngBlob) {
    if (!supportsFileSystemAccess()) {
      return { supported: false, fileName: suggestedName };
    }

    const handle = await window.showSaveFilePicker({
      suggestedName,
      types: [
        {
          description: "PNG Image",
          accept: { "image/png": [".png"] },
        },
      ],
    });

    const writable = await handle.createWritable();
    await writable.write(pngBlob);
    await writable.close();

    const file = await handle.getFile();
    this.watches.set(texKey, {
      handle,
      lastModified: file.lastModified,
      size: file.size,
      name: file.name,
      busy: false,
    });
    return { supported: true, fileName: file.name };
  }

  async pickAndWatch(texKey) {
    if (!supportsFileSystemAccess()) {
      return null;
    }
    const [handle] = await window.showOpenFilePicker({
      multiple: false,
      types: [
        {
          description: "Texture Image (PNG, DDS, TGA, JPG, WEBP)",
          accept: { "image/*": [".png", ".jpg", ".jpeg", ".webp", ".bmp"], "application/octet-stream": [".dds"] },
        },
      ],
    });
    const file = await handle.getFile();
    this.watches.set(texKey, {
      handle,
      lastModified: file.lastModified,
      size: file.size,
      name: file.name,
      busy: false,
    });
    return file;
  }

  unwatch(texKey) {
    this.watches.delete(texKey);
  }

  clear() {
    this.watches.clear();
  }

  getWatchedName(texKey) {
    return this.watches.get(texKey)?.name || null;
  }

  count() {
    return this.watches.size;
  }

  async _poll() {
    for (const [texKey, rec] of this.watches.entries()) {
      if (rec.busy) continue;
      rec.busy = true;
      try {
        const file = await rec.handle.getFile();
        if (file.size > 0 && (file.lastModified !== rec.lastModified || file.size !== rec.size)) {
          rec.lastModified = file.lastModified;
          rec.size = file.size;
          await this.onFileChanged(texKey, file);
        }
      } catch {
        // File might be momentarily locked mid-save by GIMP; retry on next tick
      } finally {
        rec.busy = false;
      }
    }
  }
}

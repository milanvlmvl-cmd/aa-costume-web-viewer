/**
 * Live local-file watcher using the browser File System Access API (Chrome / Edge).
 * Supports:
 *  - Export & Live-Watch via showSaveFilePicker
 *  - Watch Local File via showOpenFilePicker
 *  - Chrome FileSystemObserver (when available) + 400ms polling + instant window-focus check
 *  - Manual forceReload() button support and visible error reporting
 */

export function supportsFileSystemAccess() {
  return typeof window.showSaveFilePicker === "function" && typeof window.showOpenFilePicker === "function";
}

export class WebTextureWatcher {
  constructor(onFileChanged, onWatchError = null) {
    this.onFileChanged = onFileChanged; // async (texKey, file) => void
    this.onWatchError = onWatchError;   // (texKey, err) => void
    this.watches = new Map(); // texKey -> { handle, lastModified, size, name, busy, observer }
    this._timer = setInterval(() => this._poll(), 400);

    // Immediately check when user Alt-Tabs back from GIMP (background tabs throttle setInterval)
    window.addEventListener("focus", () => this._poll());
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this._poll();
    });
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
    this._registerWatch(texKey, handle, file);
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
          description: "Texture Image (PNG, DDS, JPG, WEBP)",
          accept: { "image/*": [".png", ".jpg", ".jpeg", ".webp", ".bmp"], "application/octet-stream": [".dds"] },
        },
      ],
    });
    const file = await handle.getFile();
    this._registerWatch(texKey, handle, file);
    return file;
  }

  _registerWatch(texKey, handle, file) {
    this.unwatch(texKey);
    const rec = {
      handle,
      lastModified: file.lastModified,
      size: file.size,
      name: file.name,
      busy: false,
      observer: null,
      lastErr: "",
    };

    // Use native FileSystemObserver on Chrome 129+ if available
    if (typeof window.FileSystemObserver === "function") {
      try {
        const obs = new window.FileSystemObserver(() => {
          this._checkOne(texKey, rec, true);
        });
        obs.observe(handle);
        rec.observer = obs;
      } catch {
        // Fallback to polling + focus events
      }
    }

    this.watches.set(texKey, rec);
  }

  async forceReload(texKey) {
    const rec = this.watches.get(texKey);
    if (!rec) return false;
    await this._checkOne(texKey, rec, true);
    return true;
  }

  unwatch(texKey) {
    const rec = this.watches.get(texKey);
    if (rec?.observer) {
      try {
        rec.observer.disconnect();
      } catch {
        // ignore
      }
    }
    this.watches.delete(texKey);
  }

  clear() {
    for (const key of Array.from(this.watches.keys())) {
      this.unwatch(key);
    }
  }

  getWatchedName(texKey) {
    return this.watches.get(texKey)?.name || null;
  }

  count() {
    return this.watches.size;
  }

  async _poll() {
    for (const [texKey, rec] of this.watches.entries()) {
      await this._checkOne(texKey, rec, false);
    }
  }

  async _checkOne(texKey, rec, force) {
    if (rec.busy) return;
    rec.busy = true;
    try {
      const file = await rec.handle.getFile();
      rec.lastErr = "";
      if (file.size > 0 && (force || file.lastModified !== rec.lastModified || file.size !== rec.size)) {
        rec.lastModified = file.lastModified;
        rec.size = file.size;
        await this.onFileChanged(texKey, file);
      }
    } catch (err) {
      const msg = err?.message || String(err);
      if (msg !== rec.lastErr) {
        rec.lastErr = msg;
        if (this.onWatchError) this.onWatchError(texKey, err);
      }
    } finally {
      rec.busy = false;
    }
  }
}

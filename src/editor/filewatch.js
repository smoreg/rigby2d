// SPDX-License-Identifier: MIT OR Apache-2.0
// Notices when the open project's file changes on disk (an assistant edited it through the MCP
// server or the CLI, a script wrote it, a sync tool replaced it), so the desktop editor can load it
// again. The file's stamp (modification time and size) is compared when the window gets the focus
// and every few seconds; the editor's own saves take a fresh stamp, so they never count.
// No DOM and no Tauri: `stat` is given (platform.fileStamp on the desktop), so it tests in Node.

export class FileWatch {
  /** `stamp(path)` resolves to a string that changes with the file, or null when it is missing. */
  constructor(stamp) {
    this.stamp = stamp;
    this.path = null;
    this.known = null;
    /** A changed version the user chose to keep their own changes over: not asked about again. */
    this.declined = null;
    this.paused = 0;
  }

  /** Watches `path` from its current state on (null stops watching). */
  async watch(path) {
    this.path = path;
    this.declined = null;
    this.known = path ? await this.read(path) : null;
  }

  /** Takes the file's current stamp as known: after the editor wrote it itself. */
  async accept() {
    if (this.path) this.known = await this.read(this.path);
    this.declined = null;
  }

  /** Runs `write` (the editor saving) without its own write counting as a change. */
  async during(write) {
    this.paused++;
    try {
      return await write();
    } finally {
      this.paused--;
      await this.accept();
    }
  }

  /**
   * The new stamp when the file changed since it was watched or accepted, else null. A file that
   * went missing is not a change (it may be in the middle of being replaced); it counts once it is
   * back, different.
   */
  async changed() {
    if (!this.path || this.paused) return null;
    const now = await this.read(this.path);
    if (now === null || now === this.known || now === this.declined) return null;
    return now;
  }

  /** The user keeps their unsaved changes over this version of the file. */
  decline(stamp) {
    this.declined = stamp;
  }

  async read(path) {
    try {
      return (await this.stamp(path)) ?? null;
    } catch {
      return null;
    }
  }
}

/**
 * What to keep of the editor's view across a reload, by name (indices may move): the animation,
 * mode, time and the selected bone or slot. `app` is the editor (or anything with its fields).
 */
export function viewOf(app) {
  const doc = app.doc;
  const sel = app.sel ?? null;
  return {
    animation: app.anim !== null && app.anim !== undefined ? (doc.animations[app.anim]?.name ?? null) : null,
    mode: app.mode,
    time: app.time,
    bone: sel?.bone !== undefined ? (doc.bones[sel.bone]?.name ?? null) : null,
    slot: sel?.slot !== undefined && sel?.bone === undefined ? (doc.slots[sel.slot]?.name ?? null) : null,
    bones: [...(app.multi ?? [])].map((i) => doc.bones[i]?.name).filter(Boolean),
  };
}

/** Puts a view taken with viewOf back on the (reloaded) document, keeping what still exists. */
export function restoreView(app, view) {
  const doc = app.doc;
  const anim = view.animation === null ? -1 : doc.animations.findIndex((a) => a.name === view.animation);
  if (anim >= 0) app.anim = anim;
  if (view.mode) app.mode = view.mode;
  const duration = anim >= 0 ? doc.animations[anim].duration : 0;
  app.time = Math.max(0, Math.min(view.time ?? 0, duration));
  const bone = view.bone === null ? -1 : doc.bones.findIndex((b) => b.name === view.bone);
  const slot = view.slot === null ? -1 : doc.slots.findIndex((s) => s.name === view.slot);
  app.sel = bone >= 0 ? { bone } : slot >= 0 ? { slot } : null;
  const multi = view.bones.map((n) => doc.bones.findIndex((b) => b.name === n)).filter((i) => i >= 0);
  if (app.multi?.clear) {
    app.multi.clear(); // the same Set: other views hold it
    for (const i of multi) app.multi.add(i);
  } else app.multi = new Set(multi);
}

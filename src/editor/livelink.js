// SPDX-License-Identifier: MIT OR Apache-2.0
// Live link, the editor's side: connects to a Rigby2D MCP server started with --live on this
// computer, so an assistant works on the project open here while the person watches. The server
// sends requests as Server-Sent Events; the editor answers each with a POST (src/mcp/live.js).
//
//   status  what is open and shown: file, unsaved changes, mode, animation, time, selection
//   python  runs code in the Python console's environment: one undo step, nothing on error
//   render  a PNG of the project as it is now (renderview.js), with overlays
//   save    Ctrl+S
//
// Plain fetch streams (no EventSource), so it runs the same in the desktop app, a browser and Node.

import { Pose } from '../core/pose.js';
import { imageLookup } from '../core/draw.js';
import { renderView } from './renderview.js';

const RETRIES = 5;

/** What the editor has open and shows, by name. */
export function editorStatus(app) {
  const doc = app.doc;
  const anim = app.anim !== null && app.anim !== undefined ? doc.animations[app.anim] : null;
  const sel = app.sel ?? null;
  app.syncJson?.();
  return {
    file: app.watchTarget?.path ?? app.path ?? null,
    workFile: app.saveTarget?.path ?? null,
    unsaved: app.dirty ? app.dirty() : false,
    name: doc.name,
    workspace: app.workspace ?? null,
    mode: app.mode,
    animation: anim?.name ?? null,
    time: Math.round((app.time ?? 0) * 1e4) / 1e4,
    selected: sel?.bone !== undefined ? { bone: doc.bones[sel.bone]?.name } : sel?.slot !== undefined ? { slot: doc.slots[sel.slot]?.name } : null,
    bones: doc.bones.length,
    slots: doc.slots.length,
    animations: doc.animations.map((a) => a.name),
  };
}

/** The editor's images as RGBA for the software renderer: { name: { width, height, data } }. */
function pixelsOf(app) {
  const out = new Map();
  for (const [name, entry] of app.images.map ?? []) {
    const canvas = entry?.canvas;
    if (!canvas?.width || !canvas.height) continue;
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    out.set(name, { width: canvas.width, height: canvas.height, data, pma: false });
  }
  return out;
}

/**
 * A picture of the open project: the pose shown now, or `setup`, or `animation` at `time`.
 * Returns { width, height, rgba, legend, animation, time }.
 */
export function renderOpen(app, args = {}, lookup = imageLookup(pixelsOf(app))) {
  const doc = app.doc;
  const current = app.mode === 'animate' && app.anim !== null && app.anim !== undefined ? doc.animations[app.anim] : null;
  const options = { size: args.size ?? 640, overlays: args.overlays ?? [], background: args.background, fps: doc.settings?.fps ?? 30 };
  let animation = null;
  let time = 0;
  if (args.animation !== undefined) {
    if (!doc.animations.some((a) => a.name === args.animation)) throw new Error(`no animation '${args.animation}'`);
    animation = args.animation;
    time = args.time ?? 0;
  } else if (!args.setup && current && args.time !== undefined) {
    animation = current.name;
    time = args.time;
  }
  let view;
  if (animation) view = renderView(doc, lookup, { ...options, animation, time });
  else {
    // What the viewport shows: the editor's own pose (setup, or the current frame).
    let pose;
    if (args.setup || !app.pose) {
      pose = new Pose(doc);
      pose.updateWorld(doc);
    } else {
      pose = app.pose();
      if (current) {
        animation = current.name;
        time = app.time ?? 0;
      }
    }
    view = renderView(doc, lookup, { ...options, pose });
  }
  return { width: view.width, height: view.height, rgba: view.rgba, legend: view.legend, animation, time: Math.round(time * 1e4) / 1e4 };
}

/** PNG bytes of RGBA pixels, through a canvas. */
async function canvasPng({ width, height, rgba }) {
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height });
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength), width, height), 0, 0);
  const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type: 'image/png' }) : await new Promise((r) => canvas.toBlob(r, 'image/png'));
  return new Uint8Array(await blob.arrayBuffer());
}

function base64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * The editor's end of the link. `host` runs Python (scripting/host.js: runConsole); `encode` turns
 * RGBA into PNG bytes; `onChange` is told when the state changes.
 */
export class LiveLink {
  constructor(app, { host = null, encode = canvasPng, fetchImpl = (...a) => fetch(...a), onChange = () => {}, lookup = null } = {}) {
    this.app = app;
    this.host = host;
    this.encode = encode;
    this.fetch = fetchImpl;
    this.onChange = onChange;
    this.lookup = lookup;
    /** 'off' | 'connecting' | 'on' | 'error' */
    this.state = 'off';
    this.message = '';
    this.port = null;
    this.token = null;
    this.abort = null;
    this.handled = 0;
  }

  set(state, message = '') {
    this.state = state;
    this.message = message;
    this.onChange(this);
  }

  base() {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Pairs with the server on `port` using the code the assistant gave, then listens. */
  async connect(port, code) {
    this.disconnect();
    this.port = Number(port);
    this.set('connecting');
    let res;
    try {
      res = await this.fetch(`${this.base()}/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: String(code).trim() }) });
    } catch {
      this.set('error', 'No Rigby2D MCP server with the live link on that port');
      return false;
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      this.set('error', body.error ?? `The server said ${res.status}`);
      return false;
    }
    this.token = (await res.json()).token;
    this.listen(0);
    return true;
  }

  disconnect() {
    this.abort?.abort();
    this.abort = null;
    this.token = null;
    if (this.state !== 'off') this.set('off');
  }

  /** Reads the event stream; reconnects with the same token a few times when it drops. */
  async listen(retry) {
    const abort = new AbortController();
    this.abort = abort;
    try {
      const res = await this.fetch(`${this.base()}/events?token=${this.token}`, { signal: abort.signal, headers: { Accept: 'text/event-stream' } });
      if (!res.ok) throw new Error(res.status === 401 ? 'The server no longer knows this editor: enter a new code' : `The server said ${res.status}`);
      this.set('on');
      retry = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const event = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = event
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
            .join('\n');
          if (data) this.dispatch(JSON.parse(data));
        }
      }
      throw new Error('The server closed the link');
    } catch (e) {
      if (abort.signal.aborted || this.abort !== abort) return;
      if (retry < RETRIES && this.token && !/new code/.test(e.message)) {
        this.set('connecting', e.message);
        setTimeout(() => this.abort === abort && this.listen(retry + 1), 1000 * (retry + 1));
      } else this.set('error', e.message);
    }
  }

  async dispatch({ id, command, args }) {
    let reply;
    try {
      reply = { ok: true, result: await this.run(command, args ?? {}) };
    } catch (e) {
      reply = { ok: false, error: e?.message ?? String(e), trace: e?.trace ?? null };
    }
    this.handled++;
    await this.fetch(`${this.base()}/reply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: this.token, id, ...reply }) }).catch(() => {});
  }

  async run(command, args) {
    const app = this.app;
    if (command === 'status') return editorStatus(app);
    if (command === 'python') {
      if (!this.host) throw new Error('Python is not available in this editor');
      const r = await this.host.runConsole(String(args.code ?? ''));
      if (!r.ok) throw Object.assign(new Error(r.error ?? 'The code failed'), { trace: [r.output?.join('\n'), r.trace].filter(Boolean).join('\n') || null });
      return { value: r.value ?? null, output: r.output ?? [], status: editorStatus(app) };
    }
    if (command === 'render') {
      const view = renderOpen(app, args, this.lookup ?? undefined);
      const png = await this.encode(view);
      return { png: base64(png), width: view.width, height: view.height, animation: view.animation, time: view.time, legend: view.legend };
    }
    if (command === 'save') {
      if (!app.saveTarget) throw new Error('This project has no work file yet: save it once in the editor (File ▸ Save), then try again');
      await app.save(false);
      app.syncJson?.();
      if (app.dirty?.()) throw new Error(app.status ? String(app.status) : 'Saving failed');
      return { file: app.saveTarget?.path ?? app.path };
    }
    throw new Error(`unknown command '${command}'`);
  }
}

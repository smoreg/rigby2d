// SPDX-License-Identifier: MIT OR Apache-2.0
// Pictures of a rig for an assistant or a script: one moment of an animation (renderView), or a
// contact sheet of several (renderSheet), drawn by the software renderer, with optional overlays on
// top: bones, mesh wireframes, one bone's weights, shapes (bounding boxes, clipping, paths, points),
// IK targets and bone names. No DOM and no Node: the MCP server and the editor share it.
//
//   const view = renderView(doc, lookup, { animation: 'walk', time: 0.5, overlays: ['bones'] });
//   view.rgba;   // straight-alpha RGBA bytes, top row first; view.width x view.height
//   view.legend; // where each bone is in the picture, in pixels
//
// Times step from the animation's start at `fps`, so physics constraints show the motion they have
// at that moment in playback, not a pose frozen from setup.

import { AnimationState } from '../core/state.js';
import { Pose } from '../core/pose.js';
import { SoftRenderer } from './raster.js';

/** Overlay names; `weights:<bone>` shows that bone's weights. */
export const OVERLAYS = ['bones', 'mesh', 'shapes', 'ik', 'labels'];

const DEFAULT_BACKGROUND = [58, 61, 66]; // the viewport's grey
const GAP = [27, 28, 31]; // between the cells of a sheet
const MARGIN = 12; // pixels around the framed content

// ---- posing ---------------------------------------------------------------------------------------

/**
 * Calls `visit(pose, time)` for each time of `times` (seconds, ascending) as animation `name` plays
 * from its start at `fps`; with no animation, once with the setup pose. The pose is reused.
 */
export function posesAt(doc, name, times, fps, visit) {
  const pose = new Pose(doc);
  if (!name) {
    pose.reset(doc);
    pose.updateWorld(doc);
    visit(pose, 0);
    return;
  }
  const anim = doc.animations.find((a) => a.name === name);
  if (!anim) throw new Error(`no animation '${name}'`);
  const state = new AnimationState();
  state.setAnimation(doc, 0, name, false, 0);
  const dt = 1 / fps;
  let now = 0;
  state.apply(doc, pose);
  for (const time of times) {
    // Whole frames up to the time, then the remainder, as playback would reach it.
    while (time - now > dt + 1e-9) {
      state.update(doc, dt);
      state.apply(doc, pose);
      now += dt;
    }
    if (time - now > 1e-9) {
      state.update(doc, time - now);
      state.apply(doc, pose);
      now = time;
    }
    visit(pose, time);
  }
}

/** World bounds [x0, y0, x1, y1] of what a pose draws, widened by its bones when `bones` is set. */
function poseBounds(doc, pose, bones, into = null) {
  let b = into;
  const add = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (!b) b = [x, y, x, y];
    else {
      if (x < b[0]) b[0] = x;
      if (y < b[1]) b[1] = y;
      if (x > b[2]) b[2] = x;
      if (y > b[3]) b[3] = y;
    }
  };
  for (const q of pose.quads(doc)) {
    if (q.color[3] <= 0) continue;
    for (const [x, y] of q.positions) add(x, y);
  }
  if (bones || !b) {
    doc.bones.forEach((bone, i) => {
      const m = pose.world[i];
      add(m.tx, m.ty);
      if (bone.length) add(m.a * bone.length + m.tx, m.b * bone.length + m.ty);
    });
  }
  return b;
}

/**
 * The pixel frame for world bounds: `scale` pixels per world unit, or the scale that fits the
 * bounds' longest side into `size` pixels. Returns { width, height, x0, y1, k } (k: pixels per unit).
 */
function frameFor(bounds, { size = 640, scale = null }) {
  const w = Math.max(1e-6, bounds[2] - bounds[0]);
  const h = Math.max(1e-6, bounds[3] - bounds[1]);
  const k = scale ?? Math.max(1e-6, (size - 2 * MARGIN) / Math.max(w, h));
  const width = Math.max(1, Math.min(8192, Math.ceil(w * k) + 2 * MARGIN));
  const height = Math.max(1, Math.min(8192, Math.ceil(h * k) + 2 * MARGIN));
  return { width, height, x0: bounds[0] - MARGIN / k, y1: bounds[3] + MARGIN / k, k };
}

// ---- pixels ---------------------------------------------------------------------------------------

/** A straight-alpha RGBA image with blending primitives for overlays. */
export class Pixels {
  constructor(width, height, data = new Uint8ClampedArray(width * height * 4)) {
    this.width = width;
    this.height = height;
    this.data = data;
  }

  /** Fills with a colour: '#rrggbb', 'transparent' or [r, g, b]. */
  fill(color) {
    const c = parseColor(color);
    if (!c) return;
    for (let i = 0; i < this.data.length; i += 4) this.data.set([c[0], c[1], c[2], 255], i);
  }

  /** Puts straight-alpha RGBA bytes over the image, at (dx, dy). */
  over(rgba, width, height, dx = 0, dy = 0) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const s = (y * width + x) * 4;
        if (rgba[s + 3]) this.blend(x + dx, y + dy, rgba[s], rgba[s + 1], rgba[s + 2], rgba[s + 3] / 255);
      }
    }
  }

  /** Blends one pixel: colour (0-255) at opacity `a` (0-1) over what is there. */
  blend(x, y, r, g, b, a) {
    if (a <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const i = ((y | 0) * this.width + (x | 0)) * 4;
    const d = this.data;
    const da = d[i + 3] / 255;
    const oa = a + da * (1 - a);
    if (oa <= 0) return;
    const keep = (da * (1 - a)) / oa;
    const put = a / oa;
    d[i] = r * put + d[i] * keep;
    d[i + 1] = g * put + d[i + 1] * keep;
    d[i + 2] = b * put + d[i + 2] * keep;
    d[i + 3] = oa * 255;
  }

  /** An anti-aliased line of `width` pixels. */
  line(x0, y0, x1, y1, width, [r, g, b, a = 1]) {
    const half = width / 2;
    const minX = Math.floor(Math.min(x0, x1) - half - 1);
    const maxX = Math.ceil(Math.max(x0, x1) + half + 1);
    const minY = Math.floor(Math.min(y0, y1) - half - 1);
    const maxY = Math.ceil(Math.max(y0, y1) + half + 1);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len2 = dx * dx + dy * dy;
    for (let y = Math.max(0, minY); y <= Math.min(this.height - 1, maxY); y++) {
      for (let x = Math.max(0, minX); x <= Math.min(this.width - 1, maxX); x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / len2)) : 0;
        const ex = px - (x0 + t * dx);
        const ey = py - (y0 + t * dy);
        const cover = Math.max(0, Math.min(1, half + 0.5 - Math.sqrt(ex * ex + ey * ey)));
        if (cover > 0) this.blend(x, y, r, g, b, a * cover);
      }
    }
  }

  /** A filled, anti-aliased disc. */
  disc(cx, cy, radius, [r, g, b, a = 1]) {
    for (let y = Math.max(0, Math.floor(cy - radius - 1)); y <= Math.min(this.height - 1, Math.ceil(cy + radius + 1)); y++) {
      for (let x = Math.max(0, Math.floor(cx - radius - 1)); x <= Math.min(this.width - 1, Math.ceil(cx + radius + 1)); x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        const cover = Math.max(0, Math.min(1, radius + 0.5 - d));
        if (cover > 0) this.blend(x, y, r, g, b, a * cover);
      }
    }
  }

  /** A ring of `width` pixels. */
  ring(cx, cy, radius, width, [r, g, b, a = 1]) {
    const reach = radius + width;
    for (let y = Math.max(0, Math.floor(cy - reach - 1)); y <= Math.min(this.height - 1, Math.ceil(cy + reach + 1)); y++) {
      for (let x = Math.max(0, Math.floor(cx - reach - 1)); x <= Math.min(this.width - 1, Math.ceil(cx + reach + 1)); x++) {
        const d = Math.abs(Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - radius);
        const cover = Math.max(0, Math.min(1, width / 2 + 0.5 - d));
        if (cover > 0) this.blend(x, y, r, g, b, a * cover);
      }
    }
  }

  /** A triangle filled with colours interpolated from its corners ([r, g, b] each), at opacity `a`. */
  triangle(p0, p1, p2, c0, c1, c2, a) {
    const area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
    if (Math.abs(area) < 1e-9) return;
    const minX = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0])));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])));
    const minY = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1])));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        const w0 = ((p1[0] - px) * (p2[1] - py) - (p2[0] - px) * (p1[1] - py)) / area;
        const w1 = ((p2[0] - px) * (p0[1] - py) - (p0[0] - px) * (p2[1] - py)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        this.blend(x, y, c0[0] * w0 + c1[0] * w1 + c2[0] * w2, c0[1] * w0 + c1[1] * w1 + c2[1] * w2, c0[2] * w0 + c1[2] * w1 + c2[2] * w2, a);
      }
    }
  }

  /** Text in a small pixel font (upper case), `scale` pixels per font pixel, with a dark outline. */
  text(x, y, string, color, scale = 1) {
    const s = String(string).toUpperCase();
    for (const [dx, dy, a] of [[-1, 0, 0.8], [1, 0, 0.8], [0, -1, 0.8], [0, 1, 0.8], [1, 1, 0.8]]) {
      this.glyphs(x + dx, y + dy, s, [16, 16, 20, a], scale);
    }
    this.glyphs(x, y, s, color, scale);
  }

  glyphs(x, y, s, [r, g, b, a = 1], scale) {
    let cx = x;
    for (const ch of s) {
      const rows = FONT[ch] ?? FONT['?'];
      for (let row = 0; row < 7; row++) {
        for (let col = 0; col < 5; col++) {
          if (!(rows[row] & (16 >> col))) continue;
          for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) this.blend(cx + col * scale + sx, y + row * scale + sy, r, g, b, a);
        }
      }
      cx += 6 * scale;
    }
  }
}

/** Width in pixels of text drawn by Pixels.text. */
export function textWidth(string, scale = 1) {
  return String(string).length * 6 * scale - scale;
}

/** '#rrggbb' or [r, g, b] as [r, g, b]; null for 'transparent' or nothing. */
export function parseColor(color) {
  if (!color || color === 'transparent') return null;
  if (Array.isArray(color)) return color.slice(0, 3);
  const m = /^#?([0-9a-f]{6})$/i.exec(String(color).trim());
  if (!m) throw new Error(`not a colour: ${color} (use #rrggbb or transparent)`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// 5 x 7 pixel font: one number per row, bit 4 is the left column.
const FONT = {
  A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30], C: [14, 17, 16, 16, 16, 17, 14],
  D: [30, 17, 17, 17, 17, 17, 30], E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15], H: [17, 17, 17, 31, 17, 17, 17], I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 2, 18, 12], K: [17, 18, 20, 24, 20, 18, 17], L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17], N: [17, 17, 25, 21, 19, 17, 17], O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16], Q: [14, 17, 17, 17, 21, 18, 13], R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4], U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4], W: [17, 17, 17, 21, 21, 21, 10], X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4], Z: [31, 1, 2, 4, 8, 16, 31],
  0: [14, 17, 19, 21, 25, 17, 14], 1: [4, 12, 4, 4, 4, 4, 14], 2: [14, 17, 1, 2, 4, 8, 31],
  3: [31, 2, 4, 2, 1, 17, 14], 4: [2, 6, 10, 18, 31, 2, 2], 5: [31, 16, 30, 1, 1, 17, 14],
  6: [6, 8, 16, 30, 17, 17, 14], 7: [31, 1, 2, 4, 8, 8, 8], 8: [14, 17, 17, 14, 17, 17, 14],
  9: [14, 17, 17, 15, 1, 2, 12],
  ' ': [0, 0, 0, 0, 0, 0, 0], _: [0, 0, 0, 0, 0, 0, 31], '-': [0, 0, 0, 31, 0, 0, 0],
  '.': [0, 0, 0, 0, 0, 12, 12], ':': [0, 12, 12, 0, 12, 12, 0], '#': [10, 10, 31, 10, 31, 10, 10],
  '/': [0, 1, 2, 4, 8, 16, 0], '(': [2, 4, 8, 8, 8, 4, 2], ')': [8, 4, 2, 2, 2, 4, 8],
  '=': [0, 0, 31, 0, 31, 0, 0], '+': [0, 4, 4, 31, 4, 4, 0], '?': [14, 17, 1, 2, 4, 0, 4],
};

// ---- overlays -------------------------------------------------------------------------------------

const BONE = [120, 200, 255, 0.95];
const BONE_EDGE = [10, 30, 50, 0.9];
const MESH = [255, 255, 255, 0.35];
const HULL = [255, 255, 255, 0.7];
const SHAPES = { boundingbox: [96, 240, 0, 0.9], clipping: [230, 70, 70, 0.9], path: [255, 150, 30, 0.9], point: [241, 241, 0, 0.95] };
const IK = [255, 90, 200, 0.95];

/** A bone's colour from its RRGGBB(AA) hex, else the default. */
function boneColor(bone) {
  const m = /^([0-9a-f]{6})/i.exec(bone.color ?? '');
  if (!m || /^(9{6}|f{6})$/i.test(m[1])) return BONE;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 0.95];
}

/** Blue (0) through green and yellow to red (1), as the editor's weight colours. */
function heat(w) {
  const t = Math.max(0, Math.min(1, w));
  if (t < 0.25) return [0, 4 * t * 255, 255];
  if (t < 0.5) return [0, 255, (1 - 4 * (t - 0.25)) * 255];
  if (t < 0.75) return [4 * (t - 0.5) * 255, 255, 0];
  return [255, (1 - 4 * (t - 0.75)) * 255, 0];
}

/** Draws the overlays of a posed skeleton; `toScreen([x, y])` maps world to pixels. */
function drawOverlays(px, doc, pose, overlays, toScreen) {
  const want = new Set(overlays.filter((o) => !o.startsWith('weights:')));
  const weightsOf = overlays.find((o) => o.startsWith('weights:'))?.slice(8) ?? null;
  const weightBone = weightsOf === null ? -1 : doc.bones.findIndex((b) => b.name === weightsOf);
  if (weightsOf !== null && weightBone < 0) throw new Error(`no bone '${weightsOf}' for the weights overlay`);
  const world = (i) => pose.world[i];

  if (weightBone >= 0 || want.has('mesh')) {
    for (const i of pose.drawOrder) {
      const att = pose.slotAttachment(doc, i);
      if (!att) continue;
      const type = att.type ?? 'region';
      if (type === 'mesh' || type === 'linkedmesh') {
        const source = doc.meshSource(i, att);
        if (!source) continue;
        const flat = pose.worldVertices(doc, i, att);
        const pts = [];
        for (let k = 0; k + 1 < flat.length; k += 2) pts.push(toScreen([flat[k], flat[k + 1]]));
        const tris = source.triangles ?? [];
        if (weightBone >= 0) {
          const w = pts.map((_, v) => (source.weights ? (source.weights[v]?.find((x) => x.bone === weightBone)?.weight ?? 0) : doc.slots[i].bone === weightBone ? 1 : 0));
          for (let t = 0; t + 2 < tris.length; t += 3) {
            const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
            // Triangles the bone does not move stay uncovered, so the picture still reads.
            if (pts[a] && pts[b] && pts[c] && (w[a] || w[b] || w[c])) px.triangle(pts[a], pts[b], pts[c], heat(w[a]), heat(w[b]), heat(w[c]), 0.55);
          }
        }
        if (want.has('mesh')) {
          for (let t = 0; t + 2 < tris.length; t += 3) {
            const [a, b, c] = [pts[tris[t]], pts[tris[t + 1]], pts[tris[t + 2]]];
            if (!a || !b || !c) continue;
            px.line(a[0], a[1], b[0], b[1], 1, MESH);
            px.line(b[0], b[1], c[0], c[1], 1, MESH);
            px.line(c[0], c[1], a[0], a[1], 1, MESH);
          }
          const hull = Math.min(source.hull ?? 0, pts.length);
          for (let v = 0; v < hull; v++) {
            const a = pts[v];
            const b = pts[(v + 1) % hull];
            px.line(a[0], a[1], b[0], b[1], 1.5, HULL);
          }
          for (const p of pts) px.disc(p[0], p[1], 1.6, HULL);
        }
      } else if (weightBone >= 0 && type === 'region' && doc.slots[i].bone === weightBone) {
        const q = pose.quads(doc).find((x) => x.slot === i);
        if (q) {
          // A region moves with its bone alone (weight 1): its outline, as filling would also cover
          // the image's transparent margin.
          const pts = q.positions.map(toScreen);
          const [r, g, bl] = heat(1);
          for (let k = 0; k < 4; k++) px.line(pts[k][0], pts[k][1], pts[(k + 1) % 4][0], pts[(k + 1) % 4][1], 2, [r, g, bl, 0.9]);
        }
      }
    }
  }

  if (want.has('shapes')) {
    for (const i of pose.drawOrder) {
      const att = pose.slotAttachment(doc, i);
      const color = att && SHAPES[att.type];
      if (!color) continue;
      if (att.type === 'point') {
        const m = pose.attachmentWorld ? pose.attachmentWorld(doc, i, att) : world(doc.slots[i].bone);
        const [x, y] = toScreen(m.apply([0, 0]));
        const [tx, ty] = toScreen(m.apply([12 / Math.max(1e-6, Math.hypot(m.a, m.b)), 0]));
        px.line(x - 5, y, x + 5, y, 1.5, color);
        px.line(x, y - 5, x, y + 5, 1.5, color);
        px.line(x, y, tx, ty, 1.5, color);
        continue;
      }
      const flat = pose.worldVertices(doc, i, att);
      const pts = [];
      for (let k = 0; k + 1 < flat.length; k += 2) pts.push(toScreen([flat[k], flat[k + 1]]));
      if (att.type === 'path') {
        // Path vertices are Bézier control points: handle, anchor, handle. Draw through the anchors.
        const anchors = pts.filter((_, k) => k % 3 === 1);
        for (let k = 0; k + 1 < anchors.length; k++) px.line(anchors[k][0], anchors[k][1], anchors[k + 1][0], anchors[k + 1][1], 2, color);
        if (att.closed && anchors.length > 2) px.line(anchors.at(-1)[0], anchors.at(-1)[1], anchors[0][0], anchors[0][1], 2, color);
        for (const a of anchors) px.disc(a[0], a[1], 2.5, color);
      } else {
        for (let k = 0; k < pts.length; k++) {
          const a = pts[k];
          const b = pts[(k + 1) % pts.length];
          px.line(a[0], a[1], b[0], b[1], 2, color);
        }
      }
    }
  }

  if (want.has('bones')) {
    doc.bones.forEach((bone, i) => {
      const m = world(i);
      const head = toScreen([m.tx, m.ty]);
      const color = boneColor(bone);
      if (bone.length) {
        const tip = toScreen([m.a * bone.length + m.tx, m.b * bone.length + m.ty]);
        const len = Math.hypot(tip[0] - head[0], tip[1] - head[1]);
        const w = Math.max(2, Math.min(7, len / 8));
        px.line(head[0], head[1], tip[0], tip[1], w + 2, BONE_EDGE);
        px.line(head[0], head[1], tip[0], tip[1], w, color);
        px.disc(head[0], head[1], w * 0.8 + 1, BONE_EDGE);
        px.disc(head[0], head[1], w * 0.8, color);
      } else {
        // A point bone: a ring with a tick for its rotation.
        const tick = toScreen([m.a * (10 / Math.max(1e-6, Math.hypot(m.a, m.b))) + m.tx, m.b * (10 / Math.max(1e-6, Math.hypot(m.a, m.b))) + m.ty]);
        px.ring(head[0], head[1], 4, 2, color);
        px.line(head[0], head[1], tick[0], tick[1], 1.5, color);
      }
    });
  }

  if (want.has('ik')) {
    for (const c of doc.ik ?? []) {
      const target = world(c.target);
      const [x, y] = toScreen([target.tx, target.ty]);
      const last = c.bones.at(-1);
      if (last !== undefined) {
        const m = world(last);
        const len = doc.bones[last].length ?? 0;
        const tip = toScreen([m.a * len + m.tx, m.b * len + m.ty]);
        px.line(tip[0], tip[1], x, y, 1.5, [IK[0], IK[1], IK[2], 0.6]);
      }
      px.ring(x, y, 6, 2, IK);
      px.line(x - 9, y, x + 9, y, 1.5, IK);
      px.line(x, y - 9, x, y + 9, 1.5, IK);
    }
  }

  if (want.has('labels')) {
    doc.bones.forEach((bone, i) => {
      const m = world(i);
      const len = bone.length || 0;
      const [x, y] = toScreen([m.a * len * 0.5 + m.tx, m.b * len * 0.5 + m.ty]);
      px.text(Math.round(x + 4), Math.round(y - 3), bone.name, [255, 255, 255, 1]);
    });
  }
}

/** Where each bone is in the picture: head and tip in pixels, and its world rotation in degrees. */
function legendOf(doc, pose, toScreen) {
  return doc.bones.map((bone, i) => {
    const m = pose.world[i];
    const head = toScreen([m.tx, m.ty]).map((v) => Math.round(v));
    const tip = toScreen([m.a * (bone.length || 0) + m.tx, m.b * (bone.length || 0) + m.ty]).map((v) => Math.round(v));
    return { bone: bone.name, head, tip, rotation: Math.round(m.decompose().rotation * 10) / 10 };
  });
}

// ---- pictures -------------------------------------------------------------------------------------

function smoothOf(doc) {
  return doc.textureFilter !== 'nearest' && !(doc.pixelGrid > 0);
}

/**
 * One moment of `animation` (or the setup pose) as a picture. Options: `animation`, `time`
 * (seconds), `fps` (physics steps, default 30), `skin`, `size` (longest side in pixels, default
 * 640) or `scale` (pixels per world unit), `bounds` ([x0, y0, x1, y1] world units to frame),
 * `pose` (draw this posed Pose instead of playing the animation),
 * `background` ('#rrggbb' or 'transparent'), `overlays` (OVERLAYS and 'weights:<bone>').
 * Returns { width, height, rgba, frame: { x0, y1, scale }, time, legend }.
 */
export function renderView(doc, lookup, options = {}) {
  const { animation = null, time = 0, fps = 30, overlays = [], background = DEFAULT_BACKGROUND } = options;
  let out = null;
  const draw = (pose) => {
    const bounds = options.bounds ?? poseBounds(doc, pose, overlays.length > 0);
    const f = frameFor(bounds, options);
    const toScreen = ([x, y]) => [(x - f.x0) * f.k, (f.y1 - y) * f.k];
    const soft = new SoftRenderer(f.width, f.height, { x0: f.x0, y1: f.y1, scale: 1 / f.k }, { smooth: smoothOf(doc) });
    soft.drawSkeleton(doc, pose, lookup);
    const px = new Pixels(f.width, f.height);
    px.fill(background);
    px.over(soft.resolve(), f.width, f.height);
    drawOverlays(px, doc, pose, overlays, toScreen);
    out = { width: f.width, height: f.height, rgba: px.data, frame: { x0: f.x0, y1: f.y1, scale: 1 / f.k }, time, legend: legendOf(doc, pose, toScreen) };
  };
  // A pose given as it is (the editor's, with what is being dragged), else played to the time.
  if (options.pose) draw(options.pose);
  else posesAt(doc, animation, [Math.max(0, time)], fps, draw);
  return out;
}

/**
 * Times for a contact sheet of an animation of `duration`: `times` as given, else `count` evenly
 * spaced from `from` to `to` (both included), else every `step` seconds.
 */
export function sheetTimes(duration, { times = null, from = 0, to = duration, count = null, step = null } = {}) {
  if (times?.length) return [...times].map((t) => Math.max(0, t)).sort((a, b) => a - b);
  const end = Math.max(from, Math.min(to, duration));
  if (step) {
    const out = [];
    for (let t = from; t <= end + 1e-9 && out.length < 400; t += step) out.push(Math.round(t * 1e6) / 1e6);
    return out;
  }
  const n = Math.max(1, Math.min(400, count ?? 12));
  if (n === 1 || end <= from) return [from];
  return Array.from({ length: n }, (_, i) => Math.round((from + ((end - from) * i) / (n - 1)) * 1e6) / 1e6);
}

/**
 * Several moments of an animation side by side, all framed alike so motion reads across cells.
 * Options as renderView, plus the times (see sheetTimes), `columns`, `cell` (longest side of a
 * cell in pixels, default 256) and `captions` (frame and time in each cell, default true).
 * Returns { width, height, rgba, columns, cells: [{ time, frame, x, y, width, height }] }.
 */
export function renderSheet(doc, lookup, options = {}) {
  const { animation, fps = 30, overlays = [], background = DEFAULT_BACKGROUND, captions = true } = options;
  const anim = doc.animations.find((a) => a.name === animation);
  if (!anim) throw new Error(`no animation '${animation}'`);
  const times = sheetTimes(anim.duration, options);
  let bounds = options.bounds ?? null;
  if (!bounds) posesAt(doc, animation, times, fps, (pose) => (bounds = poseBounds(doc, pose, overlays.length > 0, bounds)));
  const f = frameFor(bounds, { size: options.cell ?? 256, scale: options.scale ?? null });
  const columns = Math.max(1, Math.min(times.length, options.columns ?? Math.ceil(Math.sqrt(times.length))));
  const rows = Math.ceil(times.length / columns);
  const gap = 4;
  const width = columns * f.width + (columns - 1) * gap;
  const height = rows * f.height + (rows - 1) * gap;
  if (width * height > 8192 * 8192) throw new Error('the sheet would be too large: use fewer frames or a smaller cell');
  const sheet = new Pixels(width, height);
  if (parseColor(background)) sheet.fill(GAP);
  const soft = new SoftRenderer(f.width, f.height, { x0: f.x0, y1: f.y1, scale: 1 / f.k }, { smooth: smoothOf(doc) });
  const cells = [];
  let n = 0;
  posesAt(doc, animation, times, fps, (pose, time) => {
    const cx = (n % columns) * (f.width + gap);
    const cy = Math.floor(n / columns) * (f.height + gap);
    const cell = new Pixels(f.width, f.height);
    cell.fill(background);
    soft.clear();
    soft.drawSkeleton(doc, pose, lookup);
    cell.over(soft.resolve(), f.width, f.height);
    drawOverlays(cell, doc, pose, overlays, ([x, y]) => [(x - f.x0) * f.k, (f.y1 - y) * f.k]);
    const frame = Math.round(time * fps);
    if (captions) cell.text(4, 4, `${frame}  ${time.toFixed(2)}S`, [255, 255, 255, 1]);
    sheet.over(cell.data, f.width, f.height, cx, cy);
    cells.push({ time, frame, x: cx, y: cy, width: f.width, height: f.height });
    n++;
  });
  return { width, height, rgba: sheet.data, columns, cells, frame: { x0: f.x0, y1: f.y1, scale: 1 / f.k } };
}

// SPDX-License-Identifier: MIT OR Apache-2.0
// The metrics window (View ▸ Metrics): what the frame on screen costs a game to update and draw,
// measured as a runtime works (core/metrics.js). With a slot selected, the attachment rows read
// "the slot / the whole skeleton". It follows the frame loop: edits, the time and playback.

import { countTimelines, measurePose } from '../core/metrics.js';
import { Mode, selSlot } from './app.js';
import { makeDraggable } from './logwindow.js';
import { closeButton, hint } from './ui.js';
import { h } from './widgets.js';
import { t } from './i18n.js';
import { has } from './workspaces.js';

/** Redrawn at most this often (ms): enough to read during playback, cheap on large rigs. */
const EVERY = 100;

let win = null;

export const metricsOpen = () => !!win;

/** Shows or hides the metrics window. */
export function toggleMetricsWindow(app) {
  if (win) closeMetricsWindow();
  else openMetricsWindow(app);
}

export function closeMetricsWindow() {
  if (!win) return;
  win.el.remove();
  win = null;
}

export function openMetricsWindow(app) {
  if (win) return;
  const body = h('div', { class: 'metrics-body' });
  const header = h('div', { class: 'float-header' }, h('b', null, t('Metrics')), h('span', { class: 'float-spacer' }), closeButton(() => closeMetricsWindow()));
  const el = h('div', { class: 'float-window metrics-window' }, header, body, hint(t('The frame on screen. With a slot selected: the slot / everything.'), { docs: 'interface#metrics' }));
  makeDraggable(el, header);
  document.body.append(el);
  win = { el, body, key: null, at: 0 };
  updateMetricsWindow(app, performance.now());
}

/** Called every frame: measures again when the project, the selection or the time changed. */
export function updateMetricsWindow(app, now) {
  if (!win) return;
  if (!has(app, 'metrics')) return closeMetricsWindow();
  const key = `${app.version}|${app.timeVersion}|${app.time}|${app.anim}|${app.mode}`;
  if (key === win.key || now - win.at < EVERY) return;
  win.key = key;
  win.at = now;
  win.body.replaceChildren(...rows(app));
}

const number = new Intl.NumberFormat();

function rows(app) {
  const doc = app.doc;
  const pose = app.pose();
  const textureOf = (name) => (app.images.map?.has(name) ? name : null);
  const all = measurePose(doc, pose, textureOf);
  const slot = selSlot(app.sel);
  const sel = slot !== null && doc.slots[slot] ? measurePose(doc, pose, textureOf, { slots: new Set([slot]) }) : null;
  const value = (get) => (sel ? `${number.format(get(sel))} / ${number.format(get(all))}` : number.format(get(all)));
  const line = (label, title, text) => [h('span', { title }, label), h('span', { class: 'metrics-value', title }, text)];
  const heading = (label) => h('div', { class: 'metrics-heading' }, label);
  const anim = app.mode === Mode.Animate ? app.currentAnimation() : null;
  return [
    heading(t('Skeleton')),
    ...line(t('Bones'), t('World transforms computed every frame'), number.format(all.skeleton.bones)),
    ...line(t('Constraints'), t('IK, transform, path and physics constraints solved every frame'), number.format(all.skeleton.constraints)),
    ...line(t('Slots'), t('The most attachments that can show at once'), number.format(all.skeleton.slots)),
    heading(t('Attachments')),
    ...line(t('Total'), t('In every skin. They cost nothing to draw.'), value((m) => m.attachments.total)),
    ...line(t('Visible'), t('Shown in this frame, of any type'), value((m) => m.attachments.visible)),
    ...line(t('Vertices'), t('Sent to the GPU, after clipping'), value((m) => m.vertices)),
    ...line(t('Vertex transforms'), t('Vertices moved by bones: a weighted vertex once per bone with weight on it'), value((m) => m.vertexTransforms)),
    ...line(t('Triangles'), t('Sent to the GPU, after clipping'), value((m) => m.triangles)),
    ...line(t('Area (pixels)'), t('Pixels filled at full size, transparent ones and overlaps included'), value((m) => m.area)),
    ...(all.clipping.polygons
      ? [
          ...line(t('Clipping masks'), t('Clipping attachments in effect'), value((m) => m.clipping.polygons)),
          ...line(t('Clipped triangles'), t('Triangles cut by a clipping mask. Clipping is costly: keep this low.'), value((m) => m.clipping.trianglesIn)),
        ]
      : []),
    ...(all.missing ? line(t('Missing images'), t('Attachments not drawn: their image is missing'), value((m) => m.missing)) : []),
    heading(t('Drawing')),
    ...line(t('Draw calls'), t('A new one at each change of texture or blend mode in the draw order'), number.format(all.drawCalls)),
    ...line(t('With one atlas page'), t('Draw calls when every image is packed on one atlas page'), number.format(all.drawCallsOneTexture)),
    ...(anim ? [heading(t('Animation')), ...line(t('Timelines'), t('Keyed channels the animation applies every frame'), number.format(countTimelines(anim)))] : []),
  ];
}

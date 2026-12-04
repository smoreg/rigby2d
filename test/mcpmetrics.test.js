// SPDX-License-Identifier: MIT OR Apache-2.0
// Drawing cost: measurePose on a small rig with every case (regions, a weighted mesh, clipping, a
// blend change, a missing image), and measure_rig on the bundled Rigbytron project.

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { transform } from '../src/core/math.js';
import { Animation, makeKey } from '../src/core/animation.js';
import { countTimelines, measurePose, peaks } from '../src/core/metrics.js';
import { Skeleton, makeAttachment, makeBone, makeSlot } from '../src/core/model.js';
import { Pose } from '../src/core/pose.js';
import { createMetricsTools } from '../src/mcp/metrics.js';
import { Workspace } from '../src/mcp/tools.js';

const REPO = path.resolve(fileURLToPath(import.meta.url), '../..');

/** Draw order: region a, a clip, region b (outside the clip), weighted mesh c (additive), d (no image). */
function rig() {
  const doc = new Skeleton();
  doc.bones.push(makeBone('arm', 0, transform(0, 0, 0), 50));
  doc.slots.push(makeSlot('a', 0, makeAttachment('a', 'a', transform(-75, 0, 0), 20, 20)));
  const clip = { name: 'clip', type: 'clipping', vertexCount: 4, vertices: [-100, -100, -50, -100, -50, 100, -100, 100], end: 2 };
  doc.slots.push(makeSlot('clip', 0, clip));
  doc.slots.push(makeSlot('b', 0, makeAttachment('b', 'b', transform(200, 0, 0), 20, 20)));
  const v = [
    [{ bone: 0, x: 0, y: 0, weight: 1 }],
    [{ bone: 0, x: 10, y: 0, weight: 0.5 }, { bone: 1, x: 10, y: 0, weight: 0.5 }],
    [{ bone: 1, x: 10, y: 10, weight: 1 }],
    [{ bone: 0, x: 0, y: 10, weight: 0.5 }, { bone: 1, x: 0, y: 10, weight: 0.5 }],
  ];
  const mesh = { name: 'c', type: 'mesh', image: 'a', hull: 4, uvs: [0, 1, 1, 1, 1, 0, 0, 0], triangles: [0, 1, 2, 0, 2, 3], weights: v, width: 10, height: 10 };
  doc.slots.push({ ...makeSlot('c', 0, mesh), blend: 'additive' });
  doc.slots.push(makeSlot('d', 0, makeAttachment('d', 'missing', transform(0, 0, 0), 20, 20)));
  return doc;
}

test('measurePose counts what a runtime draws', () => {
  const doc = rig();
  const pose = new Pose(doc);
  pose.updateWorld(doc);
  const textureOf = (name) => (name === 'a' || name === 'b' ? name : null);
  const m = measurePose(doc, pose, textureOf);
  assert.deepEqual(m.skeleton, { bones: 2, constraints: 0, slots: 5 });
  // d is shown but not drawn (its image is missing).
  assert.deepEqual(m.attachments, { total: 5, visible: 5, region: 2, mesh: 1, clipping: 1, boundingbox: 0, path: 0, point: 0 });
  // b is clipped away entirely: a's quad and c's two triangles reach the GPU.
  assert.deepEqual([m.vertices, m.triangles], [8, 4]);
  // Regions a and b (4 each), the clip's 4 vertices, and c's 6 bone influences.
  assert.equal(m.vertexTransforms, 18);
  // a is 20 x 20, c 10 x 10; b fills nothing.
  assert.equal(m.area, 500);
  assert.deepEqual(m.clipping, { polygons: 1, slots: 1, trianglesIn: 2, trianglesOut: 0 });
  // Texture a (normal), then a again but additive: two batches; on one page, the blend still splits.
  assert.deepEqual([m.drawCalls, m.drawCallsOneTexture, m.textures, m.blendModes], [2, 2, 1, 2]);
  assert.deepEqual(m.weighted, { meshes: 1, vertices: 4, influences: 6 });
  assert.equal(m.missing, 1);

  // The selected slot alone; batching stays the whole skeleton's.
  const c = measurePose(doc, pose, textureOf, { slots: new Set([3]) });
  assert.deepEqual([c.attachments.total, c.attachments.visible, c.attachments.mesh, c.vertices, c.triangles, c.vertexTransforms, c.area], [1, 1, 1, 4, 2, 6, 100]);
  assert.equal(c.drawCalls, m.drawCalls);
  assert.equal(c.skeleton.bones, 2);
});

test('countTimelines counts what an animation applies', () => {
  const anim = new Animation('a', 1);
  assert.equal(countTimelines(anim), 0);
  const bone = anim.boneTimelineMut(1);
  bone.rotate.push(makeKey(0, 10), makeKey(1, 20));
  bone.translate.push(makeKey(0, { x: 0, y: 0 }));
  anim.slotTimelineMut(0).attachment.push(makeKey(0, 'a'));
  anim.deform.push({ skin: null, slot: 3, attachment: 'c', keys: [makeKey(0, { offset: 0, vertices: [] })] });
  anim.drawOrder.push(makeKey(0, null));
  anim.events.push({ time: 0, name: 'step' }, { time: 0.5, name: 'step' });
  anim.boneTimelineMut(2); // no keys: not applied
  assert.equal(countTimelines(anim), 6);
  assert.equal(countTimelines(undefined), 0);
});

test('measurePose: a texture change splits a batch, one atlas page does not', () => {
  const doc = rig();
  doc.slots[1].attachment = null; // no clipping: b is drawn
  doc.slots[3].blend = 'normal';
  const pose = new Pose(doc);
  pose.updateWorld(doc);
  const perImage = measurePose(doc, pose, (name) => (name === 'missing' ? null : name));
  assert.deepEqual([perImage.drawCalls, perImage.drawCallsOneTexture, perImage.triangles], [3, 1, 6]);
  const onePage = measurePose(doc, pose, (name) => (name === 'missing' ? null : 'page.png'));
  assert.equal(onePage.drawCalls, 1);
});

test('peaks keep the maximum, its first time and the mean', () => {
  const p = peaks();
  const m = (triangles) => ({ vertices: 1, triangles, vertexTransforms: 4, area: 100, drawCalls: 1, drawCallsOneTexture: 1, weighted: { influences: 0 }, clipping: { trianglesOut: 0 } });
  p.add(m(4), 0);
  p.add(m(10), 0.5);
  p.add(m(10), 1);
  assert.deepEqual(p.result().triangles, { max: 10, at: 0.5, mean: 8 });
});

test('measure_rig on Rigbytron: the setup pose, a moment and every frame', async () => {
  const [tool] = createMetricsTools(new Workspace([REPO]));
  const rigby = 'branding/rigbytron/rigbytron.rigby';
  const setup = await tool.handler({ path: rigby });
  assert.equal(setup.animation, null);
  assert.match(setup.textureSource, /one per image/);
  assert.ok(setup.vertices > 0 && setup.triangles > 0);
  assert.equal(setup.drawCalls, setup.textures); // each image its own texture, all normal blending
  assert.equal(setup.missing, 0);

  const at = await tool.handler({ path: rigby, animation: 'release', frame: 3, fps: 30 });
  assert.equal(at.time, 0.1);
  assert.ok(at.timelines > 0);
  assert.equal(setup.timelines, undefined);
  const all = await tool.handler({ path: rigby, animation: 'release', fps: 30 });
  assert.equal(all.frames, Math.round(all.duration * 30) + 1);
  assert.ok(all.peaks.triangles.max >= all.peaks.triangles.mean);
  assert.equal(all.heaviest.triangles, all.peaks.triangles.max);

  await assert.rejects(tool.handler({ path: rigby, animation: 'nope' }), /No animation 'nope'/);
  await assert.rejects(tool.handler({ path: rigby, time: 1 }), /need an animation/);
});

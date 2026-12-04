// SPDX-License-Identifier: MIT OR Apache-2.0
// The desktop editor loads the open project again when its file changes on disk (filewatch.js).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Animation } from '../src/core/animation.js';
import { transform } from '../src/core/math.js';
import { Skeleton, makeBone, makeSlot } from '../src/core/model.js';
import { FileWatch, restoreView, viewOf } from '../src/editor/filewatch.js';

/** A fake disk: path -> stamp. */
function disk() {
  const files = new Map();
  return { files, stamp: async (p) => files.get(p) ?? null };
}

test('a watched file counts as changed once its stamp moves, not for the editor\'s own writes', async () => {
  const d = disk();
  d.files.set('/a.rigby', '1:100');
  const w = new FileWatch(d.stamp);
  assert.equal(await w.changed(), null); // nothing watched
  await w.watch('/a.rigby');
  assert.equal(await w.changed(), null);
  d.files.set('/a.rigby', '2:120'); // written from outside
  assert.equal(await w.changed(), '2:120');
  await w.accept(); // loaded again
  assert.equal(await w.changed(), null);
  // The editor's own save: changes during it are not reported, and its result is known after.
  await w.during(async () => {
    d.files.set('/a.rigby', '3:130');
    assert.equal(await w.changed(), null);
  });
  assert.equal(await w.changed(), null);
  // Missing for a moment (replaced by rename): no change until it is back, different.
  d.files.delete('/a.rigby');
  assert.equal(await w.changed(), null);
  d.files.set('/a.rigby', '4:140');
  assert.equal(await w.changed(), '4:140');
  // Declined (unsaved work kept): not asked again about that version, asked about the next.
  w.decline('4:140');
  assert.equal(await w.changed(), null);
  d.files.set('/a.rigby', '5:150');
  assert.equal(await w.changed(), '5:150');
  // A stamp that throws reads as missing.
  const broken = new FileWatch(async () => {
    throw new Error('denied');
  });
  await broken.watch('/b.rigby');
  assert.equal(await broken.changed(), null);
});

function rig() {
  const doc = new Skeleton();
  doc.bones.push(makeBone('arm', 0, transform(), 10), makeBone('hand', 1, transform(), 5));
  doc.slots.push(makeSlot('body', 0, null), makeSlot('cape', 1, null));
  const walk = new Animation('walk', 1);
  const run = new Animation('run', 0.5);
  doc.animations.push(walk, run);
  return doc;
}

test('the view comes back by name on the document loaded again', () => {
  const before = rig();
  const app = { doc: before, anim: 1, mode: 'animate', time: 0.4, sel: { bone: 2 }, multi: new Set([1, 2]) };
  const view = viewOf(app);
  assert.deepEqual(view, { animation: 'run', mode: 'animate', time: 0.4, bone: 'hand', slot: null, bones: ['arm', 'hand'] });
  // Outside, a bone was added in front and the run got shorter.
  const after = rig();
  after.bones.splice(1, 0, makeBone('spine', 0, transform(), 8));
  after.bones[2].parent = 1;
  after.bones[3].parent = 2;
  after.animations[1].duration = 0.25;
  const multi = app.multi;
  Object.assign(app, { doc: after, anim: 0, mode: 'setup', time: 0, sel: null });
  restoreView(app, view);
  assert.equal(app.anim, 1);
  assert.equal(app.mode, 'animate');
  assert.equal(app.time, 0.25); // clamped to the new length
  assert.deepEqual(app.sel, { bone: 3 }); // 'hand' moved from 2 to 3
  assert.equal(app.multi, multi); // the same Set
  assert.deepEqual([...app.multi], [2, 3]);
  // A selected slot, and things that no longer exist.
  const slotView = viewOf({ doc: before, anim: null, mode: 'setup', time: 0, sel: { slot: 1 }, multi: new Set() });
  assert.equal(slotView.slot, 'cape');
  after.slots.pop();
  restoreView(app, slotView);
  assert.equal(app.sel, null);
  assert.equal(app.time, 0);
});

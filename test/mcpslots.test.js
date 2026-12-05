// SPDX-License-Identifier: MIT OR Apache-2.0
// MCP slot tools: add_image into a work file and into an export's images folder, the setup draw
// order, and draw order keys, alone and inside batch_edit.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createEditTools } from '../src/mcp/edits.js';
import { encodePng } from '../src/mcp/png.js';
import { Workspace, createTools, loadProject } from '../src/mcp/tools.js';

const REPO = path.resolve(fileURLToPath(import.meta.url), '../..');
const RIGBY = path.join(REPO, 'branding/rigbytron/rigbytron.rigby');
const JSON_FILE = path.join(REPO, 'branding/rigbytron/export/rigbytron.json');

async function sandbox() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rigby-slots-')));
  const tools = new Map([...createTools(new Workspace([dir])), ...createEditTools(new Workspace([dir]))].map((t) => [t.name, t]));
  const call = (name, args) => tools.get(name).handler(args);
  const png = (name, width, height) => fs.writeFile(path.join(dir, name), encodePng({ width, height, data: new Uint8Array(width * height * 4).fill(200) }));
  return { dir, call, png };
}

test('add_image stores the picture in a work file and shows it on a new slot', async () => {
  const { dir, call, png } = await sandbox();
  await fs.copyFile(RIGBY, path.join(dir, 'rt.rigby'));
  await png('badge.png', 40, 20);
  const r = await call('add_image', { path: 'rt.rigby', image: 'badge.png', slot: 'badge', bone: 'chest', x: 10, y: 5, rotation: 15, scaleX: 2, scaleY: 0.5 });
  assert.equal(r.createdSlot, true);
  assert.equal(r.shown, true);
  const p = await loadProject(path.join(dir, 'rt.rigby'));
  assert.ok(p.entries.has('images/badge.png'));
  const slot = p.doc.slots.at(-1);
  assert.equal(slot.name, 'badge');
  assert.equal(p.doc.bones[slot.bone].name, 'chest');
  assert.deepEqual([slot.attachments[0].width, slot.attachments[0].height, slot.attachments[0].offset.x, slot.attachments[0].offset.rotation, slot.attachments[0].offset.scale_x, slot.attachments[0].offset.scale_y], [40, 20, 10, 15, 2, 0.5]);
  assert.ok(p.doc.images.some((i) => i.name === 'badge' && i.width === 40));
  // A second picture on the same slot, hidden; the same name again is refused.
  await png('badge2.png', 8, 8);
  const hidden = await call('add_image', { path: 'rt.rigby', image: 'badge2.png', slot: 'badge', show: false });
  assert.equal(hidden.shown, false);
  await assert.rejects(call('add_image', { path: 'rt.rigby', image: 'badge.png', slot: 'badge' }), /already exists/);
  await assert.rejects(call('add_image', { path: 'rt.rigby', image: 'badge.png', slot: 'other', bone: 'nobody', name: 'x' }), /No bone 'nobody'/);
  // An existing slot keeps its bone: asking for another one is a mistake, not a move.
  await assert.rejects(call('add_image', { path: 'rt.rigby', image: 'badge2.png', slot: 'badge', bone: 'root', name: 'y' }), /is on bone 'chest', not 'root'/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('add_image puts the picture in a skeleton export\'s images folder', async () => {
  const { dir, call, png } = await sandbox();
  const json = JSON.parse(await fs.readFile(JSON_FILE, 'utf8'));
  await fs.writeFile(path.join(dir, 'rt.json'), JSON.stringify(json));
  await png('patch.png', 16, 16);
  // No atlas and no images folder next to it: the folder is started.
  const r = await call('add_image', { path: 'rt.json', image: 'patch.png', slot: 'patch' });
  assert.equal(r.stored, path.join(dir, 'images', 'patch.png'));
  assert.ok((await fs.stat(r.stored)).size > 0);
  const p = await loadProject(path.join(dir, 'rt.json'));
  assert.equal(p.doc.slots.at(-1).attachment, 'patch');
  // An export that keeps its images in an atlas is refused, and nothing is written.
  await fs.copyFile(JSON_FILE, path.join(dir, 'atlas.json'));
  for (const f of await fs.readdir(path.dirname(JSON_FILE))) if (/\.(atlas|png)$/.test(f)) await fs.copyFile(path.join(path.dirname(JSON_FILE), f), path.join(dir, f));
  await assert.rejects(call('add_image', { path: 'atlas.json', image: 'patch.png', slot: 'p2', name: 'p2' }), /texture atlas/);
  await assert.rejects(fs.stat(path.join(dir, 'images', 'p2.png')));
  await fs.rm(dir, { recursive: true, force: true });
});

test('set_draw_order reorders slots and keys follow them; draw order keys are relative to that time', async () => {
  const { dir, call } = await sandbox();
  await fs.copyFile(RIGBY, path.join(dir, 'rt.rigby'));
  const names = (await call('describe_rig', { path: 'rt.rigby' })).slots.map((s) => s.name);
  const [first, second] = names;
  const last = names.at(-1);
  const moved = await call('set_draw_order', { path: 'rt.rigby', slot: first, in_front_of: last });
  assert.deepEqual(moved.order, [...names.slice(1), first]);
  const back = await call('set_draw_order', { path: 'rt.rigby', order: names });
  assert.deepEqual(back.order, names);
  await assert.rejects(call('set_draw_order', { path: 'rt.rigby', order: names.slice(1) }), /every slot exactly once/);
  await assert.rejects(call('set_draw_order', { path: 'rt.rigby', slot: first }), /exactly one of in_front_of and behind/);

  const k1 = await call('set_draw_order_key', { path: 'rt.rigby', animation: 'hold', time: 0.5, slot: first, in_front_of: last });
  assert.equal(k1.order.at(-1), first);
  // A later key moves from the order in effect then: 'second' goes behind 'first', which is now last.
  const k2 = await call('set_draw_order_key', { path: 'rt.rigby', animation: 'hold', time: 1, slot: second, behind: first });
  assert.deepEqual(k2.order.slice(-2), [second, first]);
  const reset = await call('set_draw_order_key', { path: 'rt.rigby', animation: 'hold', time: 1.5, reset: true });
  assert.deepEqual(reset.order, names);
  const sample = await call('sample_pose', { path: 'rt.rigby', animation: 'hold', time: 1.2 });
  assert.deepEqual(sample.drawOrder.slice(-2), [second, first]);

  // Inside batch_edit, with an image added first.
  await fs.writeFile(path.join(dir, 'dot.png'), encodePng({ width: 4, height: 4, data: new Uint8Array(64).fill(255) }));
  const batch = await call('batch_edit', {
    path: 'rt.rigby',
    operations: [
      { op: 'add_image', image: 'dot.png', slot: 'dot', show: false },
      { op: 'set_draw_order', slot: 'dot', behind: first },
      { op: 'set_attachment_key', animation: 'hold', slot: 'dot', time: 0.25, attachment: 'dot' },
    ],
  });
  assert.equal(batch.applied, 3);
  const after = (await call('describe_rig', { path: 'rt.rigby' })).slots.map((s) => s.name);
  assert.equal(after[0], 'dot');
  await fs.rm(dir, { recursive: true, force: true });
});

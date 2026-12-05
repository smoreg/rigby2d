// SPDX-License-Identifier: MIT OR Apache-2.0
// Pictures for the assistant: image content in tool results, the overlay renderer on a small rig
// with a weighted mesh, and render_frame / render_sheet on the bundled Rigbytron project.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Animation } from '../src/core/animation.js';
import { imageLookup } from '../src/core/draw.js';
import { transform } from '../src/core/math.js';
import { Skeleton, makeBone, makeSlot } from '../src/core/model.js';
import { renderSheet, renderView, sheetTimes } from '../src/editor/renderview.js';
import { decodePng } from '../src/mcp/png.js';
import { createServer, withImages } from '../src/mcp/protocol.js';
import { createRenderTools } from '../src/mcp/render.js';
import { Workspace } from '../src/mcp/tools.js';

const REPO = path.resolve(fileURLToPath(import.meta.url), '../..');
const RIGBY = 'branding/rigbytron/rigbytron.rigby';

const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });

test('a tool result can carry PNG pictures after its JSON text', async () => {
  const server = createServer({
    name: 'test',
    version: '1.0.0',
    tools: [{ name: 'pic', description: 'A picture', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, handler: async () => withImages({ ok: true }, [new Uint8Array([1, 2, 3])]) }],
  });
  const res = await server.handle(request(1, 'tools/call', { name: 'pic', arguments: {} }));
  const [text, image] = res.result.content;
  assert.deepEqual(JSON.parse(text.text), { ok: true });
  assert.deepEqual(image, { type: 'image', data: 'AQID', mimeType: 'image/png' });
  // The picture stays out of the structured result.
  assert.deepEqual(JSON.stringify(res.result.structuredContent), '{"ok":true}');
});

/** A 100 x 20 bar on two bones (a bent arm), its mesh weighted from one bone to the other. */
function arm() {
  const doc = new Skeleton();
  // A new skeleton starts with its root bone (0).
  doc.bones.push(makeBone('upper', 0, transform(0, 0, 0), 50));
  doc.bones.push(makeBone('lower', 1, transform(50, 0, 0), 50));
  const xs = [0, 50, 100];
  const vertices = [];
  for (const x of xs) vertices.push([x, 10], [x, -10]);
  const weight = (x) => (x === 0 ? 1 : x === 50 ? 0.5 : 0);
  const mesh = {
    name: 'bar',
    type: 'mesh',
    image: 'bar',
    hull: 6,
    uvs: vertices.flatMap(([x, y]) => [x / 100, (10 - y) / 20]),
    triangles: [0, 1, 2, 1, 3, 2, 2, 3, 4, 3, 5, 4],
    weights: vertices.map(([x, y]) => [
      { bone: 1, x, y, weight: weight(x) },
      { bone: 2, x: x - 50, y, weight: 1 - weight(x) },
    ].filter((w) => w.weight > 0)),
    width: 100,
    height: 20,
  };
  doc.slots.push(makeSlot('bar', 0, mesh));
  doc.images.push({ name: 'bar', path: null, width: 100, height: 20 });
  const anim = new Animation('bend', 1);
  anim.boneTimelineMut(2).rotate.push({ time: 0, value: 0, curve: 'linear' }, { time: 1, value: 90, curve: 'linear' });
  doc.animations.push(anim);
  const tex = { width: 2, height: 2, data: new Uint8ClampedArray(16).fill(200) };
  return { doc, lookup: imageLookup({ bar: tex }) };
}

const differs = (a, b) => a.some((v, i) => v !== b[i]);

test('renderView frames the rig and overlays change the picture', () => {
  const { doc, lookup } = arm();
  const plain = renderView(doc, lookup, { size: 200 });
  assert.equal(Math.max(plain.width, plain.height), 200);
  const bones = renderView(doc, lookup, { size: 200, overlays: ['bones'] });
  const mesh = renderView(doc, lookup, { size: 200, overlays: ['mesh'] });
  const weights = renderView(doc, lookup, { size: 200, overlays: ['weights:upper'] });
  // Overlays draw on top of the same framing, so every one changes some pixels.
  for (const v of [mesh, weights]) {
    assert.equal(v.width, plain.width);
    assert.ok(differs(v.rgba, plain.rgba));
  }
  assert.ok(differs(bones.rgba, plain.rgba));
  // The weights overlay is red where 'upper' owns the vertices (left end), blue where it does not.
  const at = (v, x, y) => Array.from(v.rgba.slice((y * v.width + x) * 4, (y * v.width + x) * 4 + 3));
  const mid = Math.round(weights.height / 2);
  const left = at(weights, 16, mid);
  const right = at(weights, weights.width - 16, mid);
  assert.ok(left[0] > left[2], `left end should be red: ${left}`);
  assert.ok(right[2] > right[0], `right end should be blue: ${right}`);
  // The legend places bones in pixels: 'lower' starts halfway along the bar.
  const lower = weights.legend.find((b) => b.bone === 'lower');
  assert.ok(Math.abs(lower.head[0] - weights.width / 2) < 4);
  assert.throws(() => renderView(doc, lookup, { overlays: ['weights:nobody'] }), /no bone 'nobody'/);
});

test('renderView poses an animation at a time', () => {
  const { doc, lookup } = arm();
  const start = renderView(doc, lookup, { animation: 'bend', time: 0, overlays: ['bones'] });
  const end = renderView(doc, lookup, { animation: 'bend', time: 1, overlays: ['bones'] });
  assert.equal(start.legend.find((b) => b.bone === 'lower').rotation, 0);
  assert.equal(end.legend.find((b) => b.bone === 'lower').rotation, 90);
  // Bent up, the rig is taller than wide.
  assert.ok(end.height > start.height);
});

test('sheetTimes spaces moments evenly, by step, or as given', () => {
  assert.deepEqual(sheetTimes(1, { count: 5 }), [0, 0.25, 0.5, 0.75, 1]);
  assert.deepEqual(sheetTimes(1, { step: 0.5 }), [0, 0.5, 1]);
  assert.deepEqual(sheetTimes(1, { from: 0.5, count: 2 }), [0.5, 1]);
  assert.deepEqual(sheetTimes(1, { times: [0.7, 0.1] }), [0.1, 0.7]);
  assert.deepEqual(sheetTimes(0, {}), [0]);
});

test('renderSheet lays out cells framed alike', () => {
  const { doc, lookup } = arm();
  const sheet = renderSheet(doc, lookup, { animation: 'bend', count: 4, columns: 2, cell: 100, overlays: ['bones'] });
  assert.equal(sheet.cells.length, 4);
  assert.deepEqual(sheet.cells.map((c) => c.frame), [0, 10, 20, 30]);
  const [a, b, c] = sheet.cells;
  assert.equal(a.width, b.width);
  assert.equal(c.y, a.height + 4);
  assert.equal(sheet.width, 2 * a.width + 4);
});

test('render_frame and render_sheet return PNG pictures of the Rigbytron project', async () => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rigby-render-')));
  const tools = new Map(createRenderTools(new Workspace([REPO, tmp])).map((t) => [t.name, t]));
  const server = createServer({ name: 'test', version: '1', tools: [...tools.values()] });
  const call = async (name, args) => (await server.handle(request(1, 'tools/call', { name, arguments: args }))).result;

  const frame = await call('render_frame', { path: RIGBY, size: 320 });
  assert.equal(frame.isError, false);
  const png = decodePng(Buffer.from(frame.content[1].data, 'base64'));
  assert.equal(Math.max(png.width, png.height), 320);
  assert.equal(png.width, frame.structuredContent.width);
  const opaque = (d) => d.filter((_, i) => i % 4 === 3 && d[i] === 255).length;
  assert.equal(opaque(png.data), png.width * png.height); // the background fills the picture
  assert.ok(frame.structuredContent.legend.some((b) => b.bone === 'root'));

  const out = path.join(tmp, 'pose.png');
  const withBones = await call('render_frame', { path: RIGBY, size: 320, overlays: ['bones', 'labels'], background: 'transparent', output: out });
  const written = decodePng(await fs.readFile(out));
  assert.equal(written.width, withBones.structuredContent.width);
  assert.ok(opaque(written.data) < written.width * written.height); // transparent background
  assert.equal((await call('render_frame', { path: RIGBY, output: out })).isError, true); // no overwrite by default

  const sheet = await call('render_sheet', { path: RIGBY, animation: 'release', count: 6, cell: 96 });
  assert.equal(sheet.isError, false);
  assert.equal(sheet.structuredContent.cells.length, 6);
  assert.equal(sheet.structuredContent.columns, 3);
  assert.equal(sheet.content[1].mimeType, 'image/png');

  for (const [args, message] of [
    [{ path: RIGBY, animation: 'nope' }, /No animation 'nope'/],
    [{ path: RIGBY, overlays: ['sparkles'] }, /Unknown overlay/],
    [{ path: RIGBY, skin: 'nope' }, /No skin 'nope'/],
  ]) {
    const r = await call('render_frame', args);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, message);
  }
  await fs.rm(tmp, { recursive: true, force: true });
});

test('render_frame draws a skeleton without its images: the overlays, with a note', async () => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rigby-render-')));
  const skeleton = {
    skeleton: { spine: '4.2.00' },
    bones: [{ name: 'root' }, { name: 'arm', parent: 'root', length: 60, rotation: 30 }],
    slots: [{ name: 'body', bone: 'arm', attachment: 'body' }],
    skins: [{ name: 'default', attachments: { body: { body: { width: 40, height: 20 } } } }],
    animations: { wave: { bones: { arm: { rotate: [{ time: 0, value: 0 }, { time: 0.5, value: 40 }] } } } },
  };
  await fs.writeFile(path.join(tmp, 'bare.json'), JSON.stringify(skeleton));
  const tools = new Map(createRenderTools(new Workspace([tmp, REPO])).map((t) => [t.name, t]));
  const server = createServer({ name: 'test', version: '1', tools: [...tools.values()] });
  const call = async (name, args) => (await server.handle(request(1, 'tools/call', { name, arguments: args }))).result;

  const frame = await call('render_frame', { path: 'bare.json', overlays: ['bones'], background: 'transparent' });
  assert.equal(frame.isError, false, frame.content[0].text);
  assert.match(frame.structuredContent.note, /No images found/);
  const png = decodePng(Buffer.from(frame.content[1].data, 'base64'));
  assert.ok(png.data.some((v, i) => i % 4 === 3 && v > 0), 'the bones are drawn');
  const sheet = await call('render_sheet', { path: 'bare.json', animation: 'wave', count: 3, overlays: ['bones'] });
  assert.equal(sheet.isError, false, sheet.content[0].text);
  assert.match(sheet.structuredContent.note, /No images found/);
  // A project with its images says nothing.
  const rigby = await call('render_frame', { path: path.join(REPO, RIGBY), size: 64 });
  assert.equal(rigby.isError, false, rigby.content[0].text);
  assert.equal(rigby.structuredContent.note, undefined);
  await fs.rm(tmp, { recursive: true, force: true });
});

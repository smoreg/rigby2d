// SPDX-License-Identifier: MIT OR Apache-2.0
// Premultiplied alpha from the pixels (issue #51): legacy atlases have no `pma` line, so a
// premultiplied page must be recognised by its pixels, or by "pma" in its file name.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { parseAtlas } from '../src/core/atlas.js';
import { looksPremultiplied, pagePremultiplied } from '../src/core/pma.js';
import { decodePng, encodePng } from '../src/mcp/png.js';
import { Workspace, createTools } from '../src/mcp/tools.js';

/** A square of `size` pixels, all one straight-alpha colour. */
function solid(size, [r, g, b, a]) {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i += 4) data.set([r, g, b, a], i);
  return data;
}

/** The same pixels premultiplied, as a premultiplied atlas page stores them. */
function premultiplied(data) {
  const out = new Uint8Array(data);
  for (let i = 0; i < out.length; i += 4) for (let c = 0; c < 3; c++) out[i + c] = Math.round((out[i + c] * out[i + 3]) / 255);
  return out;
}

test('pma: pixels tell premultiplied from straight', () => {
  const straight = solid(8, [240, 200, 40, 96]);
  assert.equal(looksPremultiplied(straight), false);
  assert.equal(looksPremultiplied(premultiplied(straight)), true);
  // Opaque and fully transparent pixels say nothing either way.
  assert.equal(looksPremultiplied(solid(8, [255, 255, 255, 255])), null);
  assert.equal(looksPremultiplied(solid(8, [255, 0, 0, 0])), null);
  // Black edges fit both readings: not enough to call it premultiplied.
  assert.equal(looksPremultiplied(solid(8, [0, 0, 0, 128])), null);
  // A few faint pixels are not enough evidence.
  assert.equal(looksPremultiplied(premultiplied(solid(3, [240, 200, 40, 96]))), null);
  // A canvas round trip may round a faint premultiplied pixel up a little: still premultiplied.
  assert.equal(looksPremultiplied(solid(8, [25, 25, 25, 20])), true);
});

test('pma: legacy atlas pages do not know, current ones do', () => {
  const legacy = parseAtlas('\nold.png\nsize: 8,8\nformat: RGBA8888\nfilter: Linear,Linear\nrepeat: none\nimg\n  rotate: false\n  xy: 0, 0\n  size: 8, 8\n  orig: 8, 8\n  offset: 0, 0\n  index: -1\n');
  assert.equal(legacy.pages[0].pma, false);
  assert.equal(legacy.pages[0].pmaKnown, false);
  const current = parseAtlas('new.png\nsize: 8, 8\nfilter: Linear, Linear\nimg\nbounds: 0, 0, 8, 8\n');
  assert.deepEqual([current.pages[0].pma, current.pages[0].pmaKnown], [false, true]);
  const marked = parseAtlas('\nold.png\nsize: 8,8\npma: true\nimg\n  xy: 0, 0\n  size: 8, 8\n');
  assert.deepEqual([marked.pages[0].pma, marked.pages[0].pmaKnown], [true, true]);

  const page = legacy.pages[0];
  const straight = solid(8, [240, 200, 40, 96]);
  assert.equal(pagePremultiplied(page, straight, 'hero.atlas'), false);
  assert.equal(pagePremultiplied(page, premultiplied(straight), 'hero.atlas'), true);
  // The pixels can't tell: the file name decides.
  const opaque = solid(8, [255, 255, 255, 255]);
  assert.equal(pagePremultiplied(page, opaque, 'hero-pma.atlas'), true);
  assert.equal(pagePremultiplied(page, opaque, 'hero.atlas'), false);
  // A page that says it is straight stays straight whatever its pixels look like.
  assert.equal(pagePremultiplied(current.pages[0], premultiplied(straight), 'x-pma.atlas'), false);
});

test('pma: MCP sprite sheets from a premultiplied legacy atlas keep their colours', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rigby-pma-'));
  const colour = [240, 200, 40, 128];
  await fs.writeFile(path.join(tmp, 'page.png'), encodePng({ width: 8, height: 8, data: premultiplied(solid(8, colour)) }));
  await fs.writeFile(
    path.join(tmp, 'hero.atlas'),
    '\npage.png\nsize: 8,8\nformat: RGBA8888\nfilter: Nearest,Nearest\nrepeat: none\nimg\n  rotate: false\n  xy: 0, 0\n  size: 8, 8\n  orig: 8, 8\n  offset: 0, 0\n  index: -1\n',
  );
  const skeleton = {
    skeleton: { spine: '4.2.00', width: 8, height: 8 },
    bones: [{ name: 'root' }],
    slots: [{ name: 'img', bone: 'root', attachment: 'img' }],
    skins: [{ name: 'default', attachments: { img: { img: { width: 8, height: 8 } } } }],
    animations: { still: { bones: { root: { rotate: [{ time: 0, value: 0 }] } } } },
  };
  await fs.writeFile(path.join(tmp, 'hero.json'), JSON.stringify(skeleton));
  const ws = await Workspace.open([tmp]);
  const tools = Object.fromEntries(createTools(ws).map((t) => [t.name, t.handler]));
  await fs.mkdir(path.join(tmp, 'out'));
  await tools.export_sprite_sheet({ input: 'hero.json', output_folder: 'out', format: 'frames', trim: false, loop: false });
  const files = await fs.readdir(path.join(tmp, 'out', 'hero'));
  const frame = decodePng(await fs.readFile(path.join(tmp, 'out', 'hero', files[0])));
  // The middle of the image: the straight colour again, not a darkened one.
  const i = (Math.floor(frame.height / 2) * frame.width + Math.floor(frame.width / 2)) * 4;
  const [r, g, b, a] = frame.data.subarray(i, i + 4);
  assert.ok(Math.abs(a - colour[3]) <= 2, `alpha ${a}`);
  assert.ok(Math.abs(r - colour[0]) <= 3 && Math.abs(g - colour[1]) <= 3 && Math.abs(b - colour[2]) <= 3, `colour ${[r, g, b]}`);
});

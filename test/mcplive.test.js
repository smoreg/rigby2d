// SPDX-License-Identifier: MIT OR Apache-2.0
// Live link: the MCP server's bridge (src/mcp/live.js) and the editor's end (src/editor/livelink.js)
// talking over loopback HTTP, with a stand-in editor (a document, a fake Python host).

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Animation } from '../src/core/animation.js';
import { transform } from '../src/core/math.js';
import { Skeleton, makeBone } from '../src/core/model.js';
import { Pose } from '../src/core/pose.js';
import { imageLookup } from '../src/core/draw.js';
import { LiveLink, editorStatus } from '../src/editor/livelink.js';
import { LiveBridge, PORT_TRIES, createLiveTools } from '../src/mcp/live.js';
import { decodePng, encodePng } from '../src/mcp/png.js';
import { IMAGES, ToolError } from '../src/mcp/protocol.js';

/** A raw request, so the Origin header is exactly what a browser would send. */
function raw(port, method, path, { origin, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { ...(origin ? { Origin: origin } : {}), 'Content-Type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

function fakeEditor() {
  const doc = new Skeleton();
  doc.name = 'hero';
  doc.bones.push(makeBone('arm', 0, transform(0, 0, 0), 40));
  doc.animations.push(new Animation('wave', 1));
  const calls = [];
  const app = {
    doc,
    anim: 0,
    mode: 'setup',
    time: 0,
    sel: { bone: 1 },
    path: '/work/hero.rigby',
    saveTarget: null,
    images: { map: new Map() },
    dirty: () => false,
    pose() {
      const p = new Pose(this.doc);
      p.updateWorld(this.doc);
      return p;
    },
  };
  const host = {
    runConsole: async (code) => {
      calls.push(code);
      if (code.includes('raise')) return { ok: false, error: "NameError: name 'oops' is not defined", trace: 'Traceback (most recent call last):\n  line 1', output: ['before'] };
      // The script's change: the arm turns.
      doc.bones[1].setup.rotation = 30;
      return { ok: true, value: '30', output: ['turned'] };
    },
  };
  return { app, host, calls };
}

async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('the bridge answers only loopback editors that pair with the one-time code', async () => {
  const bridge = new LiveBridge({ port: 0 });
  const port = await bridge.start();
  try {
    const status = await createLiveTools(bridge)[0].handler({});
    assert.equal(status.connected, false);
    assert.match(status.code, /^\d{6}$/);
    assert.equal(status.port, port);
    // Another web page cannot reach it; the editor's origins get CORS headers.
    const evil = await raw(port, 'POST', '/pair', { origin: 'https://evil.example', body: { code: bridge.code } });
    assert.equal(evil.status, 403);
    const preflight = await raw(port, 'OPTIONS', '/pair', { origin: 'tauri://localhost' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'tauri://localhost');
    // A wrong code is refused; the right one gives a token once.
    assert.equal((await raw(port, 'POST', '/pair', { body: { code: 'nope' } })).status, 403);
    const code = bridge.code;
    const paired = await raw(port, 'POST', '/pair', { origin: 'http://localhost:1420', body: { code } });
    assert.equal(paired.status, 200);
    assert.match(JSON.parse(paired.text).token, /^[0-9a-f]{48}$/);
    assert.notEqual(bridge.code, code); // used
    assert.equal((await raw(port, 'POST', '/pair', { body: { code } })).status, 403);
    assert.equal((await raw(port, 'GET', '/events?token=wrong')).status, 401);
    // Without an editor, the tools say how to connect.
    await assert.rejects(createLiveTools(bridge)[1].handler({ code: '1' }), (e) => e instanceof ToolError && /Live link/.test(e.message) && e.message.includes(String(port)));
  } finally {
    await bridge.stop();
  }
});

test('wrong codes close pairing until the assistant shows a new code', async () => {
  const bridge = new LiveBridge({ port: 0 });
  const port = await bridge.start();
  try {
    const right = bridge.code;
    const wrong = right === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) assert.equal((await raw(port, 'POST', '/pair', { body: { code: wrong } })).status, 403);
    // Even the right code is refused now: guessing on has no chance.
    const refused = await raw(port, 'POST', '/pair', { body: { code: right } });
    assert.equal(refused.status, 403);
    assert.match(JSON.parse(refused.text).error, /new live link code/);
    // live_status (the assistant asking) gives a new code, and that one pairs.
    const status = await createLiveTools(bridge)[0].handler({});
    assert.match(status.code, /^\d{6}$/);
    assert.equal((await raw(port, 'POST', '/pair', { body: { code: status.code } })).status, 200);
  } finally {
    await bridge.stop();
  }
});

test('a second assistant session takes the next free port, not the first one\'s', async () => {
  const first = new LiveBridge({ port: 0 });
  const taken = await first.start();
  const second = new LiveBridge({ port: taken });
  try {
    const port = await second.start();
    assert.ok(port > taken && port < taken + PORT_TRIES, `${port} after ${taken}`);
    assert.equal((await createLiveTools(second)[0].handler({})).port, port);
    // One try only: the taken port is an error.
    await assert.rejects(new LiveBridge({ port: taken }).start(1), /EADDRINUSE/);
  } finally {
    await second.stop();
    await first.stop();
  }
});

test('an editor connected over the live link runs Python, renders and reports', async () => {
  const bridge = new LiveBridge({ port: 0 });
  const port = await bridge.start();
  const { app, host, calls } = fakeEditor();
  const link = new LiveLink(app, { host, encode: async (v) => encodePng({ width: v.width, height: v.height, data: v.rgba }), lookup: imageLookup({}) });
  try {
    assert.equal(await link.connect(port, bridge.code), true);
    await until(() => link.state === 'on' && bridge.connected);
    const [status, python, render, save] = createLiveTools(bridge);

    const s = await status.handler({});
    assert.equal(s.connected, true);
    assert.deepEqual([s.editor.file, s.editor.mode, s.editor.animation, s.editor.selected], ['/work/hero.rigby', 'setup', 'wave', { bone: 'arm' }]);

    const ran = await python.handler({ code: 'import rigby\nrigby.bone("arm")' });
    assert.deepEqual([ran.value, ran.output], ['30', ['turned']]);
    assert.equal(calls.length, 1);
    await assert.rejects(python.handler({ code: 'raise oops' }), (e) => e instanceof ToolError && /NameError/.test(e.message) && /Traceback/.test(e.message) && /before/.test(e.message));

    const pic = await render.handler({ overlays: ['bones', 'labels'], size: 200 });
    const png = decodePng(pic[IMAGES][0].data ? Buffer.from(pic[IMAGES][0].data, 'base64') : null);
    assert.equal(Math.max(png.width, png.height), 200);
    assert.ok(pic.legend.some((b) => b.bone === 'arm' && b.rotation === 30)); // the script's change shows
    await assert.rejects(render.handler({ animation: 'nope' }), /no animation 'nope'/);

    await assert.rejects(save.handler({}), /no work file yet/);
    let saved = 0;
    app.saveTarget = { path: '/work/hero.rigby' };
    app.save = async () => saved++;
    assert.deepEqual(await save.handler({}), { file: '/work/hero.rigby' });
    assert.equal(saved, 1);

    // The editor goes away: requests fail at once instead of waiting.
    link.disconnect();
    await until(() => !bridge.connected);
    await assert.rejects(status.handler({}).then((r) => (r.connected ? r : Promise.reject(new ToolError('No editor is connected')))), /No editor is connected/);
  } finally {
    link.disconnect();
    await bridge.stop();
  }
});

test('a request the editor never answers times out', async () => {
  const bridge = new LiveBridge({ port: 0 });
  const port = await bridge.start();
  const code = bridge.code;
  const { token } = JSON.parse((await raw(port, 'POST', '/pair', { body: { code } })).text);
  // A stream that listens but never replies.
  const req = http.get({ host: '127.0.0.1', port, path: `/events?token=${token}` });
  try {
    await until(() => bridge.connected);
    await assert.rejects(bridge.request('status', {}, 100), /did not answer 'status'/);
  } finally {
    req.destroy();
    await bridge.stop();
  }
});

test('editorStatus names what is open and shown', () => {
  const { app } = fakeEditor();
  app.sel = { slot: 0 };
  app.doc.slots.push({ name: 'body', bone: 0, attachments: [], attachment: null });
  app.mode = 'animate';
  app.time = 0.25;
  const s = editorStatus(app);
  assert.deepEqual([s.name, s.mode, s.time, s.selected, s.bones, s.animations], ['hero', 'animate', 0.25, { slot: 'body' }, 2, ['wave']]);
});

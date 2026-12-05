// SPDX-License-Identifier: MIT OR Apache-2.0
// Live link: the MCP server talks to a Rigby2D editor that is open on the same computer, so an
// assistant can run Python in it (one undo step), see what it shows and save it, while the person
// watches. Started with `--live [port]`; without it the live tools are not offered.
//
// The server listens on 127.0.0.1 only. The editor connects to it, not the other way round:
//   POST /pair    { code }                 -> { token }   (the code live_status shows, used once)
//   GET  /events?token=...                 -> Server-Sent Events: { id, command, args } per request
//   POST /reply   { token, id, ok, result | error, trace }
// Browsers send an Origin with each request: only the editor's own (the desktop app, the local
// development server, rigby2d.com) are answered, so another web page cannot drive the link. The
// pairing code keeps other programs on the computer from taking the editor's place: after a few
// wrong codes no code is taken until the assistant gives the person a new one, so it can't be guessed.

import crypto from 'node:crypto';
import http from 'node:http';

import { ToolError, withImages } from './protocol.js';

export const DEFAULT_PORT = 47821;

/** Origins of the editor: the desktop app (Tauri on each platform), the dev server, the web editor. */
export const EDITOR_ORIGINS = ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost', 'http://localhost:1420', 'http://127.0.0.1:1420', 'https://rigby2d.com', 'https://www.rigby2d.com'];

const MAX_BODY = 32 * 1024 * 1024; // a rendered picture comes back in a reply
const KEEPALIVE_MS = 15000;
const MAX_WRONG_CODES = 5;
/** Ports tried from the wanted one up, when it is taken. */
export const PORT_TRIES = 10;

/** Six digits, easy to type. */
const newCode = () => String(crypto.randomInt(0, 1e6)).padStart(6, '0');

export class LiveBridge {
  constructor({ port = DEFAULT_PORT, origins = EDITOR_ORIGINS, log = () => {} } = {}) {
    this.wantedPort = port;
    this.origins = new Set(origins);
    this.log = log;
    this.code = newCode();
    this.wrongCodes = 0;
    /** Too many wrong codes: pairing waits for a new code from codeToShow(). */
    this.locked = false;
    this.token = null;
    this.stream = null;
    this.pending = new Map();
    this.nextId = 1;
    this.server = null;
    this.port = null;
  }

  /**
   * Starts listening on the wanted port or, when another program (another assistant session) has
   * it, on the next free one of `tries` ports; resolves to the port.
   */
  async start(tries = PORT_TRIES) {
    this.server = http.createServer((req, res) => this.handle(req, res).catch((e) => this.fail(res, 500, e.message)));
    for (let i = 0; ; i++) {
      const port = this.wantedPort === 0 ? 0 : this.wantedPort + i;
      try {
        await new Promise((resolve, reject) => {
          this.server.once('error', reject);
          this.server.listen(port, '127.0.0.1', () => {
            this.server.off('error', reject);
            resolve();
          });
        });
        break;
      } catch (e) {
        if (e.code !== 'EADDRINUSE' || port === 0 || i + 1 >= tries || port >= 65535) throw e;
      }
    }
    this.port = this.server.address().port;
    this.keepalive = setInterval(() => this.stream?.write(': keepalive\n\n'), KEEPALIVE_MS);
    this.keepalive.unref?.();
    return this.port;
  }

  stop() {
    clearInterval(this.keepalive);
    this.stream?.end();
    this.stream = null;
    for (const p of this.pending.values()) p.reject(new ToolError('The live link closed.'));
    this.pending.clear();
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  get connected() {
    return !!this.stream;
  }

  /** The code to give the person: a new one when too many wrong codes closed pairing. */
  codeToShow() {
    if (this.locked) {
      this.code = newCode();
      this.wrongCodes = 0;
      this.locked = false;
    }
    return this.code;
  }

  /** Sends `command` to the editor and resolves to its result (or rejects with its error). */
  request(command, args = {}, timeoutMs = 60000) {
    if (!this.stream) {
      throw new ToolError(
        `No editor is connected. In the Rigby2D editor choose Help ▸ Connect an AI assistant, and under Live link enter port ${this.port} and code ${this.codeToShow()}.`,
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ToolError(`The editor did not answer '${command}' within ${Math.round(timeoutMs / 1000)} s (is a dialog open in it?).`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.stream.write(`data: ${JSON.stringify({ id, command, args })}\n\n`);
    });
  }

  // ---- HTTP ----

  allowedOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return { ok: true, origin: null }; // not a browser: the code still guards
    return { ok: this.origins.has(origin), origin };
  }

  cors(res, origin) {
    if (!origin) return;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    // Chrome's private network access: a public page asking a loopback address.
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }

  fail(res, status, message) {
    if (res.headersSent) return res.end();
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: message }));
  }

  async body(req) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) throw new Error('request too large');
      chunks.push(c);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      return null;
    }
  }

  async handle(req, res) {
    const remote = req.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return this.fail(res, 403, 'loopback only');
    const { ok, origin } = this.allowedOrigin(req);
    if (!ok) return this.fail(res, 403, `origin ${origin} is not a Rigby2D editor`);
    this.cors(res, origin);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();

    if (req.method === 'POST' && url.pathname === '/pair') {
      const body = await this.body(req);
      if (this.locked) return this.fail(res, 403, 'too many wrong codes: ask the assistant for a new live link code');
      if (!body || String(body.code ?? '').trim() !== this.code) {
        // Guessing: after a few wrong codes, no code is taken until the assistant shows a new one.
        if (++this.wrongCodes >= MAX_WRONG_CODES) this.locked = true;
        return this.fail(res, 403, 'wrong code: ask the assistant for the live link code again');
      }
      this.code = newCode(); // used once
      this.wrongCodes = 0;
      this.token = crypto.randomBytes(24).toString('hex');
      this.log('live link: an editor paired');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ token: this.token }));
    }

    const token = url.searchParams.get('token');
    if (req.method === 'GET' && url.pathname === '/events') {
      if (!this.token || token !== this.token) return this.fail(res, 401, 'not paired');
      // One editor at a time: a new stream replaces the old one.
      this.stream?.end();
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      this.stream = res;
      req.on('close', () => {
        if (this.stream === res) {
          this.stream = null;
          for (const p of this.pending.values()) p.reject(new ToolError('The editor disconnected.'));
          this.pending.clear();
          this.log('live link: the editor disconnected');
        }
      });
      this.log('live link: an editor connected');
      return;
    }

    if (req.method === 'POST' && url.pathname === '/reply') {
      const body = await this.body(req);
      if (!body || !this.token || body.token !== this.token) return this.fail(res, 401, 'not paired');
      const p = this.pending.get(body.id);
      if (p) {
        this.pending.delete(body.id);
        if (body.ok) p.resolve(body.result ?? null);
        else p.reject(new ToolError(`${body.error ?? 'failed'}${body.trace ? `\n${body.trace}` : ''}`));
      }
      res.writeHead(204);
      return res.end();
    }
    return this.fail(res, 404, 'not found');
  }
}

const OVERLAYS = { type: 'array', items: { type: 'string' }, description: "As render_frame: 'bones', 'mesh', 'shapes', 'ik', 'labels', 'weights:<bone>'." };

/** The live tools, bound to a started bridge. */
export function createLiveTools(bridge) {
  const empty = { type: 'object', properties: {}, additionalProperties: false };
  return [
    {
      name: 'live_status',
      title: 'Live editor status',
      description:
        "Whether a Rigby2D editor is connected over the live link, and what it shows: the open file, unsaved changes, mode, animation, time, selection. When none is connected, it gives the port and the one-time code the person enters in the editor (Help ▸ Connect an AI assistant ▸ Live link); tell them both.",
      inputSchema: empty,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async () => {
        if (!bridge.connected) return { connected: false, port: bridge.port, code: bridge.codeToShow(), howTo: 'In the Rigby2D editor: Help ▸ Connect an AI assistant ▸ Live link, enter this port and code.' };
        return { connected: true, port: bridge.port, editor: await bridge.request('status', {}, 10000) };
      },
    },
    {
      name: 'live_run_python',
      title: 'Run Python in the open editor',
      description:
        'Runs Python with the rigby scripting API (as run_script) in the connected editor, on the project it has open: the person sees the change at once, and it is one undo step there (Ctrl+Z takes it back). If the code raises, nothing changes and the traceback comes back. Returns the printed output and the value of a last expression. Nothing is saved: use live_save.',
      inputSchema: {
        type: 'object',
        properties: { code: { type: 'string', description: 'Python source, e.g. "import rigby\\nrigby.bone(\'arm\').key(\'rotate\', 30, time=0.5)".' } },
        required: ['code'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: async ({ code }) => bridge.request('python', { code }, 120000),
    },
    {
      name: 'live_render',
      title: 'Picture of the open editor',
      description:
        'A PNG picture of the project open in the connected editor, drawn as render_frame draws a file: by default the pose it shows now (the current animation and time in animate mode), or the setup pose or another animation and time. Unsaved changes included. Overlays as render_frame.',
      inputSchema: {
        type: 'object',
        properties: {
          animation: { type: 'string', description: 'Animation to show instead of the current one.' },
          time: { type: 'number', minimum: 0, description: 'Seconds (with animation, or in the current one).' },
          setup: { type: 'boolean', description: 'The setup pose.' },
          overlays: OVERLAYS,
          size: { type: 'integer', minimum: 32, maximum: 4096, description: 'Longest side in pixels. Default 640.' },
          background: { type: 'string', description: "'#rrggbb' or 'transparent'." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args) => {
        const r = await bridge.request('render', args, 60000);
        const { png, ...rest } = r ?? {};
        if (!png) throw new ToolError('The editor sent no picture.');
        return withImages(rest, [Buffer.from(png, 'base64')]);
      },
    },
    {
      name: 'live_save',
      title: 'Save in the open editor',
      description: "Saves the project in the connected editor, as Ctrl+S does (its .rigby work file). A project that was never saved, or was imported from a skeleton export, has no work file yet: the person saves it once in the editor.",
      inputSchema: empty,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      handler: async () => bridge.request('save', {}, 60000),
    },
  ];
}

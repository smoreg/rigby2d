// SPDX-License-Identifier: MIT OR Apache-2.0
// Pictures for the assistant: render_frame draws one moment of a rig, render_sheet a contact
// sheet of an animation, both as PNG image content the model can look at, with optional overlays
// (bones, mesh wireframes, a bone's weights, shapes, IK targets, bone names). The drawing is
// src/editor/renderview.js, shared with the editor's live link.

import fs from 'node:fs/promises';
import path from 'node:path';

import { imageLookup } from '../core/draw.js';
import { OVERLAYS, renderSheet, renderView } from '../editor/renderview.js';
import { encodePng } from './png.js';
import { ToolError, withImages } from './protocol.js';
import { PATH, READ_ONLY, loadProject, rasterLookup } from './tools.js';

const OVERLAY_ITEMS = { type: 'string', description: `One of ${OVERLAYS.map((o) => `'${o}'`).join(', ')}, or 'weights:<bone>' to colour the meshes by that bone's weights (blue for little, red for 1; triangles it does not move stay uncoloured).` };

const COMMON = {
  path: PATH,
  animation: { type: 'string', description: 'Animation to show. Leave out for the setup pose (render_frame).' },
  skin: { type: 'string', description: "Skin to show ('default' or a skin name). Default: the default skin." },
  overlays: { type: 'array', items: OVERLAY_ITEMS, description: "Drawn over the picture: 'bones' (bones as the editor colours them, point bones as rings), 'mesh' (triangles, hull and vertices of visible meshes), 'shapes' (bounding boxes green, clipping red, paths orange, points yellow), 'ik' (IK targets and the line from the chain's tip), 'labels' (bone names), 'weights:<bone>'." },
  background: { type: 'string', description: "Background colour: '#rrggbb' (default '#3a3d42') or 'transparent'." },
  bounds: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: 'World rectangle to frame, [x0, y0, x1, y1] in skeleton units (Y up). Default: what is drawn, plus the bones when overlays are on.' },
  scale: { type: 'number', exclusiveMinimum: 0, description: 'Pixels per skeleton unit. Overrides size.' },
  fps: { type: 'integer', minimum: 1, maximum: 240, description: 'Frame rate for frame numbers and physics steps. Default: the project frame rate.' },
  output: { type: 'string', description: 'Also write the PNG to this file (inside the workspace).' },
  overwrite: { type: 'boolean', description: 'Replace an existing output file. Default false.' },
};

async function prepare(ws, args) {
  const source = await ws.existing(args.path);
  const p = await loadProject(source);
  if (p.doc.scene) throw new ToolError('Pictures are made from a character, not a scene: pass the character file.');
  const doc = p.doc;
  if (args.skin !== undefined && args.skin !== 'default') {
    if (!doc.skins.some((k) => k.name === args.skin)) throw new ToolError(`No skin '${args.skin}'. Skins: default, ${doc.skins.map((k) => k.name).join(', ')}.`);
    doc.skin = args.skin;
  } else doc.skin = null;
  if (args.animation !== undefined && !doc.animations.some((a) => a.name === args.animation)) {
    throw new ToolError(`No animation '${args.animation}'. Animations: ${doc.animations.map((a) => a.name).join(', ') || 'none'}.`);
  }
  for (const o of args.overlays ?? []) {
    if (o.startsWith('weights:')) {
      if (!doc.bones.some((b) => b.name === o.slice(8))) throw new ToolError(`No bone '${o.slice(8)}' for the weights overlay.`);
    } else if (!OVERLAYS.includes(o)) throw new ToolError(`Unknown overlay '${o}'. Overlays: ${OVERLAYS.join(', ')}, weights:<bone>.`);
  }
  // A skeleton whose pictures are not next to it yet still shows its bones and shapes.
  const lookup = p.imageSource ? await rasterLookup(p) : imageLookup(new Map());
  return { source, doc, lookup, fps: args.fps ?? doc.settings?.fps ?? 30, images: !!p.imageSource };
}

/** Said in the result when no images were found, so an empty picture is not mistaken for a bug. */
const NO_IMAGES = { note: 'No images found next to this skeleton (no .atlas or images folder): only the overlays are drawn.' };

async function writeOutput(ws, args, png) {
  if (!args.output) return null;
  const target = await ws.writable(args.output);
  if (path.extname(target).toLowerCase() !== '.png') throw new ToolError('The output must end in .png.');
  if (!args.overwrite && (await fs.stat(target).then(() => true, () => false))) throw new ToolError(`${args.output} already exists. Pass overwrite: true to replace it.`);
  await fs.writeFile(target, png);
  return target;
}

function drawingError(e) {
  return e instanceof ToolError ? e : new ToolError(`Drawing failed: ${e.message}`);
}

/** The picture tools, bound to a workspace. */
export function createRenderTools(ws) {
  return [
    {
      name: 'render_frame',
      title: 'Render a frame',
      description:
        'Draws the rig at one moment, as a PNG picture you can look at: the setup pose, or an animation at a time or frame (physics plays from the start, as in playback). Overlays show bones, mesh wireframes, a bone\'s weights, shapes, IK targets and bone names. The result also gives each bone\'s head and tip in picture pixels (legend), to tie what you see to bone names. Use it to check a pose, a mesh, weights or a key after editing.',
      inputSchema: {
        type: 'object',
        properties: {
          ...COMMON,
          time: { type: 'number', minimum: 0, description: 'Seconds into the animation. Default 0.' },
          frame: { type: 'integer', minimum: 0, description: 'Frame number at the project frame rate (instead of time).' },
          size: { type: 'integer', minimum: 32, maximum: 4096, description: 'Longest side of the picture in pixels. Default 640.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { ...READ_ONLY, idempotentHint: true },
      handler: async (args) => {
        const { source, doc, lookup, fps, images } = await prepare(ws, args);
        const time = args.frame !== undefined ? args.frame / fps : (args.time ?? 0);
        let view;
        try {
          view = renderView(doc, lookup, { animation: args.animation ?? null, time, fps, size: args.size ?? 640, scale: args.scale ?? null, bounds: args.bounds ?? null, background: args.background, overlays: args.overlays ?? [] });
        } catch (e) {
          throw drawingError(e);
        }
        const png = encodePng({ width: view.width, height: view.height, data: view.rgba });
        const output = await writeOutput(ws, args, png);
        return withImages(
          {
            path: source,
            animation: args.animation ?? null,
            time: Math.round(view.time * 1e4) / 1e4,
            frame: Math.round(view.time * fps),
            skin: args.skin ?? 'default',
            width: view.width,
            height: view.height,
            view: { x0: round(view.frame.x0), y1: round(view.frame.y1), unitsPerPixel: round(view.frame.scale, 5) },
            legend: view.legend,
            ...(images ? {} : NO_IMAGES),
            ...(output ? { output } : {}),
          },
          [png],
        );
      },
    },
    {
      name: 'render_sheet',
      title: 'Render a contact sheet',
      description:
        'Draws several moments of an animation side by side in one PNG picture, framed alike so the motion reads across cells; each cell is captioned with its frame and time. Pick the moments with times, or count (evenly from from to to, default 12 over the whole animation), or step (every so many seconds). Overlays as render_frame. Use it to review a whole motion at a glance: arcs, spacing, holds, pops.',
      inputSchema: {
        type: 'object',
        properties: {
          ...COMMON,
          times: { type: 'array', items: { type: 'number', minimum: 0 }, description: 'Exact times in seconds.' },
          from: { type: 'number', minimum: 0, description: 'First time in seconds. Default 0.' },
          to: { type: 'number', minimum: 0, description: 'Last time in seconds. Default: the end of the animation.' },
          count: { type: 'integer', minimum: 1, maximum: 400, description: 'Number of evenly spaced moments. Default 12.' },
          step: { type: 'number', exclusiveMinimum: 0, description: 'Seconds between moments (instead of count).' },
          columns: { type: 'integer', minimum: 1, maximum: 64, description: 'Cells per row. Default: about square.' },
          cell: { type: 'integer', minimum: 32, maximum: 2048, description: 'Longest side of a cell in pixels. Default 256.' },
          captions: { type: 'boolean', description: 'Frame and time in each cell. Default true.' },
        },
        required: ['path', 'animation'],
        additionalProperties: false,
      },
      annotations: { ...READ_ONLY, idempotentHint: true },
      handler: async (args) => {
        const { source, doc, lookup, fps, images } = await prepare(ws, args);
        let sheet;
        try {
          sheet = renderSheet(doc, lookup, {
            animation: args.animation,
            fps,
            times: args.times ?? null,
            from: args.from ?? 0,
            to: args.to ?? Infinity,
            count: args.count ?? null,
            step: args.step ?? null,
            columns: args.columns,
            cell: args.cell ?? 256,
            scale: args.scale ?? null,
            bounds: args.bounds ?? null,
            background: args.background,
            overlays: args.overlays ?? [],
            captions: args.captions ?? true,
          });
        } catch (e) {
          throw drawingError(e);
        }
        const png = encodePng({ width: sheet.width, height: sheet.height, data: sheet.rgba });
        const output = await writeOutput(ws, args, png);
        return withImages(
          {
            path: source,
            animation: args.animation,
            width: sheet.width,
            height: sheet.height,
            columns: sheet.columns,
            cells: sheet.cells.map((c) => ({ frame: c.frame, time: Math.round(c.time * 1e4) / 1e4, x: c.x, y: c.y })),
            cellSize: sheet.cells.length ? [sheet.cells[0].width, sheet.cells[0].height] : null,
            ...(images ? {} : NO_IMAGES),
            ...(output ? { output } : {}),
          },
          [png],
        );
      },
    },
  ];
}

function round(v, digits = 3) {
  const k = 10 ** digits;
  return Math.round(v * k) / k;
}

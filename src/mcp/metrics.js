// SPDX-License-Identifier: MIT OR Apache-2.0
// measure_rig: what drawing a rig costs a game, at a moment or over an animation (src/core/metrics.js).
// Like Spine's Metrics view: bones, attachments, vertices, triangles, area, draw calls, clipping,
// skinning, timelines.

import fs from 'node:fs/promises';
import path from 'node:path';

import { parseAtlas } from '../core/atlas.js';
import { countTimelines, measurePose, peaks } from '../core/metrics.js';
import { posesAt } from '../editor/renderview.js';
import { ToolError } from './protocol.js';
import { PATH, READ_ONLY, loadProject } from './tools.js';

/**
 * Which texture each image is drawn from: its atlas page for a skeleton export with an atlas,
 * otherwise the image itself (as an engine draws loose images, or before packing). Missing images
 * give null. Returns { textureOf, textureSource }.
 */
async function texturesOf(p) {
  if (p.imageSource?.startsWith('atlas ')) {
    const atlas = parseAtlas(await fs.readFile(path.join(path.dirname(p.file), p.imageSource.slice(6)), 'utf8'));
    const page = new Map();
    for (const pg of atlas.pages) for (const r of pg.regions) page.set(r.name, pg.name);
    return { textureOf: (name) => page.get(name) ?? null, textureSource: `atlas pages (${atlas.pages.length})` };
  }
  if (p.images) {
    const known = new Set(p.images);
    return { textureOf: (name) => (known.has(name) ? name : null), textureSource: 'one per image (not packed into an atlas)' };
  }
  return { textureOf: (name) => name, textureSource: 'one per image (images not found)' };
}

const round = (v) => Math.round(v * 1000) / 1000;

export function createMetricsTools(ws) {
  return [
    {
      name: 'measure_rig',
      title: 'Measure drawing cost',
      description:
        "What the rig costs a game, as Spine's Metrics view shows it: bones and constraints to compute, attachments (in all skins and shown), vertices transformed by bones and sent to the GPU, triangles, area (pixels filled at full size, overdraw included), draw calls (a new batch each time the texture or blend mode changes along the draw order), clipping (polygons, slots clipped, triangles before and after), skinning (weighted vertices and bone influences) and the timelines an animation applies. For the setup pose, an animation at a time, or every frame of an animation (then the peak of each measure, when it happens and the mean). Draw calls count atlas pages for a skeleton export with an atlas, otherwise one texture per image; drawCallsOneTexture is the count with every image on one atlas page. Read only.",
      inputSchema: {
        type: 'object',
        properties: {
          path: PATH,
          animation: { type: 'string', description: 'Animation to measure. Leave out for the setup pose.' },
          time: { type: 'number', minimum: 0, description: 'Seconds into the animation. Leave out (with animation) to measure every frame.' },
          frame: { type: 'integer', minimum: 0, description: 'Frame number instead of time.' },
          skin: { type: 'string', description: "Skin to show ('default' or a skin name). Default: the default skin." },
          fps: { type: 'integer', minimum: 1, maximum: 240, description: 'Frames per second for frame numbers and for measuring every frame. Default: the project frame rate.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: READ_ONLY,
      handler: async (args) => {
        const p = await loadProject(await ws.existing(args.path));
        const doc = p.doc;
        if (doc.scene) throw new ToolError('Measure a character, not a scene: pass the character file.');
        if (args.skin !== undefined && args.skin !== 'default') {
          if (!doc.skins.some((k) => k.name === args.skin)) throw new ToolError(`No skin '${args.skin}'. Skins: default, ${doc.skins.map((k) => k.name).join(', ')}.`);
          doc.skin = args.skin;
        } else doc.skin = null;
        const anim = args.animation === undefined ? null : doc.animations.find((a) => a.name === args.animation);
        if (args.animation !== undefined && !anim) throw new ToolError(`No animation '${args.animation}'. Animations: ${doc.animations.map((a) => a.name).join(', ') || 'none'}.`);
        if ((args.time !== undefined || args.frame !== undefined) && !anim) throw new ToolError('time and frame need an animation.');
        const fps = args.fps ?? doc.settings?.fps ?? 30;
        const { textureOf, textureSource } = await texturesOf(p);
        const base = { animation: anim?.name ?? null, skin: args.skin ?? 'default', textureSource, ...(anim ? { timelines: countTimelines(anim) } : {}) };
        if (!anim || args.time !== undefined || args.frame !== undefined) {
          const time = args.frame !== undefined ? args.frame / fps : (args.time ?? 0);
          let m;
          posesAt(doc, anim?.name ?? null, [time], fps, (pose) => (m = measurePose(doc, pose, textureOf)));
          return { ...base, ...(anim ? { time: round(time) } : {}), ...m };
        }
        // Every frame, the last one included.
        const count = Math.max(1, Math.round(anim.duration * fps) + 1);
        const times = Array.from({ length: count }, (_, i) => Math.min(anim.duration, i / fps));
        const track = peaks();
        let heaviest = null;
        posesAt(doc, anim.name, times, fps, (pose, time) => {
          const m = measurePose(doc, pose, textureOf);
          track.add(m, time);
          if (!heaviest || m.triangles > heaviest.triangles) heaviest = { time: round(time), ...m };
        });
        const result = track.result();
        for (const v of Object.values(result)) {
          v.at = round(v.at);
          v.mean = round(v.mean);
        }
        return { ...base, frames: count, fps, duration: round(anim.duration), peaks: result, heaviest };
      },
    },
  ];
}

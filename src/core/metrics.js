// SPDX-License-Identifier: MIT OR Apache-2.0
// What drawing a posed skeleton costs a game, as a runtime draws it: the attachments shown, the
// vertices and triangles sent to the GPU, the draw calls (a new one each time the texture or the
// blend mode changes along the draw order), the work of clipping and of weighted meshes.

import { drawSkeletonGeometry } from './draw.js';

/**
 * Measures one pose. `textureOf(image)` names the texture an image is drawn from (its atlas page,
 * or the image itself when there is no atlas) or null when the image is missing.
 * Returns {
 *   attachments: { region, mesh, clipping },   shown in the draw order
 *   vertices, triangles,                       sent to the GPU (after clipping)
 *   drawCalls, textures, blendModes,           batches, and the textures and blend modes they use
 *   drawCallsOneTexture                        batches if every image were on one atlas page
 *   weighted: { meshes, vertices, influences },  bone influences are the skinning work per frame
 *   clipping: { polygons, slots, trianglesIn, trianglesOut },  slots clipped and their triangles
 *   missing                                    attachments whose image is missing (not drawn)
 * }
 */
export function measurePose(sk, pose, textureOf) {
  const m = {
    attachments: { region: 0, mesh: 0, clipping: 0 },
    vertices: 0,
    triangles: 0,
    drawCalls: 0,
    drawCallsOneTexture: 0,
    textures: 0,
    blendModes: 0,
    weighted: { meshes: 0, vertices: 0, influences: 0 },
    clipping: { polygons: 0, slots: 0, trianglesIn: 0, trianglesOut: 0 },
    missing: 0,
  };
  // What clipping applies to which slot, and the triangles each attachment has before it.
  const clippedBy = new Set();
  let clipEnd;
  let clipping = false;
  for (const i of pose.drawOrder) {
    const att = sk.slots[i] ? pose.slotAttachment(sk, i) : null;
    const type = att ? (att.type ?? 'region') : null;
    if (type === 'clipping') {
      m.attachments.clipping++;
      m.clipping.polygons++;
      clipping = true;
      clipEnd = att.end === i ? null : (att.end ?? null);
    } else if (type === 'region' || type === 'mesh' || type === 'linkedmesh') {
      const source = type === 'region' ? att : sk.meshSource(i, att);
      if (source && textureOf(pose.imageOf(i, type === 'mesh' ? source : att)) === null) m.missing++;
      else if (source) {
        if (type === 'region') m.attachments.region++;
        else m.attachments.mesh++;
        if (source.weights) {
          m.weighted.meshes++;
          m.weighted.vertices += source.weights.length;
          for (const v of source.weights) m.weighted.influences += v.length;
        }
        if (clipping) {
          clippedBy.add(i);
          m.clipping.slots++;
          m.clipping.trianglesIn += type === 'region' ? 2 : source.triangles.length / 3;
        }
      }
    }
    if (clipping && clipEnd === i) clipping = false;
  }
  const textures = new Set();
  const blends = new Set();
  let batch = null;
  let blendBatch = null;
  let slot = -1;
  const lookup = (image) => {
    const tex = textureOf(image);
    return tex === null ? null : { tex, trim: [0, 0, 1, 1], map: (u, v, out) => ((out[0] = u), (out[1] = v)) };
  };
  drawSkeletonGeometry(
    sk,
    pose,
    lookup,
    (tex, blend, positions, uvs, triangles) => {
      m.vertices += positions.length / 2;
      m.triangles += triangles.length / 3;
      if (clippedBy.has(slot)) m.clipping.trianglesOut += triangles.length / 3;
      textures.add(tex);
      blends.add(blend);
      const key = `${tex}\u0000${blend}`;
      if (key !== batch) {
        m.drawCalls++;
        batch = key;
      }
      if (blend !== blendBatch) {
        m.drawCallsOneTexture++;
        blendBatch = blend;
      }
    },
    { between: (i) => (slot = i) },
  );
  m.textures = textures.size;
  m.blendModes = blends.size;
  return m;
}

/** The measures `peaks` follows over an animation, as paths into a measurePose result. */
export const PEAK_MEASURES = ['vertices', 'triangles', 'drawCalls', 'drawCallsOneTexture', 'weighted.influences', 'clipping.trianglesOut'];

const valueAt = (m, key) => key.split('.').reduce((o, k) => o[k], m);

/**
 * Follows measures over poses: `add(m, time)` for each, then `result()` gives, for each of
 * PEAK_MEASURES, { max, at, mean } (`at` the first time it peaks).
 */
export function peaks() {
  const out = Object.fromEntries(PEAK_MEASURES.map((k) => [k, { max: -Infinity, at: 0, sum: 0 }]));
  let n = 0;
  return {
    add(m, time) {
      n++;
      for (const k of PEAK_MEASURES) {
        const v = valueAt(m, k);
        const p = out[k];
        p.sum += v;
        if (v > p.max) {
          p.max = v;
          p.at = time;
        }
      }
    },
    result: () => Object.fromEntries(PEAK_MEASURES.map((k) => [k, { max: out[k].max, at: out[k].at, mean: n ? out[k].sum / n : 0 }])),
  };
}

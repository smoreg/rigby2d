// SPDX-License-Identifier: MIT OR Apache-2.0
// What a posed skeleton costs a game, as a runtime draws and updates it: the bones and constraints
// to compute, the attachments shown, the vertices transformed and sent to the GPU, the pixels
// filled, the draw calls (a new one each time the texture or the blend mode changes along the draw
// order), the work of clipping and of weighted meshes, and the timelines an animation applies.

import { BONE_CHANNELS, SLOT_CHANNELS } from './animation.js';
import { compileConstraints } from './constraints.js';
import { drawSkeletonGeometry } from './draw.js';
import { vertexCount } from './model.js';

const VERTEX_TYPES = new Set(['mesh', 'linkedmesh', 'clipping', 'boundingbox', 'path']);

/** Vertices moved by bones for one attachment: one per bone influence when weighted. */
function transforms(att) {
  if (att.weights) return att.weights.reduce((n, v) => n + v.length, 0);
  return vertexCount(att);
}

/**
 * Measures one pose. `textureOf(image)` names the texture an image is drawn from (its atlas page,
 * or the image itself when there is no atlas) or null when the image is missing. With `slots` (a
 * Set of slot indices), the attachment measures count only those slots; draw calls, textures and
 * blend modes stay those of the whole skeleton, as batching depends on everything drawn.
 * Returns {
 *   skeleton: { bones, constraints, slots },   computed every frame, whatever is shown
 *   attachments: { total, visible,             in every skin; shown in the draw order (any type)
 *     region, mesh, clipping, boundingbox, path, point },  shown, by type (regions and meshes drawn)
 *   vertices, triangles,                       sent to the GPU (after clipping)
 *   vertexTransforms,                          vertices moved by bones (weighted: one per influence)
 *   area,                                      pixels filled at full size, overdraw included
 *   drawCalls, textures, blendModes,           batches, and the textures and blend modes they use
 *   drawCallsOneTexture                        batches if every image were on one atlas page
 *   weighted: { meshes, vertices, influences },  bone influences are the skinning work per frame
 *   clipping: { polygons, slots, trianglesIn, trianglesOut },  slots clipped and their triangles
 *   missing                                    attachments whose image is missing (not drawn)
 * }
 */
export function measurePose(sk, pose, textureOf, { slots: only = null } = {}) {
  const counted = (i) => !only || only.has(i);
  let total = 0;
  sk.slots.forEach((s, i) => counted(i) && (total += s.attachments.length));
  for (const skin of sk.skins) for (const e of skin.slots) if (counted(e.slot)) total += e.attachments.length;
  const m = {
    skeleton: { bones: sk.bones.length, constraints: sk.ik.length + compileConstraints(sk).length, slots: sk.slots.length },
    attachments: { total, visible: 0, region: 0, mesh: 0, clipping: 0, boundingbox: 0, path: 0, point: 0 },
    vertices: 0,
    triangles: 0,
    vertexTransforms: 0,
    area: 0,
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
      clipping = true;
      clipEnd = att.end === i ? null : (att.end ?? null);
    }
    if (att && counted(i)) {
      m.attachments.visible++;
      if (type === 'clipping') {
        m.attachments.clipping++;
        m.clipping.polygons++;
        m.vertexTransforms += transforms(att);
      } else if (type === 'boundingbox' || type === 'path') {
        m.attachments[type]++;
        m.vertexTransforms += transforms(att);
      } else if (type === 'point') m.attachments.point++;
      else if (type === 'region' || type === 'mesh' || type === 'linkedmesh') {
        const source = type === 'region' ? att : sk.meshSource(i, att);
        if (source && textureOf(pose.imageOf(i, type === 'mesh' ? source : att)) === null) m.missing++;
        else if (source) {
          if (type === 'region') m.attachments.region++;
          else m.attachments.mesh++;
          m.vertexTransforms += type === 'region' ? 4 : transforms(source);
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
      if (counted(slot)) {
        m.vertices += positions.length / 2;
        m.triangles += triangles.length / 3;
        if (clippedBy.has(slot)) m.clipping.trianglesOut += triangles.length / 3;
        for (let k = 0; k + 2 < triangles.length; k += 3) {
          const a = triangles[k] * 2;
          const b = triangles[k + 1] * 2;
          const c = triangles[k + 2] * 2;
          m.area += Math.abs((positions[b] - positions[a]) * (positions[c + 1] - positions[a + 1]) - (positions[c] - positions[a]) * (positions[b + 1] - positions[a + 1])) / 2;
        }
      }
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
  m.area = Math.round(m.area);
  m.textures = textures.size;
  m.blendModes = blends.size;
  return m;
}

/**
 * The timelines an animation applies every frame, as a runtime counts them: each keyed bone and
 * slot channel, each deformed attachment, each IK constraint, the draw order and the events.
 */
export function countTimelines(anim) {
  if (!anim) return 0;
  let n = 0;
  for (const tl of anim.bones) for (const ch of BONE_CHANNELS) if (tl[ch]?.length) n++;
  for (const tl of anim.slots) for (const ch of SLOT_CHANNELS) if (tl[ch]?.length) n++;
  for (const tl of [...anim.deform, ...anim.ik]) if (tl.keys.length) n++;
  if (anim.drawOrder.length) n++;
  if (anim.events.length) n++;
  return n;
}

/** The measures `peaks` follows over an animation, as paths into a measurePose result. */
export const PEAK_MEASURES = ['vertices', 'triangles', 'vertexTransforms', 'area', 'drawCalls', 'drawCallsOneTexture', 'weighted.influences', 'clipping.trianglesOut'];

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

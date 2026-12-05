// SPDX-License-Identifier: MIT OR Apache-2.0
// MCP editing tools for what a slot draws and in which order: add_image puts a PNG on a slot (a new
// slot when needed), set_draw_order reorders the setup draw order, set_draw_order_key keys a draw
// order change in an animation. They run inside batch_edit like the other edits.

import fsSync from 'node:fs';
import path from 'node:path';

import { STEPPED } from '../core/curve.js';
import { setKey } from '../core/animation.js';
import { makeAttachment, makeSlot } from '../core/model.js';
import { applyDrawOrder } from '../core/pose.js';
import { decodePng } from './png.js';
import { ToolError } from './protocol.js';

const SAME_TIME = 5e-4;

const ORDER = {
  type: 'array',
  items: { type: 'string' },
  description: 'Every slot name once, back to front (the first is drawn behind the others).',
};
const MOVE = {
  slot: { type: 'string', description: 'Slot to move (instead of order).' },
  in_front_of: { type: 'string', description: 'Draw `slot` right in front of this slot.' },
  behind: { type: 'string', description: 'Draw `slot` right behind this slot.' },
};

function slotOf(doc, name) {
  const i = doc.slots.findIndex((s) => s.name === name);
  if (i < 0) throw new ToolError(`No slot '${name}'. Slots: ${doc.slots.map((s) => s.name).join(', ') || 'none'}.`);
  return i;
}

/**
 * The draw order (slot indices, back to front) an `order` list or a move asks for, starting from
 * `current` (slot indices).
 */
function wantedOrder(doc, current, args) {
  if (args.order) {
    if (args.slot !== undefined) throw new ToolError('Give either order or slot with in_front_of / behind, not both.');
    const n = doc.slots.length;
    if (args.order.length !== n || new Set(args.order).size !== n) throw new ToolError(`order must list every slot exactly once (${n} names).`);
    return args.order.map((name) => slotOf(doc, name));
  }
  if (args.slot === undefined) throw new ToolError('Give order (every slot), or slot with in_front_of or behind.');
  if ((args.in_front_of === undefined) === (args.behind === undefined)) throw new ToolError('Give exactly one of in_front_of and behind.');
  const moving = slotOf(doc, args.slot);
  const anchor = slotOf(doc, args.in_front_of ?? args.behind);
  if (anchor === moving) throw new ToolError('A slot cannot move relative to itself.');
  const out = current.filter((i) => i !== moving);
  const at = out.indexOf(anchor);
  out.splice(args.in_front_of !== undefined ? at + 1 : at, 0, moving);
  return out;
}

/** A file inside the workspace, checked without awaiting (edits run inside batch_edit). */
function existingSync(ws, p) {
  let real;
  try {
    real = fsSync.realpathSync(path.resolve(ws.roots[0], p));
  } catch {
    throw new ToolError(`File not found: ${p}`);
  }
  if (!ws.inside(real)) throw new ToolError(`Access denied: ${p} is outside the workspace (${ws.roots.join(', ')}).`);
  return real;
}

/** Where a project keeps its images, for a new one: 'work' (inside the .rigby) or a folder path. */
function imageHome(p) {
  if (p.format === 'rigby') return 'work';
  if (p.imageSource?.startsWith('folder ')) return path.join(path.dirname(p.file), p.imageSource.slice(7));
  if (p.imageSource?.startsWith('atlas ')) {
    throw new ToolError(`This export keeps its images in the texture atlas ${p.imageSource.slice(6)}, which add_image cannot repack. Open it in the editor and save a .rigby work file, or use an images folder.`);
  }
  // No images anywhere yet: start the images folder next to the export.
  return path.join(path.dirname(p.file), 'images');
}

/** The slot tools, for createEditTools. */
export function slotTools(ws, base, EDIT) {
  return [
    {
      name: 'add_image',
      title: 'Add image',
      description:
        "Put a PNG picture on a slot as a new region attachment, like the editor's Add image. The slot is created on `bone` (default root) when it does not exist, in front of the others. The image is centred on the bone, moved by x, y (in the bone's space: x along the bone), turned by rotation and scaled. A .rigby work file stores the picture inside it; a skeleton export gets it in its images folder. Shown in the setup pose unless show is false (then key it with set_attachment_key).",
      inputSchema: {
        type: 'object',
        properties: {
          ...base,
          image: { type: 'string', description: 'PNG file to add (inside the workspace).' },
          slot: { type: 'string', description: 'Slot to put it on; created when missing.' },
          bone: { type: 'string', description: 'Bone for a new slot. Default: root. An existing slot keeps its bone.' },
          name: { type: 'string', description: 'Attachment and image name. Default: the file name without .png.' },
          x: { type: 'number' },
          y: { type: 'number' },
          rotation: { type: 'number', description: 'Degrees, counterclockwise.' },
          scaleX: { type: 'number' },
          scaleY: { type: 'number' },
          show: { type: 'boolean', description: 'Show it in the setup pose. Default true.' },
        },
        required: ['path', 'image', 'slot'],
        additionalProperties: false,
      },
      annotations: EDIT,
      apply: (doc, args, p) => {
        const file = existingSync(ws, args.image);
        let png;
        let bytes;
        try {
          bytes = fsSync.readFileSync(file);
          png = decodePng(bytes);
        } catch (e) {
          throw new ToolError(`Cannot read ${args.image} as a PNG: ${e.message}`);
        }
        const name = (args.name ?? path.basename(file, path.extname(file))).trim();
        if (!name) throw new ToolError('The image name must not be empty.');
        const home = imageHome(p);
        const known = new Set([...doc.images.map((i) => i.name), ...(p.images ?? []), ...(p.addedImages?.keys() ?? [])]);
        const target = home === 'work' ? `images/${name}.png` : path.join(home, `${name}.png`);
        if (known.has(name) || (home !== 'work' && fsSync.existsSync(target))) throw new ToolError(`An image named '${name}' already exists. Pass another name.`);
        let slot = doc.slots.findIndex((s) => s.name === args.slot);
        const created = slot < 0;
        if (created) {
          const boneName = args.bone ?? 'root';
          const bone = doc.bones.findIndex((b) => b.name === boneName);
          if (bone < 0) throw new ToolError(`No bone '${boneName}'. Bones: ${doc.bones.map((b) => b.name).join(', ') || 'none'}.`);
          doc.slots.push(makeSlot(args.slot, bone, null));
          slot = doc.slots.length - 1;
        } else if (args.bone !== undefined && doc.bones[doc.slots[slot].bone].name !== args.bone) {
          throw new ToolError(`Slot '${args.slot}' is on bone '${doc.bones[doc.slots[slot].bone].name}', not '${args.bone}'. Leave bone out, or use a new slot.`);
        }
        const s = doc.slots[slot];
        if (s.attachments.some((a) => a.name === name)) throw new ToolError(`Slot '${args.slot}' already has an attachment '${name}'.`);
        const offset = { x: args.x ?? 0, y: args.y ?? 0, rotation: args.rotation ?? 0, scale_x: args.scaleX ?? 1, scale_y: args.scaleY ?? 1, shear_x: 0, shear_y: 0 };
        s.attachments.push(makeAttachment(name, name, offset, png.width, png.height));
        if (args.show ?? true) s.attachment = name;
        doc.images.push({ name, path: null, width: png.width, height: png.height });
        if (home === 'work') p.entries.set(target, new Uint8Array(bytes));
        else (p.addedImages ??= new Map()).set(name, { file: target, bytes });
        (p.images ??= []).push(name);
        return { slot: args.slot, createdSlot: created, attachment: name, width: png.width, height: png.height, shown: s.attachment === name, stored: home === 'work' ? 'in the work file' : target };
      },
    },
    {
      name: 'set_draw_order',
      title: 'Set draw order',
      description:
        'Change the setup draw order: give order (every slot, back to front), or move one slot in_front_of or behind another. Keys, skins and constraints follow their slots.',
      inputSchema: {
        type: 'object',
        properties: { ...base, order: ORDER, ...MOVE },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: EDIT,
      apply: (doc, args) => {
        const wanted = wantedOrder(doc, doc.slots.map((_, i) => i), args);
        const names = wanted.map((i) => doc.slots[i].name);
        // Move the slots into place one by one; each move keeps every reference to them.
        for (let to = 0; to < names.length; to++) doc.moveSlot(doc.slots.findIndex((s) => s.name === names[to]), to);
        return { order: doc.slots.map((s) => s.name) };
      },
    },
    {
      name: 'set_draw_order_key',
      title: 'Key draw order',
      description:
        "Key a draw order change in an animation from a time on (held until the next draw order key): give order (every slot, back to front), or move one slot in_front_of or behind another (relative to the order at that time), or reset: true for the setup order. Replaces a draw order key at the same time.",
      inputSchema: {
        type: 'object',
        properties: {
          ...base,
          animation: { type: 'string', description: 'Animation name.' },
          time: { type: 'number', minimum: 0, description: 'Seconds.' },
          order: ORDER,
          ...MOVE,
          reset: { type: 'boolean', description: 'Back to the setup draw order.' },
        },
        required: ['path', 'animation', 'time'],
        additionalProperties: false,
      },
      annotations: EDIT,
      apply: (doc, args) => {
        const anim = doc.animations.find((a) => a.name === args.animation);
        if (!anim) throw new ToolError(`No animation '${args.animation}'. Animations: ${doc.animations.map((a) => a.name).join(', ') || 'none'}; add one with add_animation.`);
        const time = Math.round(args.time * 1e6) / 1e6;
        const n = doc.slots.length;
        let offsets = null;
        if (!args.reset) {
          // The order in effect at that time: the last key at or before it.
          const before = anim.drawOrder.filter((k) => k.time <= time + SAME_TIME).at(-1);
          const current = applyDrawOrder(n, before?.value ?? null);
          const wanted = wantedOrder(doc, current, args);
          offsets = wanted.map((slot, at) => ({ slot, offset: at - slot })).sort((a, b) => a.slot - b.slot);
          if (offsets.every((o) => o.offset === 0)) offsets = null;
        } else if (args.order || args.slot !== undefined) throw new ToolError('Give reset, or order / slot, not both.');
        setKey(anim.drawOrder, time, offsets, STEPPED);
        if (time > anim.duration) anim.duration = time;
        return { animation: anim.name, time, order: applyDrawOrder(n, offsets).map((i) => doc.slots[i].name) };
      },
    },
  ];
}

---
name: rigby2d
description: Builds and changes 2D skeletal animation in Rigby2D projects (.rigby work files and Spine-format skeleton .json/.skel exports) through the Rigby2D MCP server or its `rigby` command line, and checks every change by looking at rendered pictures. Use when the user asks to rig a character, add or fix bones, meshes, weights, skins, draw order or animations, retarget or lip-sync, convert between Spine versions, or work on the project open in their Rigby2D editor.
---

# Rigby2D

Rigby2D is an open-source 2D skeletal animation editor whose files follow the Spine skeleton
format (3.8, 4.2, 4.3). An assistant works on its projects with the tools of the Rigby2D MCP
server, or the same tools from the command line. The rule of this skill: **never change a rig
blind.** Look at a picture before a change and after it.

## Connecting

- **MCP server** (preferred). In Claude Code:
  `claude mcp add rigby2d -- node /path/to/rigby2d/src/mcp/server.js /path/to/projects`.
  The folders given are the only ones the tools may read and write.
  Add `--live` to also work on the project open in the person's editor (see *Live link*).
- **Command line**, when no MCP client is at hand: `node bin/rigby.js tools` lists the tools,
  `node bin/rigby.js call <tool> --<argument> <value> ...` runs one (or `--args-file args.json`).
  `node bin/rigby.js validate <file>` checks a project.

## Files

- `.rigby`: the editor's work file. It holds the rig, the animations and the images. Prefer it.
- `<name>.json` / `.skel` with an `images/` folder or an `.atlas`: a skeleton export, as games
  load it. The tools read and write it too. Writing keeps the format and version of the input.
- `convert_project` converts between versions and formats. It writes skeleton data only and
  does not repack atlases.
- Each editing tool saves the file it was given, unless it gets `output`. To try a change without
  touching the original, pass `output` to a new file.

## The loop

1. **Read.** Start with `inspect_project`, then `describe_rig` (bones with their setup
   transforms, slots, constraints, skins) and `describe_animation` (keys per bone and channel).
   Use names from these results; do not guess them.
2. **Look.** `render_frame` returns a PNG you can see.
   - `overlays` adds information to the picture: `bones`, `labels` (bone names), `mesh`,
     `weights:<bone>` (how much each vertex follows that bone), `ik`, `shapes`.
   - Pass `animation` with `time` (or `frame`) for a moment of an animation; without them you get
     the setup pose.
   - `render_sheet` draws an animation as a captioned strip of frames (`count`, or `step`, or
     `times`). Use it to judge motion: arcs, spacing, holds, pops.
3. **Change**, with the narrowest tool that fits:
   - Many keys or edits: `batch_edit` with `operations: [{op, ...}]`. It is atomic (all edits are
     saved, or none) and much faster than one call per key.
   - One edit: `add_bone`, `set_bone_setup`, `add_animation`, `set_bone_key`, `set_attachment_key`,
     `set_event_key`, the constraint and IK tools, `make_mesh`, `auto_weight`, `set_weights`, and
     the others.
   - Art and order: `add_image` puts a PNG on a slot as a region attachment. `set_draw_order` and
     `set_draw_order_key` change the stacking, in the setup pose or keyed in an animation.
   - Logic, loops and questions: `run_script` runs Python with the `rigby` module (see
     `docs/scripting.md`). Nothing is saved if the script raises an error. With `dry_run: true`
     it only answers.
4. **Check.** Render the same frames again and compare them with the pictures from step 2.
   `validate_project` checks the file and its images. `sample_pose` gives the exact world
   transforms of bones at a time, when a picture is not precise enough. `measure_rig` shows what
   a frame costs a game to draw (vertices, triangles, draw calls, clipping, skinning), and over a
   whole animation it gives the peaks. Check it after adding meshes, clipping or new images.

Report what you changed, and show the before and after pictures.

## Conventions

- Skeleton units, **Y up**, angles in **degrees counter-clockwise**, times in **seconds** (or
  `frame` at the project's frame rate).
- Bone keys are relative to the setup pose: `rotate` adds degrees, `translate` and `shear` add
  units, `scale` multiplies.
- Curves: `linear`, `stepped`, `easeIn`, `easeOut`, `easeInOut`, or a bezier `[cx1, cy1, cx2, cy2]`
  in key-to-key space (like CSS `cubic-bezier`).
- Mesh deform keys (Python `mesh.key`): offsets per vertex. For a weighted mesh they are in world
  units, as the bones are posed at that time. For an unweighted mesh they are in the bone's space
  (`space='local'`, the default), or in world units with `space='world'`.

## Live link: the editor that is open

When the MCP server runs with `--live`, these four tools work on the project open in a Rigby2D
editor on the same computer, while the person watches:

1. Call `live_status`. If no editor is connected, it returns a port and a one-time code. Tell the
   person both: they enter them in *Help ▸ Connect an AI assistant ▸ Live link*.
2. `live_run_python` runs Python in the editor. Each call is one undo step there, and nothing
   changes if the code raises an error. `live_render` shows what the editor has now, unsaved
   changes included. It takes the same overlays as `render_frame`.
3. Call `live_save` only when the person wants the result kept. A project that was never saved
   needs one manual save in the editor first.

Do not edit the editor's open file with the file tools while it has unsaved changes. The desktop
editor reloads a file changed on disk, but first asks the person whether to drop their own
changes.

## Pitfalls

- Look up bone, slot and animation names with `describe_rig`, because they are case-sensitive.
  A missing name is an error, not a new bone.
- A key placed past the end makes the animation longer. Check its duration with
  `describe_animation`.
- `add_image` puts the attachment in the default skin. Other skins need the skin tools
  (`add_skin`, `duplicate_attachment`).
- `add_image` cannot write into a skeleton export that uses a texture atlas, because atlases are not
  repacked. Use the `.rigby` work file, or an export with an images folder.
- Rotation keys blend the numbers, not the shortest turn. From 170 to -170 the bone turns 340°
  the long way. For a 20° turn past 180, key 190.

// SPDX-License-Identifier: MIT OR Apache-2.0
// Premultiplied alpha, worked out from the pixels when an atlas page does not say.
//
// Atlases in the current format write `pma: true` when a page is premultiplied, so a page without
// the line is straight. Legacy atlases (xy / size / orig regions) have no such line at all: the
// page may be either, and reading a premultiplied page as straight leaves dark edges around every
// transparent area (issue #51). In a premultiplied image no colour channel is brighter than its
// alpha, so one semi-transparent pixel clearly brighter than its alpha proves the page straight.

/** How many coloured semi-transparent pixels it takes to call a page premultiplied. */
const EVIDENCE = 16;

/**
 * Whether RGBA bytes (straight as decoded, top row first) look premultiplied: false when a
 * semi-transparent pixel is clearly brighter than its alpha, true when enough coloured semi-transparent
 * pixels all stay within it, null when the image has too few of them to tell.
 */
export function looksPremultiplied(data, { evidence = EVIDENCE } = {}) {
  let seen = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    const a = data[i + 3];
    if (a === 0 || a === 255) continue;
    const m = Math.max(data[i], data[i + 1], data[i + 2]);
    // A browser canvas stores pixels premultiplied and un-premultiplies them on read, which can
    // round a faint pixel's colour up by about 255 / (2 * alpha): allow that much.
    if (m > a + Math.ceil(127.5 / a)) return false;
    if (m > 0) seen++;
  }
  return seen >= evidence ? true : null;
}

/**
 * Whether an atlas page is premultiplied: what the page says when it says it, otherwise what its
 * pixels show, otherwise "pma" in the atlas file name (the name exporters give such atlases).
 */
export function pagePremultiplied(page, data, atlasName = '') {
  if (page.pmaKnown) return page.pma;
  return looksPremultiplied(data) ?? /pma/i.test(atlasName);
}

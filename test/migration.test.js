// SPDX-License-Identifier: MIT OR Apache-2.0
// Migration checker: what a skeleton file holds and how each feature carries over.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkSkeleton } from '../src/editor/migration.js';

const SKELETON = {
  skeleton: { spine: '4.2.00' },
  bones: [{ name: 'root' }],
  slots: [
    { name: 'body', bone: 'root', attachment: 'body' },
    { name: 'hit', bone: 'root', attachment: 'hit' },
    { name: 'muzzle', bone: 'root', attachment: 'muzzle' },
  ],
  skins: [
    {
      name: 'default',
      attachments: {
        body: { body: { width: 10, height: 10 } },
        hit: { hit: { type: 'boundingbox', vertexCount: 3, vertices: [0, 0, 10, 0, 0, 10] } },
        muzzle: { muzzle: { type: 'point', x: 4, y: 2 } },
      },
    },
  ],
};

test('migration: bounding boxes and points carry over as drawn, editable shapes', () => {
  const report = checkSkeleton(SKELETON, 'hero');
  assert.equal(report.supported, true);
  const byFeature = Object.fromEntries(report.items.map((i) => [i.feature, i]));
  assert.equal(byFeature['Region attachments'].status, 'ok');
  for (const feature of ['Bounding boxes', 'Points']) {
    assert.equal(byFeature[feature].count, 1, feature);
    assert.equal(byFeature[feature].status, 'ok', feature);
    assert.doesNotMatch(byFeature[feature].note, /not drawn/, feature);
  }
});

test('migration: files older than 3.8 need a newer export', () => {
  const old = { ...SKELETON, skeleton: { spine: '3.6.53' } };
  assert.equal(checkSkeleton(old, 'hero').supported, false);
});

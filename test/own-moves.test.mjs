import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cameraTimeline, ownMoveOf, panPose, planChunks, planSegments, renderFromEdl, sanitizeEdl, sanitizeOwnMove } from '../src/edl.js';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ${b}`);
/** From `a` to `b`, softly. */
const ramp = (a, b) => [{ at: 0, level: a, slope: 0 }, { at: 1, level: b, slope: 0 }];
const plan = (edl, { ranges = null, duration = 10, ...opts } = {}) => planSegments(edl, [0, 60], [0, 0], duration, false, null, opts.fovs ?? null, { withCameras: true, ranges, ...opts });
const spans = (segs) => segs.map((s) => [s.own ?? s.type, +s.start.toFixed(6), +(s.start + s.dur).toFixed(6)]);
const open = { dur: 2, moves: { pitch: ramp(80, 50) } };
const close = { dur: 3, moves: { yaw: ramp(50, 20), zoom: ramp(50, 100) } };
const poses = (seg, frames = 61) => Array.from({ length: frames }, (_, n) => panPose(seg.fromYaw, seg.toYaw, seg.fromPitch, seg.toPitch, n, frames, { curve: seg.panCurve, moves: seg.panMoves, fromRoll: seg.fromRoll, toRoll: seg.toRoll, fromFov: seg.fromFov, toFov: seg.toFov, projection: seg.projection }));

test('an opening move settles on its camera, a closing one ends where it was left', () => {
  const segs = plan([{ t: 0, camera: 1, openMove: open, closeMove: close }]);
  assert.deepEqual(spans(segs), [['open', 0, 2], ['hold', 2, 7], ['close', 7, 10]]);
  const first = poses(segs[0]);
  near(first[0].pitch, 36);
  near(first.at(-1).pitch, 0);
  const last = poses(segs[2]);
  near(last[0].yaw, 0);
  near(last[0].zoomed, 100);
  near(last.at(-1).yaw, -36);
  near(Math.tan(last.at(-1).zoomed * Math.PI / 360), Math.tan(50 * Math.PI / 180) / 2);
  const text = cameraTimeline({ edl: [{ t: 0, camera: 1, openMove: open }], cameras: [0, 60], pitches: [0, 0], duration: 10 });
  assert.ok(text.every((s) => !s.pan && /^CAM 1 · FRONT$/.test(s.text)), JSON.stringify(text));
});

test('they keep to the kept part of their bar: up to a skip, from its end', () => {
  const ranges = [{ start: 1, end: 4 }, { start: 6, end: 9 }];
  const segs = plan([{ t: 0, camera: 1, openMove: open, closeMove: { ...close, dur: 1 } }, { t: 6, camera: 2, openMove: open, closeMove: close }], { ranges });
  assert.deepEqual(spans(segs), [['hold', 0, 1], ['open', 1, 3], ['close', 3, 4], ['hold', 4, 6], ['open', 6, 8], ['close', 8, 9], ['hold', 9, 10]], 'the closing one takes what the opening one leaves');
  for (let i = 1; i < segs.length; i++) near(segs[i].start, segs[i - 1].start + segs[i - 1].dur);
});

test('a transition has the place: no opening move after one, no closing move before one; a pan starts after the opening move', () => {
  const two = (over) => [{ t: 0, camera: 1, openMove: open, closeMove: close }, { t: 5, camera: 2, openMove: open, ...over }];
  assert.deepEqual(spans(plan(two({ panSpeed: 5 }))), [['open', 0, 2], ['pan', 2, 5], ['hold', 5, 10]]);
  assert.deepEqual(spans(plan(two({ effect: { kind: 'blend', before: 9, after: 1 } }))), [['open', 0, 2], ['hold', 2, 6], ['hold', 6, 10]]);
  assert.deepEqual(spans(plan(two({}))), [['open', 0, 2], ['close', 2, 5], ['open', 5, 7], ['hold', 7, 10]]);
});

test('nothing to do, or no room: a hold; a fixed zoom does not move', () => {
  assert.deepEqual(spans(plan([{ t: 0, camera: 1, openMove: { dur: 2 } }])), [['hold', 0, 10]]);
  const pic = { projection: 'pannini', bulge: null };
  assert.equal(ownMoveOf({ dur: 2, moves: { zoom: ramp(50, 80) } }, 'close', { start: 0, end: 5 }, 0, pic), null);
  const fast = ownMoveOf({ dur: 0.5, moves: { yaw: ramp(50, 100) } }, 'close', { start: 0, end: 5 }, 0, { projection: 'flat', bulge: null });
  assert.deepEqual(fast.moves, { yaw: ramp(50, 100) }, 'as far as it is drawn, however short');
  assert.equal(sanitizeOwnMove({ dur: 0 }, 'open'), null);
  assert.deepEqual(sanitizeOwnMove({ dur: 2, moves: { yaw: ramp(20, 50), pitch: ramp(50, 20) } }, 'open'), { dur: 2, moves: { yaw: ramp(20, 50) } });
  const [e] = sanitizeEdl([{ t: 0, camera: 1, openMove: open, closeMove: { dur: 'x' } }], 2);
  assert.deepEqual(e, { t: 0, camera: 1, openMove: open });
  const chunk = (moves) => planChunks([plan([{ t: 0, camera: 1, openMove: { dur: 2, moves } }])[0]], { totalFrames: 60, fps: 30, chunkSeconds: 4 })[0];
  assert.equal(chunk({ yaw: ramp(80, 50) }).yawOnly, true);
  assert.equal(chunk({ roll: ramp(80, 50) }).yawOnly, false);
});

const ff = (args) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 }); assert.equal(r.status, 0, String(r.stderr)); return r.stdout; };
for (const [label, extra] of [['plain', {}], ['in short chunks', { chunkSeconds: 0.3 }], ['stabilized', { stabilization: { corrections: Array.from({ length: 60 }, () => [1, 0, 0, 0]) } }]]) {
  test(`rendered ${label}: it starts and ends where its moves say, and is the camera between`, { timeout: 240000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-'));
    try {
      const src = path.join(dir, 'src.mp4');
      // A vertical grey ramp: brightness says the latitude.
      ff(['-f', 'lavfi', '-i', 'color=c=black:s=1024x512:r=10:d=6', '-vf', "geq=lum='235-219*Y/H':cb=128:cr=128", '-c:v', 'libx264', '-crf', '8', '-pix_fmt', 'yuv420p', src]);
      const out = path.join(dir, 'out.mp4');
      await renderFromEdl(src, out, [{ t: 0, camera: 1, openMove: { dur: 2, moves: { pitch: ramp(75, 50) } }, closeMove: { dur: 2, moves: { pitch: ramp(50, 25), roll: ramp(50, 60) } } }], { yaws: [0, 45], pitches: [0, 0], fovs: [60, 60], format: 'youtube', width: 320, height: 180, includeAudio: false, watermark: false, ...extra });
      const grey = [...ff(['-i', out, '-vf', 'crop=2:2:160:90,scale=1:1', '-vsync', '0', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'])];
      assert.equal(grey.length, 60);
      // 30 degrees is a sixth of the 255 grey levels.
      assert.ok(Math.abs(grey[0] - grey[30] - 42.5) < 5 && Math.abs(grey[30] - grey[59] - 42.5) < 5, `${grey[0]} ${grey[30]} ${grey[59]}`);
      for (const n of [20, 25, 35, 39]) assert.ok(Math.abs(grey[n] - grey[30]) <= 2, `frame ${n}`);
      for (let n = 1; n < 60; n++) assert.ok(grey[n] <= grey[n - 1] + 2, `frame ${n} goes back`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

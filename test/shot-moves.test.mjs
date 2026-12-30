import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOVE_REACH, MOVE_REACH_WIDE, TRACK_POINTS_MAX, cameraTimeline, panPose, planChunks, planSegments, renderFromEdl, sanitizeEdl, sanitizeShotMoves, shotOf } from '../src/edl.js';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ${b}`);
/** The level a move's curve is at to add `deg` degrees. */
const L = (channel, deg, reach = MOVE_REACH) => 50 + (deg / reach[channel]) * 50;
/** From `a` to `b`, softly. */
const ramp = (a, b) => [{ at: 0, level: a, slope: 0 }, { at: 1, level: b, slope: 0 }];
const plan = (edl, { ranges = null, duration = 10, ...opts } = {}) => planSegments(edl, [0, 60], [0, 0], duration, false, null, opts.fovs ?? null, { withCameras: true, ranges, ...opts });
const spans = (segs) => segs.map((s) => [s.own ?? s.type, +s.start.toFixed(6), +(s.start + s.dur).toFixed(6)]);
const shot = { pitch: ramp(L('pitch', 36), 50), yaw: ramp(50, L('yaw', -36)) };
const poses = (seg, frames = 61) => Array.from({ length: frames }, (_, n) => panPose(seg.fromYaw, seg.toYaw, seg.fromPitch, seg.toPitch, n, frames, { curve: seg.panCurve, moves: seg.panMoves, fromRoll: seg.fromRoll, toRoll: seg.toRoll, fromFov: seg.fromFov, toFov: seg.toFov, projection: seg.projection }));

test('a shot\'s curves move its camera over its whole bar, from where it starts to where it ends', () => {
  const segs = plan([{ t: 0, camera: 1, shotMoves: { ...shot, zoom: ramp(50, 100) } }]);
  assert.deepEqual(spans(segs), [['shot', 0, 10]]);
  const all = poses(segs[0]);
  near(all[0].pitch, 36);
  near(all[0].yaw, 0);
  near(all.at(-1).pitch, 0);
  near(all.at(-1).yaw, -36);
  near(Math.tan(all.at(-1).zoomed * Math.PI / 360), Math.tan(50 * Math.PI / 180) / 2);
  const text = cameraTimeline({ edl: [{ t: 0, camera: 1, shotMoves: shot }], cameras: [0, 60], pitches: [0, 0], duration: 10 });
  assert.ok(text.every((s) => !s.pan && /^CAM 1 · FRONT$/.test(s.text)), JSON.stringify(text));
});

test('a shot runs over a skip in its bar: the same numbers as the web editor\'s test/pan-moves.test.mjs', () => {
  const ranges = [{ start: 1, end: 4 }, { start: 6, end: 9 }];
  const segs = plan([{ t: 0, camera: 1, shotMoves: { pitch: ramp(L('pitch', 36), 50) } }, { t: 6, camera: 2, shotMoves: { yaw: ramp(50, L('yaw', -6)) } }], { ranges });
  assert.deepEqual(spans(segs), [['shot', 0, 6], ['shot', 6, 10]]);
  near(poses(segs[1]).at(-1).yaw, 54);
});

test('a transition has its place: a shot ends where a pan or an effect out of it starts and starts where one into it ends', () => {
  const two = (over) => [{ t: 0, camera: 1, shotMoves: shot }, { t: 5, camera: 2, shotMoves: shot, ...over }];
  const panned = plan(two({ panSpeed: 30 }));
  assert.deepEqual(spans(panned), [['shot', 0, 3], ['pan', 3, 5], ['shot', 5, 10]]);
  assert.deepEqual(spans(plan(two({ effect: { kind: 'blend', before: 1, after: 1 } }))), [['shot', 0, 4], ['hold', 4, 6], ['shot', 6, 10]]);
  assert.deepEqual(spans(plan(two({}))), [['shot', 0, 5], ['shot', 5, 10]]);
});

test('nothing to do, or no room: a hold; a fixed zoom does not move', () => {
  assert.deepEqual(spans(plan([{ t: 0, camera: 1, shotMoves: {} }])), [['hold', 0, 10]]);
  const pic = { projection: 'pannini', bulge: null };
  assert.equal(shotOf({ zoom: ramp(50, 80) }, 0, 5, pic), null);
  assert.equal(shotOf({ yaw: ramp(50, 80) }, 5, 5, { projection: 'flat', bulge: null }), null);
  assert.deepEqual(sanitizeShotMoves({ yaw: ramp(20, 50), pitch: ramp(50, 50) }), { yaw: ramp(20, 50) });
  const [e] = sanitizeEdl([{ t: 0, camera: 1, shotMoves: shot, openMove: { dur: 2 } }], 2);
  assert.deepEqual(e, { t: 0, camera: 1, shotMoves: shot });
  const chunk = (moves) => planChunks([plan([{ t: 0, camera: 1, shotMoves: moves }])[0]], { totalFrames: 60, fps: 30, chunkSeconds: 4 })[0];
  assert.equal(chunk({ yaw: ramp(80, 50) }).yawOnly, true);
  assert.equal(chunk({ roll: ramp(80, 50) }).yawOnly, false);
});

const ff = (args) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 }); assert.equal(r.status, 0, String(r.stderr)); return r.stdout; };
for (const [label, extra] of [['plain', {}], ['in short chunks', { chunkSeconds: 0.3 }], ['stabilized', { stabilization: { corrections: Array.from({ length: 60 }, () => [1, 0, 0, 0]) } }]]) {
  test(`rendered ${label}: it starts and ends where its moves say, and is the camera between`, { timeout: 240000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-'));
    try {
      const src = path.join(dir, 'src.mp4');
      // A vertical grey ramp: brightness says the latitude.
      ff(['-f', 'lavfi', '-i', 'color=c=black:s=1024x512:r=10:d=6', '-vf', "geq=lum='235-219*Y/H':cb=128:cr=128", '-c:v', 'libx264', '-crf', '8', '-pix_fmt', 'yuv420p', src]);
      const out = path.join(dir, 'out.mp4');
      const pitch = [{ at: 0, level: L('pitch', 30), slope: 0 }, { at: 1 / 3, level: 50, slope: 0 }, { at: 2 / 3, level: 50, slope: 0 }, { at: 1, level: L('pitch', -30), slope: 0 }];
      const roll = [{ at: 0, level: 50, slope: 0 }, { at: 2 / 3, level: 50, slope: 0 }, { at: 1, level: L('roll', 9), slope: 0 }];
      await renderFromEdl(src, out, [{ t: 0, camera: 1, shotMoves: { pitch, roll } }], { yaws: [0, 45], pitches: [0, 0], fovs: [60, 60], format: 'youtube', width: 320, height: 180, includeAudio: false, watermark: false, ...extra });
      const grey = [...ff(['-i', out, '-vf', 'crop=2:2:160:90,scale=1:1', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'])];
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

test('a tracked shot (reach wide) turns all the way round, tilts to a pole and holds a tracker\'s many points; without it the old reach stays', () => {
  const path = (n, f) => Array.from({ length: n }, (_, i) => ({ at: i / (n - 1), level: f(i / (n - 1)) }));
  const tracked = { reach: 'wide', yaw: path(40, (x) => L('yaw', 180 * x, MOVE_REACH_WIDE)), pitch: path(40, (x) => 50 + 40 * x), zoom: path(40, (x) => 50 + 50 * x / 3) };
  assert.deepEqual(Object.keys(sanitizeShotMoves(tracked)).sort(), ['pitch', 'reach', 'yaw', 'zoom']);
  assert.equal(sanitizeShotMoves({ ...tracked, reach: undefined }), null, 'more than 12 points needs reach wide');
  assert.equal(sanitizeShotMoves({ reach: 'wide', yaw: path(TRACK_POINTS_MAX + 1, () => 60) }), null);
  assert.equal(sanitizeEdl([{ t: 0, camera: 1, shotMoves: tracked }])[0].shotMoves.reach, 'wide', 'kept through the edit list');
  const segs = plan([{ t: 0, camera: 1, shotMoves: tracked }]);
  const all = poses(segs[0]);
  near(all[0].yaw, 0);
  near(Math.abs(all.at(-1).yaw), 180, 1e-6);
  near(all[30].yaw, 90, 1e-6);
  near(all.at(-1).pitch, 90, 1e-6);
  near(Math.tan(all.at(-1).zoomed * Math.PI / 360), Math.tan(50 * Math.PI / 180) / 2, 1e-6);
});

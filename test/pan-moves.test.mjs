import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOVE_SPEED, fitPanMoves, moveAt, panPose, panView, planChunks, planSegments, renderFromEdl, sanitizeEdl, sanitizePanMoves } from '../src/edl.js';

/** Out to `level` in the middle and softly back. */
const bump = (level) => [{ at: 0, level: 50, slope: 0 }, { at: 0.5, level, slope: 0 }, { at: 1, level: 50, slope: 0 }];
const GOLDEN = { turn: 0.6844128312053409, yaw: -26.605880441202153, roll: 11.97264619854097, zoom: 0.129580078125 };
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ${b}`);
const plan = (panMoves, { speed = 15, yaws = [0, 60], pitches = [0, 0], fovs, projections, extra = {} } = {}) => planSegments(
  [{ t: 0, camera: 1 }, { t: 12, camera: 2, panSpeed: speed, ...(panMoves ? { panMoves } : {}), ...extra }], yaws, pitches, 14, false, null, fovs, { projections },
).find((s) => s.type === 'pan');
const poses = (seg, frames = 241) => Array.from({ length: frames }, (_, n) => panPose(seg.fromYaw, seg.toYaw, seg.fromPitch, seg.toPitch, n, frames, { curve: seg.panCurve, moves: seg.panMoves, fromFov: seg.fromFov, toFov: seg.toFov, projection: seg.projection }));
const chunk = (seg) => planChunks([seg], { totalFrames: 60, fps: 30, chunkSeconds: 4 })[0];

test('every move starts and ends exactly on the cameras, each with its own timing', () => {
  const late = [{ at: 0, level: 50 }, { at: 0.5, level: 50 }, { at: 0.75, level: 70 }, { at: 1, level: 50 }];
  const seg = plan({ yaw: bump(60), pitch: bump(75), roll: late, zoom: bump(75) });
  assert.equal(seg.dur, plan(null).dur, 'the pan keeps its length');
  const list = poses(seg);
  assert.deepEqual([list[0].yaw, list[0].pitch, list[0].roll, list[0].zoomed], [0, 0, 0, 100]);
  near(list.at(-1).yaw, 60);
  near(list.at(-1).pitch, 0);
  near(list.at(-1).roll, 0);
  near(list.at(-1).zoomed, 100);
  const { turn } = seg.panMoves;
  near(list[120].yaw, 30 + 12 * turn);
  near(list[120].pitch, 30 * turn);
  near(list[120].roll, 0);
  near(list[180].roll, 18 * turn);
  // Half a doubling closer.
  near(Math.tan(list[120].zoomed * Math.PI / 360), Math.tan(50 * Math.PI / 180) / Math.SQRT2);
});

test('moves a pan has no time for turn less, all along: never faster than 60 degrees a second; zoom is not a turn', () => {
  for (const opt of [{}, { speed: 40 }, { speed: 5 }, { speed: 30, pitches: [-20, 30] }]) {
    const seg = plan({ yaw: bump(0), pitch: bump(100), roll: bump(100) }, opt);
    const list = poses(seg, 4001);
    const h = seg.dur / 4000;
    for (let i = 1; i < list.length; i++) {
      const v = Math.hypot(list[i].unwrapped - list[i - 1].unwrapped, list[i].pitch - list[i - 1].pitch, list[i].roll - list[i - 1].roll) / h;
      assert.ok(v <= MOVE_SPEED * 1.02, `${JSON.stringify(opt)} ${v}`);
    }
  }
  assert.equal(fitPanMoves({ pitch: bump(55) }, { yaw: 60, pitch: 0, dur: 4 }).turn, 1);
  const fast = plan({ pitch: bump(100), zoom: bump(100) }, { speed: 60 });
  assert.ok(fast.panMoves.turn < 1);
  near(moveAt(fast.panMoves, 'zoom', 0.5), 1);
});

test('the same numbers as the web editor (direct360-web pan-moves.test.mjs)', () => {
  const fit = fitPanMoves({ yaw: bump(0), pitch: bump(100), roll: bump(80), zoom: bump(60) }, { yaw: 60, pitch: 0, roll: 10, dur: 4 });
  near(fit.turn, GOLDEN.turn);
  near(moveAt(fit, 'yaw', 0.3), GOLDEN.yaw);
  near(moveAt(fit, 'roll', 0.3), GOLDEN.roll);
  near(moveAt(fit, 'zoom', 0.3), GOLDEN.zoom);
});

test('a curve that does not start and end on 50, or never leaves it, is dropped', () => {
  const curve = bump(80);
  assert.deepEqual(sanitizePanMoves({ yaw: curve, pitch: [{ at: 0, level: 50 }, { at: 1, level: 50 }], roll: [{ at: 0, level: 40 }, { at: 1, level: 50 }], other: curve }), { yaw: curve });
  for (const bad of [null, {}, { yaw: 'x' }, { yaw: [{ at: 0, level: 50 }, { at: 0.5, level: 130 }, { at: 1, level: 50 }] }]) assert.equal(sanitizePanMoves(bad), null);
  const [, e] = sanitizeEdl([{ t: 0, camera: 1 }, { t: 5, camera: 2, panSpeed: 10, panMoves: { zoom: curve }, panDetour: { yaw: 5, pitch: 5 } }], 2);
  assert.deepEqual(e, { t: 5, camera: 2, panSpeed: 10, panMoves: { zoom: curve } });
});

test('each move renders the way it needs; an effect and a fixed zoom have none', () => {
  assert.equal(chunk(plan(null)).yawOnly, true);
  assert.equal(chunk(plan({ yaw: bump(70) })).yawOnly, true);
  for (const channel of ['pitch', 'roll', 'zoom']) assert.equal(chunk(plan({ [channel]: bump(60) })).yawOnly, false, channel);
  const blend = planSegments([{ t: 0, camera: 1 }, { t: 12, camera: 2, panSpeed: 15, effect: { kind: 'blend', before: 1, after: 1 }, panMoves: { yaw: bump(60) } }], [0, 60], [0, 0], 14);
  assert.ok(blend.every((s) => s.type === 'hold' && !('panMoves' in s)));
  const pannini = plan({ yaw: bump(60), zoom: bump(60) }, { fovs: [140, 140], projections: ['pannini', 'pannini'] });
  assert.ok(pannini.panMoves.yaw && !pannini.panMoves.zoom);
  assert.ok(!('panMoves' in plan({ zoom: bump(60) }, { fovs: [140, 140], projections: ['pannini', 'pannini'] })));
});

test('a zoom stays in its projection, starts and ends on the holds and never steps', () => {
  for (const [projection, fov] of [['flat', 100], ['flat', 40], ['fisheye', 160], ['planet', 260]]) {
    for (const level of [0, 100]) {
      const seg = plan({ zoom: bump(level) }, { fovs: [fov, fov], projections: [projection, projection] });
      const list = poses(seg, 961);
      const views = list.map((pose) => panView(1920, 1080, fov, fov, pose, projection));
      const hold = panView(1920, 1080, fov, fov, { p: 0, zoomed: null }, projection);
      for (const v of [views[0], views.at(-1)]) { near(v.hfov, hold.hfov, 1e-6); near(v.vfov, hold.vfov, 1e-6); }
      const steps = views.slice(1).map((v, i) => Math.abs(v.vfov - views[i].vfov));
      assert.ok(Math.max(...steps) < 1, `${projection} ${Math.max(...steps)}`);
      assert.ok(Math.sign(list[480].zoomed - fov) === (level ? -1 : 1) && list.every((p) => p.zoomed <= 340 && p.zoomed >= 30), `${projection} ${list[480].zoomed}`);
    }
  }
});

const ff = (args) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 }); assert.equal(r.status, 0, String(r.stderr)); return r.stdout; };
const STAB = { stabilization: { corrections: Array.from({ length: 60 }, () => [1, 0, 0, 0]) } };
for (const [label, extra] of [['plain', {}], ['stabilized', STAB]]) {
  test(`rendered ${label}: the middle of the pan looks and leans as its moves say, and the ends are the cameras`, { timeout: 240000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moves-'));
    try {
      const src = path.join(dir, 'src.mp4');
      // A vertical grey ramp: brightness says the latitude.
      ff(['-f', 'lavfi', '-i', 'color=c=black:s=1024x512:r=10:d=6', '-vf', "geq=lum='235-219*Y/H':cb=128:cr=128", '-c:v', 'libx264', '-crf', '8', '-pix_fmt', 'yuv420p', src]);
      const render = async (panMoves, name) => {
        const out = path.join(dir, name);
        await renderFromEdl(src, out, [{ t: 0, camera: 1 }, { t: 5, camera: 2, panSpeed: 15, ...(panMoves ? { panMoves } : {}) }], { yaws: [0, 45], pitches: [0, 0], fovs: [60, 60], format: 'youtube', width: 320, height: 180, includeAudio: false, watermark: false, ...extra });
        return out;
      };
      const frame = (out, n) => ff(['-i', out, '-vf', `select=eq(n\\,${n}),crop=160:160:80:10`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
      const grey = (px) => px[80 * 160 + 80];
      const slopes = (px) => {
        let gx = 0;
        let gy = 0;
        for (let i = 0; i < 160; i++) { gx += px[i * 160 + 159] - px[i * 160]; gy += px[159 * 160 + i] - px[i]; }
        return { lean: Math.atan2(gx, -gy) * 180 / Math.PI };
      };
      const plain = await render(null, 'plain.mp4');
      const up = await render({ pitch: bump(75) }, 'up.mp4');
      const lean = await render({ roll: bump(50 + (20 / 45) * 50) }, 'lean.mp4');
      // The pan is 3 s, from 2 s to 5 s: middle at 3.5 s. 30 degrees up is a sixth of the 255 grey levels.
      assert.ok(Math.abs(grey(frame(up, 35)) - grey(frame(plain, 35)) - 42.5) < 5);
      assert.ok(Math.abs(Math.abs(slopes(frame(lean, 35)).lean) - 20) < 3, `${slopes(frame(lean, 35)).lean}`);
      for (const n of [5, 19, 52, 58]) {
        for (const out of [up, lean]) {
          const a = frame(out, n);
          const b = frame(plain, n);
          assert.ok(Math.abs(grey(a) - grey(b)) <= 2 && Math.abs(slopes(a).lean - slopes(b).lean) < 2, `frame ${n} of ${path.basename(out)}`);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const [label, extra] of [['plain', {}], ['stabilized', STAB]]) {
  test(`rendered ${label}: the middle of the pan is as close as its zoom says, and the ends are the cameras`, { timeout: 240000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoom-'));
    try {
      const src = path.join(dir, 'src.mp4');
      // A bright line every 4 degrees of latitude.
      ff(['-f', 'lavfi', '-i', 'color=c=black:s=2880x1440:r=10:d=6', '-vf', "geq=lum='if(lt(mod(Y,32),4),235,16)':cb=128:cr=128", '-c:v', 'libx264', '-crf', '8', '-pix_fmt', 'yuv420p', src]);
      const out = path.join(dir, 'close.mp4');
      await renderFromEdl(src, out, [{ t: 0, camera: 1 }, { t: 5, camera: 2, panSpeed: 15, panMoves: { zoom: bump(100) } }], { yaws: [0, 45], pitches: [0, 0], fovs: [60, 60], format: 'youtube', width: 1280, height: 720, includeAudio: false, watermark: false, ...extra });
      // How far apart the lines are in the middle of the picture.
      const apart = (n) => {
        const px = ff(['-i', out, '-vf', `select=eq(n\\,${n}),crop=2:720:640:0,scale=1:720`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
        const ys = [];
        for (let y = 1; y < 720; y++) if (px[y] > 128 && px[y - 1] <= 128) ys.push(y);
        const mid = ys.findIndex((y) => y > 360);
        return ys[mid] - ys[mid - 1];
      };
      const [hold, mid] = [apart(10), apart(35)];
      // 34 degrees of it up and down at the holds; zoomed twice as close, 18.3.
      const view = panView(1280, 720, 60, 60, { p: 0.5, fov: 60, zoomed: 32.283 }, 'flat');
      const want = Math.tan(17 * Math.PI / 180) / Math.tan(view.vfov * Math.PI / 360);
      assert.ok(Math.abs(mid / hold - want) < 0.05, `${mid / hold} ${want}`);
      for (const n of [5, 19, 52, 58]) assert.ok(Math.abs(apart(n) - hold) <= 1, `frame ${n}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

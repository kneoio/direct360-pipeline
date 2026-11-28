import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DETOUR_SPEED, detourWeight, fitDetour, panPose, planChunks, planSegments, renderFromEdl, sanitizeEdl, sanitizePanDetour } from '../src/edl.js';

const plan = (panDetour, { speed = 15, yaws = [0, 60], pitches = [0, 0], extra = {} } = {}) => planSegments(
  [{ t: 0, camera: 1 }, { t: 12, camera: 2, panSpeed: speed, ...(panDetour ? { panDetour } : {}), ...extra }], yaws, pitches, 14,
).find((s) => s.type === 'pan');
const poses = (seg, frames = 241) => Array.from({ length: frames }, (_, n) => panPose(seg.fromYaw, seg.toYaw, seg.fromPitch, seg.toPitch, n, frames, { curve: seg.panCurve, detour: seg.panDetour }));

test('a detour starts and ends exactly on the cameras, and is furthest in the middle', () => {
  const seg = plan({ yaw: 10, pitch: 25 });
  assert.equal(seg.dur, plan(null).dur, 'the pan keeps its length');
  const list = poses(seg);
  assert.deepEqual([list[0].yaw, list[0].pitch], [0, 0]);
  assert.ok(Math.abs(list.at(-1).yaw - 60) < 1e-9 && Math.abs(list.at(-1).pitch) < 1e-9);
  assert.ok(Math.abs(list[120].pitch - 25) < 1e-9 && Math.abs(list[120].yaw - 40) < 1e-9);
  // Cameras at different heights: the detour bends the way from one to the other.
  const tilted = poses(plan({ yaw: 0, pitch: -10 }, { pitches: [0, 20] }));
  assert.ok(Math.abs(tilted[120].pitch - 0) < 1e-9 && Math.abs(tilted.at(-1).pitch - 20) < 1e-9);
});

test('a detour the pan has no time for is made smaller: it never turns faster than 60 degrees a second', () => {
  for (const opt of [{}, { speed: 40 }, { speed: 5 }, { speed: 30, pitches: [-20, 30] }]) {
    const seg = plan({ yaw: -150, pitch: 85 }, opt);
    const list = poses(seg, 4001);
    const h = seg.dur / 4000;
    for (let i = 1; i < list.length; i++) {
      const v = Math.hypot(list[i].unwrapped - list[i - 1].unwrapped, list[i].pitch - list[i - 1].pitch) / h;
      assert.ok(v <= DETOUR_SPEED * 1.02, `${JSON.stringify(opt)} ${v}`);
    }
  }
  assert.ok(Math.abs(fitDetour({ yaw: 0, pitch: 5 }, { yaw: 60, pitch: 0, dur: 4 }).pitch - 5) < 1e-12, 'a small one is kept');
  // A pan faster than that already has no room at its fastest.
  const fast = plan({ yaw: 0, pitch: 40 }, { speed: 60 });
  assert.ok(Math.abs(fast.panDetour.pitch) < 40);
});

test('its curve moves and shapes it; one that does not end on 0 is dropped', () => {
  const curve = [{ at: 0, level: 0 }, { at: 0.25, level: 100 }, { at: 1, level: 0 }];
  assert.equal(detourWeight({ curve }, 0.25), 1);
  assert.equal(detourWeight({ curve }, 0.625), 0.5);
  assert.deepEqual(sanitizePanDetour({ yaw: 3, pitch: 0, curve }), { yaw: 3, pitch: 0, curve });
  assert.deepEqual(sanitizePanDetour({ yaw: 3, pitch: 0, curve: [{ at: 0, level: 10 }, { at: 1, level: 0 }] }), { yaw: 3, pitch: 0 });
  assert.equal(sanitizePanDetour({ yaw: 0, pitch: 0 }), null);
  assert.equal(sanitizePanDetour({ yaw: 'x', pitch: 1 }), null);
  assert.equal(sanitizePanDetour(null), null);
  const [, e] = sanitizeEdl([{ t: 0, camera: 1 }, { t: 5, camera: 2, panSpeed: 10, panDetour: { yaw: 500, pitch: -200 } }], 2);
  assert.deepEqual(e.panDetour, { yaw: 180, pitch: -90 });
});

test('a tilt detour renders as a tilt pan, a level one as a yaw pan; a blend has none', () => {
  const chunk = (seg) => planChunks([seg], { totalFrames: 60, fps: 30, chunkSeconds: 4 })[0];
  assert.equal(chunk(plan(null)).yawOnly, true);
  assert.equal(chunk(plan({ yaw: 20, pitch: 0 })).yawOnly, true);
  assert.equal(chunk(plan({ yaw: 0, pitch: 10 })).yawOnly, false);
  assert.deepEqual(chunk(plan({ yaw: 0, pitch: 10 })).panDetour, { yaw: 0, pitch: 10 });
  const blend = planSegments([{ t: 0, camera: 1 }, { t: 12, camera: 2, panSpeed: 15, panKind: 'blend', panDetour: { yaw: 5, pitch: 5 } }], [0, 60], [0, 0], 14);
  assert.ok(blend.every((s) => s.type === 'hold' && !('panDetour' in s)));
});

test('rendered: the middle of the pan looks where the detour says, and the ends are the cameras', { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detour-'));
  const ff = (args) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]); assert.equal(r.status, 0, String(r.stderr)); return r.stdout; };
  try {
    const src = path.join(dir, 'src.mp4');
    // A vertical grey ramp: brightness says the latitude.
    ff(['-f', 'lavfi', '-i', 'color=c=black:s=1024x512:r=10:d=6', '-vf', "geq=lum='235-219*Y/H':cb=128:cr=128", '-c:v', 'libx264', '-crf', '8', '-pix_fmt', 'yuv420p', src]);
    const grey = async (panDetour, name) => {
      const out = path.join(dir, name);
      await renderFromEdl(src, out, [{ t: 0, camera: 1 }, { t: 5, camera: 2, panSpeed: 15, ...(panDetour ? { panDetour } : {}) }], { yaws: [0, 45], pitches: [0, 0], fovs: [60, 60], format: 'youtube', width: 320, height: 180, includeAudio: false, watermark: false });
      // The middle pixel of every frame.
      return [...ff(['-i', out, '-vf', 'crop=2:2:160:90,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'])];
    };
    const plain = await grey(null, 'plain.mp4');
    const up = await grey({ yaw: 0, pitch: 30 }, 'up.mp4');
    assert.equal(up.length, plain.length);
    // The pan is 3 s, from 2 s to 5 s: middle at 3.5 s. 30 degrees up is a sixth of the 255 grey levels.
    assert.ok(Math.abs(up[35] - plain[35] - 42.5) < 5, `${up[35]} ${plain[35]}`);
    for (const n of [5, 19, 52, 58]) assert.ok(Math.abs(up[n] - plain[n]) <= 2, `frame ${n}: ${up[n]} ${plain[n]}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a detour can lean too: back upright at both ends, 45 degrees at most, inside the same speed limit', () => {
  const list = poses(plan({ yaw: 0, pitch: 0, roll: 20 }));
  assert.ok(Math.abs(list[120].roll - 20) < 1e-9 && list[0].roll === 0 && Math.abs(list.at(-1).roll) < 1e-9);
  assert.deepEqual(sanitizePanDetour({ yaw: 0, pitch: 0, roll: -90 }), { yaw: 0, pitch: 0, roll: -45 });
  assert.equal(sanitizePanDetour({ yaw: 0, pitch: 0, roll: 'x' }), null);
  assert.deepEqual(sanitizePanDetour({ yaw: 3, pitch: 0, roll: 0 }), { yaw: 3, pitch: 0 });
  const fast = plan({ yaw: 0, pitch: 0, roll: 45 }, { speed: 50 });
  assert.ok(fast.panDetour.roll < 45);
  const chunk = planChunks([plan({ yaw: 0, pitch: 0, roll: 20 })], { totalFrames: 60, fps: 30, chunkSeconds: 4 })[0];
  assert.equal(chunk.yawOnly, false);
});

for (const [label, extra] of [['plain', {}], ['stabilized', { stabilization: { corrections: Array.from({ length: 60 }, () => [1, 0, 0, 0]) } }]]) {
  test(`rendered ${label}: the middle of the pan leans as much as its detour says`, { timeout: 120000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detour-roll-'));
    const ff = (args) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 }); assert.equal(r.status, 0, String(r.stderr)); return r.stdout; };
    try {
      const src = path.join(dir, 'src.mp4');
      ff(['-f', 'lavfi', '-i', 'color=c=black:s=1024x512:r=10:d=6', '-vf', "geq=lum='235-219*Y/H':cb=128:cr=128", '-c:v', 'libx264', '-crf', '8', '-pix_fmt', 'yuv420p', src]);
      const out = path.join(dir, 'lean.mp4');
      await renderFromEdl(src, out, [{ t: 0, camera: 1 }, { t: 5, camera: 2, panSpeed: 15, panDetour: { yaw: 0, pitch: 0, roll: 30 } }], { yaws: [0, 45], pitches: [0, 0], fovs: [60, 60], format: 'youtube', width: 320, height: 180, includeAudio: false, watermark: false, ...extra });
      // The grey ramp runs along the picture's own up: its direction across the middle is the lean.
      const lean = (n) => {
        const px = ff(['-i', out, '-vf', `select=eq(n\\,${n}),crop=80:80:120:50,scale=80:80`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
        let gx = 0;
        let gy = 0;
        for (let i = 0; i < 80; i++) { gx += px[i * 80 + 79] - px[i * 80]; gy += px[79 * 80 + i] - px[i]; }
        return Math.atan2(gx, -gy) * 180 / Math.PI;
      };
      assert.ok(Math.abs(Math.abs(lean(35)) - 30) < 3, `${lean(35)}`);
      for (const n of [5, 19, 55]) assert.ok(Math.abs(lean(n)) < 2, `frame ${n}: ${lean(n)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

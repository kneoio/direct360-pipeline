import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planChunks, planSegments, rampTable, renderFromEdl, sanitizeEdl, sanitizeShotSpeed, soundCuts, speedAt } from '../src/edl.js';

const even = (level) => [{ at: 0, level }, { at: 1, level }];
const plan = (edl, ranges = null) => planSegments(edl, [0, 60], [0, 0], 10, false, null, null, { ranges });

test('level 50 is real time, every 25 above twice as fast; a curve that never leaves 50 is no ramp', () => {
  assert.equal(speedAt(even(50), 0.3), 1);
  assert.equal(speedAt(even(100), 0.3), 4);
  assert.equal(speedAt(even(25), 0.3), 0.5);
  assert.equal(sanitizeShotSpeed(even(50)), null);
  assert.deepEqual(sanitizeEdl([{ t: 0, camera: 1, shotSpeed: even(75) }], 1), [{ t: 0, camera: 1, shotSpeed: even(75) }]);
  const table = rampTable(even(75), 100);
  assert.equal(table.at(100), 50);
  assert.equal(table.back(25), 50);
});

test('a ramped shot is cut in output frames: twice as fast is half as many, a skip in it keeps its place', () => {
  const segs = plan([{ t: 0, camera: 1, shotSpeed: even(75) }, { t: 5, camera: 2 }]);
  assert.ok(segs[0].speed && !segs[1].speed);
  const chunks = planChunks(segs, { totalFrames: 100, fps: 10, chunkSeconds: 2, ranges: [{ fromFrame: 0, toFrame: 20 }, { fromFrame: 30, toFrame: 100 }] });
  assert.deepEqual(chunks.map((c) => [c.seekFrame, c.frames, c.outFrame]), [[0, 10, 0], [30, 10, 10], [50, 20, 20], [70, 20, 40], [90, 10, 60]]);
  assert.deepEqual(chunks[0].ramp.picks, [0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
  const cuts = soundCuts(chunks, 10);
  assert.deepEqual(cuts.map((c) => [c.start, c.end, c.out ?? null, c.join ?? false]), [[0, 1, 0.5, false], [1, 2, 0.5, true], [3, 4, 0.5, false], [4, 5, 0.5, true], [5, 10, null, true]]);
});

const ff = (args) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 }); assert.equal(r.status, 0, String(r.stderr)); return r.stdout; };
const seconds = (file, stream) => Number(spawnSync('ffprobe', ['-v', 'error', '-select_streams', stream, '-show_entries', 'stream=duration', '-of', 'csv=p=0', file]).stdout.toString());

const turn = { yaw: [{ at: 0, level: 50 }, { at: 1, level: 70 }] };
const tilt = { pitch: [{ at: 0, level: 50 }, { at: 1, level: 60 }] };
for (const [label, moves, extra] of [
  ['held', null, {}],
  ['panned', turn, {}],
  ['tilted', tilt, {}],
  ['stabilized and tilted', tilt, { stabilization: { corrections: Array.from({ length: 60 }, () => [1, 0, 0, 0]) } }],
  ['as a preview, panned', turn, { preview: true }],
]) test(`rendered ${label}: the video plays at the ramp's speed and the sound lasts as long`, { timeout: 240000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramp-'));
  try {
    const src = path.join(dir, 'src.mp4');
    // Each frame's brightness is its number.
    ff(['-f', 'lavfi', '-i', 'color=c=black:s=512x256:r=10:d=6', '-f', 'lavfi', '-i', 'sine=f=440:d=6', '-vf', "geq=lum='16+3*N':cb=128:cr=128", '-c:v', 'libx264', '-crf', '4', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
    const out = path.join(dir, 'out.mp4');
    // Twice as fast over the first 3 s, then half as fast.
    await renderFromEdl(src, out, [{ t: 0, camera: 1, shotSpeed: even(75), ...(moves ? { shotMoves: moves } : {}) }, { t: 3, camera: 1, shotSpeed: even(25) }], { yaws: [0], pitches: [0], fovs: [60], format: 'youtube', width: 160, height: 90, watermark: false, chunkSeconds: 1, log: () => {}, ...extra });
    const grey = [...ff(['-i', out, '-vf', 'crop=2:2:80:45,scale=1:1', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'])].map((g) => Math.round((g * 219) / 255 / 3));
    assert.equal(grey.length, 15 + 60);
    assert.deepEqual(grey.slice(0, 5), [0, 2, 4, 6, 8]);
    assert.deepEqual(grey.slice(15, 21), [30, 30, 31, 31, 32, 32]);
    assert.ok(Math.abs(seconds(out, 'a:0') - 7.5) < 0.1, String(seconds(out, 'a:0')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('outputClock: a ramp\'s seconds land where the render plays them; none without a ramp', async () => {
  const { outputClock } = await import('../src/edl.js');
  const ranges = [{ fromFrame: 0, toFrame: 20 }, { fromFrame: 30, toFrame: 100 }];
  assert.equal(outputClock(plan([{ t: 0, camera: 1 }]), { totalFrames: 100, fps: 10, ranges }), null);
  const clock = outputClock(plan([{ t: 0, camera: 1, shotSpeed: even(75) }, { t: 5, camera: 2 }]), { totalFrames: 100, fps: 10, ranges });
  assert.deepEqual([0, 1, 2.5, 3, 4, 5, 7, 10].map((t) => clock.toOutput(t)), [0, 0.5, 1, 1, 1.5, 2, 4, 7]);
  assert.equal(clock.total, 7);
});

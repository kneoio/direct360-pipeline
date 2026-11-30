import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cameraTimeline, keptFrameRanges, planChunks, planSegments, renderFromEdl, skipBefore } from '../src/edl.js';

const RANGES = [{ start: 0, end: 2 }, { start: 4, end: 6 }];
const plan = (edl, ranges = RANGES, duration = 6, opts = {}) => planSegments(edl, [0, 60], [0, 0], duration, false, null, null, { withCameras: true, ranges, ...opts });
const cut = (entry) => [{ t: 0, camera: 1 }, { t: 4, camera: 2, ...entry }];

test('skipBefore: the kept ranges on both sides of the skip right before a cut', () => {
  assert.deepEqual(skipBefore(4, RANGES), { before: RANGES[0], after: RANGES[1] });
  assert.deepEqual(skipBefore(3, RANGES), { before: RANGES[0], after: RANGES[1] }, 'a cut inside the skip');
  assert.equal(skipBefore(5, RANGES), null);
  assert.equal(skipBefore(2, RANGES), null, 'a cut where a skip starts');
  assert.equal(skipBefore(4, null), null);
  assert.equal(skipBefore(4, [{ start: 4, end: 6 }]).before, null, 'nothing kept before');
  assert.equal(skipBefore(2, [{ start: 0, end: 2 }, { start: 2, end: 6 }]), null, 'kept pieces that touch');
});

test('after a skip a pan or a planet is a cut, an effect goes over both sides of the join', () => {
  for (const kind of [undefined, 'planet']) {
    const segs = plan(cut({ panSpeed: 30, panKind: kind }));
    assert.ok(segs.every((s) => s.type === 'hold' && !s.fade), `${kind}`);
  }
  const planet = plan(cut({ panSpeed: 30, panKind: 'planet' }), RANGES, 6, { projections: ['flat', 'planet'] });
  assert.ok(planet.every((s) => s.type === 'hold' && !s.fade));
  // The same two cameras with nothing skipped: a pan, as always.
  assert.ok(plan(cut({ panSpeed: 30 }), null).some((s) => s.type === 'pan'));
  const segs = plan(cut({ effect: { kind: 'blend', before: 0.5, after: 0.5 } }));
  assert.deepEqual(segs.map((s) => [s.start, s.start + s.dur, s.camera, s.fade?.side ?? null]), [
    [0, 1.5, 1, null], [1.5, 2, 1, 'out'], [2, 4, 1, null], [4, 4.5, 2, 'in'], [4.5, 6, 2, null],
  ]);
  assert.equal(segs[1].fade.at, 4);
  assert.equal(segs[1].fade.view.yaw, 60);
  assert.equal(segs[3].fade.at, 2);
  assert.equal(segs[3].fade.view.yaw, 0);
  const text = cameraTimeline({ edl: cut({ effect: { kind: 'blend', before: 0.5, after: 0.5 } }), cameras: [0, 60], pitches: [0, 0], duration: 6, ranges: RANGES });
  assert.ok(!text.some((s) => s.pan));
});

test('an effect over a skip takes only what is there: the old shot back to its start, the new one to its end', () => {
  const ends = (segs) => segs.filter((s) => s.fade).map((s) => [s.start, s.dur]);
  const long = cut({ effect: { kind: 'wipe', before: 3, after: 3 } });
  assert.deepEqual(ends(plan(long)), [[0, 2], [4, 2]]);
  assert.deepEqual(ends(plan(long, [{ start: 1.5, end: 2 }, { start: 4, end: 6 }])), [[1.5, 0.5], [4, 2]], 'the kept piece before it');
  const lop = plan(cut({ effect: { kind: 'black', before: 0.5, after: 1.5 } })).filter((s) => s.fade).map((s) => s.fade);
  assert.deepEqual(lop.map((f) => [f.side, f.kind, f.x0, f.x1]), [['out', 'black', 0, 0.25], ['in', 'black', 0.25, 1]], 'as long on each side as it is set');
  const twice = plan([...long, { t: 8, camera: 1, effect: { kind: 'blend', before: 3, after: 1 } }], [...RANGES, { start: 8, end: 12 }], 12);
  assert.deepEqual(ends(twice), [[0, 2], [4, 2], [8, 1]], 'two in a row never overlap: the first has the room');
  for (let i = 1; i < twice.length; i++) assert.ok(Math.abs(twice[i].start - twice[i - 1].start - twice[i - 1].dur) < 1e-9);
  // A cut inside the skip (the editor folds those away): its camera never shows before the join, so it is a cut.
  const effect = { kind: 'blend', before: 0.5, after: 0.5 };
  const crowded = plan([{ t: 0, camera: 1 }, { t: 3, camera: 2, effect }, { t: 4, camera: 1, effect }]);
  for (let i = 1; i < crowded.length; i++) assert.ok(Math.abs(crowded[i].start - crowded[i - 1].start - crowded[i - 1].dur) < 1e-9);
});

test('the chunks of a crossfade end on the frame the skip starts at, whatever the frame rate', () => {
  for (const fps of [30, 30000 / 1001, 25]) {
    for (const join of [2, 10.25, 7.37, 12.45]) {
      const ranges = [{ start: 0, end: join }, { start: join + 5.13, end: join + 20 }];
      const total = Math.round((join + 20) * fps);
      const segs = planSegments([{ t: 0, camera: 1 }, { t: join + 5.13, camera: 2, effect: { kind: 'blend', before: 0.9, after: 0.7 } }], [0, 60], [0, 0], join + 20, false, null, null, { ranges });
      const kept = keptFrameRanges(ranges, fps, total);
      const chunks = planChunks(segs, { totalFrames: total, fps, chunkSeconds: 0.4, ranges: kept });
      const out = chunks.filter((c) => c.fade?.side === 'out');
      const back = chunks.filter((c) => c.fade?.side === 'in');
      assert.equal(out.at(-1).seekFrame + out.at(-1).frames, kept[0].toFrame);
      assert.equal(back[0].seekFrame, kept[1].fromFrame);
      assert.equal(out[0].fade.frame, kept[1].fromFrame, 'the new shot\'s first frame');
      assert.equal(back[0].fade.frame, kept[0].toFrame - 1, 'the old shot\'s last frame');
      assert.equal(chunks.reduce((n, c) => n + c.frames, 0), kept.reduce((n, r) => n + r.toFrame - r.fromFrame, 0));
    }
  }
});

// ---------------------------------------------------------------- real ffmpeg
function ffmpeg(args) {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `ffmpeg exited ${result.status}`);
}

/** The mean r, g, b of the middle of every frame. */
function colours(video) {
  const out = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', video, '-vf', 'crop=iw/4:ih/4,scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28 });
  if (out.status !== 0) throw new Error(String(out.stderr));
  return Array.from({ length: out.stdout.length / 3 }, (_, n) => [...out.stdout.subarray(n * 3, n * 3 + 3)]);
}

/** Red up to 2 s, green (skipped) up to 4 s, blue after it. */
function makeSource(dir) {
  const src = path.join(dir, 'src.mp4');
  const part = (c) => ['-f', 'lavfi', '-i', `color=c=${c}:s=512x256:r=30:d=2`];
  ffmpeg([...part('0xC00000'), ...part('0x00C000'), ...part('0x0000C0'), '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1', '-c:v', 'libx264', '-crf', '8', '-pix_fmt', 'yuv420p', src]);
  return src;
}

const BASE = { format: 'youtube', yaws: [0, 60], pitches: [0, 0], width: 160, height: 90, ranges: RANGES, log: () => {} };
const STILL = { corrections: Array.from({ length: 180 }, () => [1, 0, 0, 0]) };

for (const [label, extra] of [
  ['plain', {}],
  ['in short chunks', { chunkSeconds: 0.2 }],
  ['with a watermark', { watermark: true }],
  ['stabilized', { stabilization: STILL }],
  ['stabilized, with a watermark', { stabilization: STILL, watermark: true }],
  ['of two pictures', { projections: ['flat', 'planet'], fovs: [100, 260], pitches: [0, -90] }],
  ['as a preview', { preview: true }],
]) {
  test(`a crossfade ${label}: red goes evenly into blue, nothing skipped shows, the length stays`, { timeout: 300000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-crossfade-'));
    const previous = process.env.D360_RENDER_PRESET;
    process.env.D360_RENDER_PRESET = 'ultrafast';
    try {
      const out = path.join(dir, 'out.mp4');
      await renderFromEdl(makeSource(dir), out, cut({ effect: { kind: 'blend', before: 0.5, after: 0.5 } }), { ...BASE, ...extra });
      const frames = colours(out);
      assert.equal(frames.length, 120);
      const pure = { red: frames[10], blue: frames[110] };
      assert.ok(pure.red[0] > 150 && pure.red[2] < 30 && pure.blue[2] > 150 && pure.blue[0] < 30, JSON.stringify(pure));
      frames.forEach(([r, g, b], n) => {
        const w = n < 45 ? 0 : n >= 75 ? 1 : (n - 45 + 0.5) / 30;
        assert.ok(g < 30, `frame ${n} shows the skipped green: ${g}`);
        assert.ok(Math.abs(r - (pure.red[0] * (1 - w) + pure.blue[0] * w)) < 14, `frame ${n}: red ${r} at weight ${w}`);
        assert.ok(Math.abs(b - (pure.red[2] * (1 - w) + pure.blue[2] * w)) < 14, `frame ${n}: blue ${b} at weight ${w}`);
      });
    } finally {
      if (previous === undefined) delete process.env.D360_RENDER_PRESET;
      else process.env.D360_RENDER_PRESET = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('the still of each side is its camera\'s own picture, stabilized or not', { timeout: 300000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-crossfade-view-'));
  try {
    const [W, H] = [1024, 512];
    const src = path.join(dir, 'src.mp4');
    ffmpeg(['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=30:d=3,format=gbrp,geq=r='127.5+127.5*cos((0.5-Y/${H})*PI)*sin((X/${W}-0.5)*2*PI)':g='127.5+127.5*sin((0.5-Y/${H})*PI)':b='127.5+127.5*cos((0.5-Y/${H})*PI)*cos((X/${W}-0.5)*2*PI)',format=yuv420p`, '-c:v', 'libx264', '-crf', '8', '-pix_fmt', 'yuv420p', src]);
    const tilted = { corrections: Array.from({ length: 90 }, () => [Math.cos(0.3), Math.sin(0.3) * 0.6, 0, Math.sin(0.3) * 0.8]) };
    const base = { format: 'youtube', yaws: [-50, 70], pitches: [-20, 15], rolls: [15, -10], fovs: [90, 150], projections: ['flat', 'fisheye'], width: 160, height: 90, log: () => {} };
    const frames = (file) => {
      const out = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28 }).stdout;
      const size = 160 * 90 * 3;
      return (n) => out.subarray(n * size, (n + 1) * size);
    };
    for (const stabilization of [null, tilted]) {
      const render = async (name, edl, extra = {}) => {
        const file = path.join(dir, `${name}.mp4`);
        await renderFromEdl(src, file, edl, { ...base, stabilization, ...extra });
        return frames(file);
      };
      const one = (await render('one', [{ t: 0, camera: 1 }]))(5);
      const two = (await render('two', [{ t: 0, camera: 2 }]))(5);
      const out = await render('fade', [{ t: 0, camera: 1 }, { t: 2, camera: 2, effect: { kind: 'blend', before: 0.5, after: 0.5 } }], { ranges: [{ start: 0, end: 1 }, { start: 2, end: 3 }] });
      for (const n of [22, 29, 30, 37]) {
        const w = (n - 15 + 0.5) / 30;
        let se = 0;
        for (let i = 0; i < one.length; i++) se += (out(n)[i] - (one[i] * (1 - w) + two[i] * w)) ** 2;
        const psnr = 10 * Math.log10(65025 / (se / one.length));
        assert.ok(psnr >= 30, `frame ${n}${stabilization ? ' stabilized' : ''}: PSNR ${psnr.toFixed(1)}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const kind of ['black', 'wipe']) {
  for (const [label, extra] of [['plain', {}], ['in short chunks, stabilized', { chunkSeconds: 0.2, stabilization: STILL }]]) {
    test(`${kind} over a skip ${label}: longer after it than before, nothing skipped shows`, { timeout: 300000 }, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-over-skip-'));
      try {
        const out = path.join(dir, 'out.mp4');
        await renderFromEdl(makeSource(dir), out, cut({ effect: { kind, before: 0.5, after: 1 } }), { ...BASE, ...extra });
        const frames = colours(out);
        assert.equal(frames.length, 120);
        const pure = { red: frames[10], blue: frames[110] };
        frames.forEach(([red, g, b], n) => {
          // Frames 45 to 89; the middle quarter of the picture is measured, where a wipe's line crosses from 3/8 to 5/8.
          const x = n < 45 ? 0 : n >= 90 ? 1 : (n - 45 + 0.5) / 45;
          const w = Math.min(1, Math.max(0, (x - 0.375) / 0.25));
          const [a, c] = kind === 'wipe' ? [1 - w, w] : x < 0.5 ? [1 - 2 * x, 0] : [0, 2 * x - 1];
          assert.ok(g < 30, `frame ${n} shows the skipped green: ${g}`);
          assert.ok(Math.abs(red - pure.red[0] * a) < 24, `frame ${n}: red ${red}, ${a} of ${pure.red[0]}`);
          assert.ok(Math.abs(b - pure.blue[2] * c) < 24, `frame ${n}: blue ${b}, ${c} of ${pure.blue[2]}`);
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

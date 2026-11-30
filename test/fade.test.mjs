import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planChunks, planSegments, renderFromEdl } from '../src/edl.js';

const edl = (over = {}) => [{ t: 0, camera: 1 }, { t: 2, camera: 2, effect: { kind: 'blend', before: 1, after: 0 }, ...over }];
const plan = (list, opts = {}) => planSegments(list, [0, 60], [0, 0], 3, false, null, null, { withCameras: true, ...opts });

test('an effect holds the old camera with the new one over it, from before the cut to after it, whatever the two cameras are', () => {
  const effect = { kind: 'wipe', before: 1, after: 0.5 };
  for (const projections of [['flat', 'flat'], ['flat', 'planet'], ['fisheye', 'pannini']]) {
    const segs = plan(edl({ effect }), { projections });
    assert.deepEqual(segs.map((s) => [s.type, s.start, s.start + s.dur, s.camera, s.fade?.side ?? null]), [['hold', 0, 1, 1, null], ['hold', 1, 2.5, 1, 'over'], ['hold', 2.5, 3, 2, null]], projections.join());
    assert.equal(segs[1].fade.view.yaw, 60);
    assert.equal(segs[1].fade.view.projection, projections[1]);
    assert.equal(segs[1].fade.kind, 'wipe');
  }
  assert.deepEqual(plan(edl({ effect: { kind: 'blend', before: 9, after: 9 } })).map((s) => [s.start, s.dur]), [[0, 3]], 'no longer than the shots beside it');
  const twice = plan([...edl({ t: 1 }), { t: 2, camera: 1, effect: { kind: 'blend', before: 1, after: 0 } }]);
  assert.deepEqual(twice.map((s) => [s.start, s.dur, s.camera]), [[0, 1, 1], [1, 1, 2], [2, 1, 1]], 'one right after another');
  const chunks = planChunks(plan(edl()), { totalFrames: 90, fps: 30, chunkSeconds: 0.4 }).filter((c) => c.fade);
  assert.equal(chunks.reduce((n, c) => n + c.frames, 0), 30);
  assert.ok(chunks.every((c) => c.panFrames === 30));
  // Up to a skip on either side, and a pan after it begins where it ends.
  assert.deepEqual(plan(edl({ effect: { kind: 'blend', before: 2, after: 2 } }), { ranges: [{ start: 0.5, end: 2.4 }] }).filter((s) => s.fade).map((s) => [s.start, +(s.start + s.dur).toFixed(6)]), [[0.5, 2.4]]);
  const panned = planSegments([...edl({ effect: { kind: 'blend', before: 1, after: 1 } }), { t: 4, camera: 1, panSpeed: 5 }], [0, 60], [0, 0], 6);
  assert.deepEqual(panned.map((s) => [s.type, s.start]), [['hold', 0], ['hold', 1], ['pan', 3], ['hold', 4]]);
});

function ffmpeg(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return r.stdout;
}

const tilted = { corrections: Array.from({ length: 90 }, (_, n) => { const a = 0.2 + n / 300; return [Math.cos(a), Math.sin(a) * 0.6, 0, Math.sin(a) * 0.8]; }) };
/** How much of the old and the new picture shows at `x` (0..1) of an effect, at `u` (0..1) across the frame. */
const mix = (kind, x, u) => {
  if (kind === 'black') return x < 0.5 ? [1 - 2 * x, 0] : [0, 2 * x - 1];
  if (kind === 'wipe') return u < x ? [0, 1] : [1, 0];
  return [1 - x, x];
};
for (const kind of ['blend', 'black', 'wipe']) for (const [label, extra] of [
  ['plain', {}],
  ['in short chunks', { chunkSeconds: 0.2 }],
  ['with a watermark', { watermark: true, width: 320, height: 180 }],
  ['stabilized', { stabilization: tilted }],
  ['as a preview', { preview: true }],
  ['between two shapes', { projections: ['flat', 'fisheye'], fovs: [90, 150] }],
]) {
  test(`${kind} ${label}: every frame is the two cameras' own frames of that moment, as much of each as the effect says`, { timeout: 300000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-fade-'));
    try {
      const [W, H] = [1024, 512];
      const src = path.join(dir, 'src.mp4');
      // A colour ball that turns, so the two cameras' moments are told apart.
      ffmpeg(['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=30:d=3,format=gbrp,geq=r='127.5+127.5*cos((0.5-Y/${H})*PI)*sin((X/${W}-0.5)*2*PI+T)':g='127.5+127.5*sin((0.5-Y/${H})*PI)':b='127.5+127.5*cos((0.5-Y/${H})*PI)*cos((X/${W}-0.5)*2*PI+T)',format=yuv420p`, '-c:v', 'libx264', '-crf', '8', '-pix_fmt', 'yuv420p', src]);
      const base = { format: 'youtube', yaws: [-50, 70], pitches: [-20, 15], rolls: [15, -10], width: 160, height: 90, log: () => {}, ...extra };
      const render = async (name, list) => {
        const file = path.join(dir, `${name}.mp4`);
        await renderFromEdl(src, file, list, base);
        const size = 160 * 90 * 3;
        const raw = ffmpeg(['-i', file, '-vf', 'scale=160:90', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
        return { count: raw.length / size, at: (n) => raw.subarray(n * size, (n + 1) * size) };
      };
      const one = await render('one', [{ t: 0, camera: 1 }]);
      const two = await render('two', [{ t: 0, camera: 2 }]);
      const out = await render('fade', edl({ effect: { kind, before: 0.6, after: 0.4 } }));
      assert.equal(out.count, 90);
      // From 1.4 s to 2.4 s: frames 42 to 71.
      for (const n of [10, 41, 42, 49, 57, 58, 64, 71, 72, 80]) {
        const x = n < 42 ? 0 : n >= 72 ? 1 : (n - 42 + 0.5) / 30;
        let se = 0;
        let count = 0;
        for (let i = 0; i < out.at(n).length; i++) {
          const u = ((Math.floor(i / 3) % 160) + 0.5) / 160;
          // Within two pixels of a wipe's line the scaled colour planes mix.
          if (kind === 'wipe' && Math.abs(u - x) < 4 / 160) continue;
          const [a, b] = mix(kind, x, u);
          se += (out.at(n)[i] - (one.at(n)[i] * a + two.at(n)[i] * b)) ** 2;
          count += 1;
        }
        const psnr = 10 * Math.log10(65025 / Math.max(1e-9, se / count));
        assert.ok(psnr >= 29, `frame ${n}: PSNR ${psnr.toFixed(1)}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

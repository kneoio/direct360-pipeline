import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planChunks, planSegments, renderFromEdl } from '../src/edl.js';

const edl = (over = {}) => [{ t: 0, camera: 1 }, { t: 2, camera: 2, panSpeed: 30, panKind: 'blend', ...over }];
const plan = (list, opts = {}) => planSegments(list, [0, 60], [0, 0], 3, false, null, null, { withCameras: true, ...opts });

test('a blend holds the old camera and fades the new one over it, up to the cut, whatever the two cameras are', () => {
  for (const projections of [['flat', 'flat'], ['flat', 'planet'], ['fisheye', 'pannini']]) {
    const segs = plan(edl(), { projections });
    assert.deepEqual(segs.map((s) => [s.type, s.start, s.start + s.dur, s.camera, s.fade?.side ?? null]), [['hold', 0, 1, 1, null], ['hold', 1, 2, 1, 'over'], ['hold', 2, 3, 2, null]], projections.join());
    assert.equal(segs[1].fade.view.yaw, 60);
    assert.equal(segs[1].fade.view.projection, projections[1]);
  }
  assert.deepEqual(plan(edl({ panSpeed: 5 })).map((s) => [s.start, s.dur]), [[0, 2], [2, 1]], 'no longer than the shot before it');
  const twice = plan([...edl({ t: 1 }), { t: 2, camera: 1, panSpeed: 30, panKind: 'blend' }]);
  assert.deepEqual(twice.map((s) => [s.start, s.dur, s.camera]), [[0, 1, 1], [1, 1, 2], [2, 1, 1]], 'one right after another');
  const chunks = planChunks(plan(edl()), { totalFrames: 90, fps: 30, chunkSeconds: 0.4 }).filter((c) => c.fade);
  assert.equal(chunks.reduce((n, c) => n + c.frames, 0), 30);
  assert.ok(chunks.every((c) => c.panFrames === 30));
});

function ffmpeg(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return r.stdout;
}

const tilted = { corrections: Array.from({ length: 90 }, (_, n) => { const a = 0.2 + n / 300; return [Math.cos(a), Math.sin(a) * 0.6, 0, Math.sin(a) * 0.8]; }) };
for (const [label, extra] of [
  ['plain', {}],
  ['in short chunks', { chunkSeconds: 0.2 }],
  ['with a watermark', { watermark: true, width: 320, height: 180 }],
  ['stabilized', { stabilization: tilted }],
  ['as a preview', { preview: true }],
  ['between two shapes', { projections: ['flat', 'fisheye'], fovs: [90, 150] }],
]) {
  test(`a fade ${label}: every frame is the two cameras' own frames of that moment, mixed evenly`, { timeout: 300000 }, async () => {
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
      const out = await render('fade', edl());
      assert.equal(out.count, 90);
      for (const n of [10, 29, 30, 37, 45, 52, 59, 60, 75]) {
        const w = n < 30 ? 0 : n >= 60 ? 1 : (n - 30 + 0.5) / 30;
        let se = 0;
        for (let i = 0; i < out.at(n).length; i++) se += (out.at(n)[i] - (one.at(n)[i] * (1 - w) + two.at(n)[i] * w)) ** 2;
        const psnr = 10 * Math.log10(65025 / Math.max(1e-9, se / out.at(n).length));
        assert.ok(psnr >= 30, `frame ${n}: PSNR ${psnr.toFixed(1)}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

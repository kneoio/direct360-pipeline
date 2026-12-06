import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eacToEquirectFilter, goproProfile, stitchGopro, stitchPreset, stitchEngine, gpuStitchCq } from '../src/gopro.js';
import { chunkMinSeconds, containerLimits, planChunks } from '../src/edl.js';

test('stitch preset is veryfast unless D360_STITCH_PRESET names an x264 preset', () => {
  assert.equal(stitchPreset({}), 'veryfast');
  assert.equal(stitchPreset({ D360_STITCH_PRESET: 'medium' }), 'medium');
  assert.throws(() => stitchPreset({ D360_STITCH_PRESET: 'placebo' }), /D360_STITCH_PRESET/);
});

test('the two MAX layouts: a track is side, centre and side face, a side face wider by the seam overlap', () => {
  assert.deepEqual(goproProfile(4096, 1344), { width: 4096, height: 1344, face: 1344, overlap: 32 });
  assert.deepEqual(goproProfile(5952, 1920), { width: 5952, height: 1920, face: 1920, overlap: 96 });
  assert.equal(goproProfile(3840, 1920), null);
  assert.throws(() => eacToEquirectFilter(0, 4, { width: 5952, height: 1920, face: 1920, overlap: 384 }), /does not divide/);
});

test('a chunked stitch trims both lenses to the same frame count', () => {
  const filter = eacToEquirectFilter(0, 4, goproProfile(4096, 1344), 12);
  assert.match(filter, /\[0:0\]trim=end_frame=12,setpts=PTS-STARTPTS,split=7/);
  assert.match(filter, /\[0:4\]trim=end_frame=12,setpts=PTS-STARTPTS,split=7/);
  assert.match(filter, /\[fin0\]crop=/);
  assert.match(filter, /\[bin0\]crop=/);
  assert.match(filter, /\[out\]$/);
  const whole = eacToEquirectFilter(0, 4, goproProfile(4096, 1344));
  assert.doesNotMatch(whole, /trim=/);
  assert.match(whole, /\[0:0\]crop=/);
});

function ffmpeg(args) {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `ffmpeg exited ${result.status}`);
}

function ffprobe(args) {
  const result = spawnSync('ffprobe', ['-v', 'error', ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `ffprobe exited ${result.status}`);
  return result.stdout;
}

test('chunked stitch keeps the source frame count and puts an IDR on every chunk', { timeout: 180000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-stitch-test-'));
  const previous = {
    preset: process.env.D360_STITCH_PRESET,
    chunk: process.env.D360_CHUNK_MIN_SEC,
    parallel: process.env.D360_MAX_PARALLEL,
  };
  process.env.D360_STITCH_PRESET = 'ultrafast';
  process.env.D360_CHUNK_MIN_SEC = '0.2';
  process.env.D360_MAX_PARALLEL = '2';
  try {
    const src = path.join(tmp, 'dual.mp4');
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=4096x1344:rate=10:duration=0.6',
      '-f', 'lavfi', '-i', 'testsrc2=size=4096x1344:rate=10:duration=0.6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.6',
      '-map', '0:v', '-map', '2:a', '-map', '1:v',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-g', '2',
      '-c:a', 'aac', '-shortest', src,
    ]);
    const out = path.join(tmp, 'equirect.mp4');
    const lines = [];
    const stitched = await stitchGopro(src, out, { log: (line) => lines.push(line) });
    const planned = planChunks(
      [{ type: 'hold', start: 0, dur: 0.6 }],
      { totalFrames: 6, fps: 10, chunkSeconds: chunkMinSeconds(0.6, containerLimits().cpus) },
    );
    assert.equal(stitched.chunks, planned.length, lines.join('\n'));
    assert.equal(stitched.frames, 6);
    assert.equal(stitched.preset, 'ultrafast');
    const facts = JSON.parse(ffprobe([
      '-count_packets', '-select_streams', 'v:0',
      '-show_entries', 'stream=nb_read_packets,codec_name',
      '-show_entries', 'format=duration',
      '-of', 'json', out,
    ]));
    assert.equal(Number(facts.streams[0].nb_read_packets), 6);
    assert.equal(facts.streams[0].codec_name, 'h264');
    assert.ok(Math.abs(Number(facts.format.duration) - 0.6) < 1.5 / 10);
    const streams = JSON.parse(ffprobe([
      '-show_entries', 'stream=codec_type,codec_name',
      '-of', 'json', out,
    ])).streams;
    assert.ok(streams.some((stream) => stream.codec_type === 'audio' && stream.codec_name === 'aac'));
    // JSON, not csv: ffprobe 5's csv adds a side-data row after each chunk's IDR, which would shift the indices.
    const keys = JSON.parse(ffprobe([
      '-select_streams', 'v:0',
      '-show_entries', 'frame=key_frame',
      '-of', 'json', out,
    ])).frames.map((f) => String(f.key_frame));
    const keyAt = new Set(planned.map((chunk) => chunk.seekFrame));
    assert.equal(keys.length, 6);
    keys.forEach((flag, index) => {
      if (keyAt.has(index)) assert.equal(flag, '1', `frame ${index} starts a chunk`);
    });
    assert.ok(lines.some((line) => line.startsWith('peak concurrent ffmpeg:')));
  } finally {
    if (previous.preset == null) delete process.env.D360_STITCH_PRESET;
    else process.env.D360_STITCH_PRESET = previous.preset;
    if (previous.chunk == null) delete process.env.D360_CHUNK_MIN_SEC;
    else process.env.D360_CHUNK_MIN_SEC = previous.chunk;
    if (previous.parallel == null) delete process.env.D360_MAX_PARALLEL;
    else process.env.D360_MAX_PARALLEL = previous.parallel;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/**
 * Stores a clean cubemap the way a MAX does (each side face split at its seam, lens A's half and lens B's
 * half both carrying the `overlap` columns around it), stitches that, and compares it with v360 run on the
 * clean cubemap. A seam read at the wrong place, or scaled, would ghost and fail by a wide margin.
 */
for (const [name, width, height] of [['original MAX', 4096, 1344], ['MAX 2', 5952, 1920]]) {
  test(`${name}: the stitch puts each seam back where the clean cubemap has it`, { timeout: 120000 }, () => {
    const profile = goproProfile(width, height);
    const { face, overlap } = profile;
    const half = (face + overlap) / 2;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-seam-test-'));
    try {
      const clean = path.join(tmp, 'clean.mkv');
      // A frame with detail everywhere: testsrc2's pattern, its colour bars and text, sheared so no column repeats.
      ffmpeg([
        '-f', 'lavfi', '-i', `testsrc2=size=${face * 3}x${face * 2}:rate=1:duration=1`,
        '-vf', "geq=lum='lum(X+Y/7,Y)':cb='cb(X+Y/7,Y)':cr='cr(X+Y/7,Y)',format=yuvj420p",
        '-frames:v', '1', '-c:v', 'ffv1', clean,
      ]);
      const store = (row, label) => {
        const faces = ['l', 'c', 'r'];
        const parts = faces.map((f, i) => `[${label}${f}]crop=${face}:${face}:${i * face}:0`);
        const side = (f) => `[${label}${f}x]split[${label}${f}1][${label}${f}2];` +
          `[${label}${f}1]crop=${half}:${face}:0:0[${label}${f}A];` +
          `[${label}${f}2]crop=${half}:${face}:${face - half}:0[${label}${f}B];` +
          `[${label}${f}A][${label}${f}B]hstack[${label}${f}s]`;
        return `[${row}]split=3${faces.map((f) => `[${label}${f}]`).join('')};` +
          `${parts[0]}[${label}lx];${parts[1]}[${label}cs];${parts[2]}[${label}rx];` +
          `${side('l')};${side('r')};[${label}ls][${label}cs][${label}rs]hstack=3[${label}]`;
      };
      const stored = path.join(tmp, 'stored.mkv');
      ffmpeg([
        '-i', clean,
        '-filter_complex', `[0:v]split[r0][r1];[r0]crop=${face * 3}:${face}:0:0[t0];[r1]crop=${face * 3}:${face}:0:${face}[t1];` +
          `${store('t0', 'f')};${store('t1', 'k')}`,
        '-map', '[f]', '-map', '[k]', '-c:v', 'ffv1', stored,
      ]);
      const sizes = ffprobe(['-show_entries', 'stream=width,height', '-of', 'csv=p=0', stored]).trim().split('\n');
      assert.deepEqual(sizes, [`${width},${height}`, `${width},${height}`]);
      const reference = path.join(tmp, 'reference.mkv');
      ffmpeg([
        '-i', clean,
        '-vf', `v360=input=eac:output=equirect:interp=cubic:w=${face * 3}:h=${face * 3 / 2}:yaw=0:pitch=0:roll=0`,
        '-c:v', 'ffv1', reference,
      ]);
      const stitched = path.join(tmp, 'stitched.mkv');
      ffmpeg(['-i', stored, '-filter_complex', eacToEquirectFilter(0, 1, profile), '-map', '[out]', '-c:v', 'ffv1', stitched]);
      const result = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', stitched, '-i', reference, '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' });
      const psnr = /PSNR y:(\S+)/.exec(result.stderr)?.[1];
      assert.ok(psnr, result.stderr);
      // About 67 dB when every seam lands right (rounding only); the old 192 px blend scored 40 to 47.
      assert.ok(psnr === 'inf' || Number(psnr) >= 60, `luma PSNR against the clean cubemap is ${psnr} dB`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test('the stitch engine is cpu by default and rejects unknown values', () => {
  assert.equal(stitchEngine({}), 'cpu');
  assert.equal(stitchEngine({ D360_STITCH_ENGINE: 'gpu' }), 'gpu');
  assert.throws(() => stitchEngine({ D360_STITCH_ENGINE: 'nvidia' }), /cpu or gpu/);
  assert.equal(gpuStitchCq({}), 24);
  assert.throws(() => gpuStitchCq({ D360_STITCH_GPU_CQ: 'high' }), /whole number/);
});

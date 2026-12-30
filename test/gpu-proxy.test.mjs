import assert from 'node:assert/strict';
import test from 'node:test';
import { gpuEncodeArgs } from '../src/gpuRender.js';
import { proxyVideoArgs } from '../src/matrix.js';

test('an upload-preparation command moves to NVDEC and NVENC, keeping its cap, keyframes and rate', () => {
  const args = ['-y', '-i', 'in.mp4', '-filter_complex', 'scale=2048:1024', ...proxyVideoArgs(25, '25/1'), 'out.mp4'];
  const out = gpuEncodeArgs(args, 'in.mp4', 32);
  assert.deepEqual(out.slice(1, 5), ['-hwaccel', 'cuda', '-i', 'in.mp4']);
  assert.ok(!out.some((a) => ['libx264', '-crf', '-x264-params', '-sc_threshold', '-keyint_min'].includes(a)));
  const at = (flag) => out[out.indexOf(flag) + 1];
  assert.deepEqual([at('-c:v'), at('-cq'), at('-maxrate'), at('-g'), at('-r')], ['h264_nvenc', '32', '2500k', '25', '25/1']);
  assert.equal(out.filter((a) => a === '-maxrate').length, 1);
});

test('a command without a rate cap gets one that does not bind', () => {
  const out = gpuEncodeArgs(['-i', 'in.mp4', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', 'o.mp4'], 'in.mp4', 19);
  assert.equal(out[out.indexOf('-maxrate') + 1], '200M');
});

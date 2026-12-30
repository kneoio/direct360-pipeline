import test from 'node:test';
import assert from 'node:assert/strict';
import { cardName } from '../src/card.js';
import { gpuArgs } from '../src/gpuRender.js';
import { stitchVideoArgs } from '../src/gopro.js';
import { x264Args } from '../src/ffmpegTools.js';

const final = () => ['-i', 's.mp4', '-vf', 'v360=input=e:output=flat:yaw=10', ...x264Args({ threads: 2, preset: 'medium', crf: 20, num: 30, den: 1, frames: 30 }), 'o.mp4'];
const value = (args, flag) => args[args.indexOf(flag) + 1];

test('a final on an AMD or Intel card: its encoder and its Vulkan', () => {
  for (const [card, vendor] of [['amf', 'AMD'], ['qsv', 'Intel']]) {
    const args = gpuArgs(final(), 's.mp4', { env: { D360_CARD: card } });
    assert.equal(value(args, '-c:v'), `h264_${card}`);
    assert.equal(value(args, '-init_hw_device'), `vulkan=vk:${vendor}`);
    assert.equal(value(args, '-hwaccel'), 'auto');
    assert.equal(value(args, '-pix_fmt'), 'nv12');
    assert.ok(!args.includes('-crf'));
  }
  assert.throws(() => cardName({ D360_CARD: 'x' }), /D360_CARD/);
});

test('a stitch with the card: HEVC, hardware decode, limited range', () => {
  const chunk = { threads: 2, preset: 'veryfast', num: 30, den: 1, frames: 30, filter: '[0:0]null[out]', src: 's.360', seek: '0', out: 'o.mp4' };
  const args = stitchVideoArgs({ ...chunk, env: { D360_STITCH_CARD: 'amf' } });
  assert.equal(value(args, '-c:v'), 'hevc_amf');
  assert.equal(value(args, '-tag:v'), 'hvc1');
  assert.equal(value(args, '-filter_complex'), '[0:0]null,scale=out_range=tv,format=nv12[out]');
  assert.ok(args.indexOf('-hwaccel') < args.indexOf('-i'));
  assert.equal(value(stitchVideoArgs({ ...chunk, env: {} }), '-c:v'), 'libx264');
});

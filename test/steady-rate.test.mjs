import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { steadyRate, variableFrameRate, videoTiming } from '../src/ffmpegTools.js';
import { steadyFrameRate } from '../src/matrix.js';

const probe = (file) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]).toString());

test('a variable frame rate is told from a steady one, and made steady at the usual rate nearest its average', () => {
  assert.equal(variableFrameRate({ avg_frame_rate: '30/1', r_frame_rate: '30/1' }), false);
  assert.equal(variableFrameRate({ avg_frame_rate: '30/1', r_frame_rate: '60/1' }), false, 'a doubled r is a steady rate');
  assert.equal(variableFrameRate({ avg_frame_rate: '1776/60', r_frame_rate: '30/1' }), true);
  assert.deepEqual(steadyRate({ avg_frame_rate: '1776/60', r_frame_rate: '30/1' }), { num: 30, den: 1 }, 'a phone\'s 30 averaging 29.6 is 30');
  assert.deepEqual(steadyRate({ avg_frame_rate: '1776/60', r_frame_rate: '90000/1' }), { num: 30000, den: 1001 }, 'an odd label: the usual rate nearest the average');
  assert.deepEqual(steadyRate({ avg_frame_rate: '5994/100', r_frame_rate: '120/1' }), { num: 60000, den: 1001 });
  assert.deepEqual(steadyRate({ avg_frame_rate: '1200/59', r_frame_rate: '30/1' }), { num: 1200, den: 59 }, 'far from every usual rate: its own average');
  assert.throws(() => videoTiming({ avg_frame_rate: '1776/60', r_frame_rate: '30/1', nb_frames: '10', duration: '1' }), /variable frame rate/);
});

test('steadyFrameRate: a phone-like variable-rate video comes out steady, as long, with its sound and its rotation', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-steady-'));
  try {
    const vfr = path.join(dir, 'vfr.mp4');
    const turned = path.join(dir, 'turned.mp4');
    const out = path.join(dir, 'steady.mp4');
    // 30 fps for two seconds, then frames twice as far apart: an average no usual rate is near.
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=duration=4',
      '-vf', "setpts='if(lt(N,60),N,60+(N-60)*2)/30/TB'", '-fps_mode', 'vfr', '-c:v', 'libx264', '-c:a', 'aac', '-t', '6', vfr]);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-display_rotation', '90', '-i', vfr, '-c', 'copy', turned]);
    const before = probe(turned).streams.find((s) => s.codec_type === 'video');
    assert.equal(variableFrameRate(before), true, 'the test video has a variable rate');
    await assert.rejects(steadyFrameRate(path.join(dir, 'missing.mp4'), out), /./);

    const rate = await steadyFrameRate(turned, out);
    const after = probe(out);
    const video = after.streams.find((s) => s.codec_type === 'video');
    assert.equal(variableFrameRate(video), false);
    assert.equal(video.r_frame_rate, `${rate.num}/${rate.den}`);
    const timing = videoTiming(video);
    assert.ok(Math.abs(timing.duration - Number(probe(turned).format.duration)) < 0.25, `same length: ${timing.duration}`);
    assert.ok(after.streams.some((s) => s.codec_type === 'audio'), 'the sound is kept');
    assert.deepEqual([video.width, video.height], [320, 180], 'the picture is not turned');
    assert.equal(video.side_data_list?.find((d) => d.rotation != null)?.rotation, 90, 'the rotation tag is kept');
    // A steady video is not made steady again.
    await assert.rejects(steadyFrameRate(out, path.join(dir, 'again.mp4')), /already has a steady frame rate/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

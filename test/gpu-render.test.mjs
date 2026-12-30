import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gpuArgs, gpuFfmpeg, vulkanCommands, vulkanV360 } from '../src/gpuRender.js';
import { x264Args } from '../src/ffmpegTools.js';

const view = 'v360=input=e:output=flat:yaw=30.000:pitch=-10.000:roll=0:h_fov=100:v_fov=56:w=1920:h=1080';

test('v360 becomes v360_vulkan with negated angles in the reverse order', () => {
  assert.equal(
    vulkanV360(`${view}:interp=linear:reset_rot=1,setpts=PTS-STARTPTS`),
    'format=yuv420p,hwupload,v360_vulkan=input=e:output=flat:yaw=-30:pitch=10:roll=0:h_fov=100:v_fov=56:w=1920:h=1080:rorder=rpy,hwdownload,format=yuv420p,setpts=PTS-STARTPTS',
  );
});

test('pannini stays on the CPU', () => {
  const chain = view.replace('output=flat', 'output=pannini');
  assert.equal(vulkanV360(chain), chain);
});

test('sendcmd angles are negated once, fields of view kept', () => {
  const once = vulkanCommands('0.00000 v360@s yaw 1.5000, v360@s pitch -2.0000, v360@s roll 0.0000;\n0.04 v360 h_fov 90.000000, scroll horizontal 0.1;\n');
  assert.equal(once, '0.00000 v360_vulkan@s yaw -1.5, v360_vulkan@s pitch 2, v360_vulkan@s roll 0;\n0.04 v360_vulkan h_fov 90.000000, scroll horizontal 0.1;\n');
  assert.equal(vulkanCommands(once), once);
});

test('a final chunk is decoded on the card and encoded by NVENC', () => {
  const args = ['-y', '-ss', '1', '-i', '/s.mp4', '-i', '/w.png', '-vf', view, ...x264Args({ threads: 2, preset: 'medium', crf: 18, num: 25, den: 1, frames: 10 }), '/o.mp4'];
  const got = gpuArgs(args, '/s.mp4', { env: {} });
  assert.deepEqual(got.slice(0, 4), ['-init_hw_device', 'vulkan=vk', '-filter_hw_device', 'vk']);
  assert.equal(got[got.indexOf('/s.mp4') - 2], 'cuda');
  assert.equal(got.filter((a) => a === '-hwaccel').length, 1);
  assert.equal(got[got.indexOf('-c:v') + 1], 'h264_nvenc');
  for (const gone of ['libx264', '-crf', '-x264-params', 'medium']) assert.ok(!got.includes(gone), gone);
});

test('a lossless intermediate keeps x264', () => {
  const args = ['-ss', '1', '-i', '/s.mp4', '-vf', view, '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '/o.mp4'];
  assert.ok(gpuArgs(args, '/s.mp4', { env: {} }).includes('libx264'));
});

// Only on a machine with a GPU and FFmpeg 9: v360_vulkan must draw what v360 draws.
const probe = spawnSync(gpuFfmpeg(), ['-v', 'error', '-init_hw_device', 'vulkan=vk', '-filter_hw_device', 'vk', '-f', 'lavfi', '-i', 'testsrc2=s=64x32:d=0.04', '-vf', 'format=yuv420p,hwupload,hwdownload,format=yuv420p', '-f', 'null', '-']);
test('v360_vulkan draws the same view as v360', { skip: probe.status !== 0 && 'no Vulkan GPU with FFmpeg 9' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-gpu-'));
  const run = (args) => {
    const got = spawnSync(gpuFfmpeg(), args, { encoding: 'utf8' });
    assert.equal(got.status, 0, got.stderr);
    return got.stderr;
  };
  for (const output of ['flat', 'fisheye', 'sg']) {
    const chain = `v360=input=e:output=${output}:yaw=40:pitch=-20:roll=15:h_fov=100:v_fov=68:w=640:h=360`;
    const src = ['-f', 'lavfi', '-i', 'testsrc2=s=2048x1024:d=0.04,format=yuv420p'];
    const [a, b] = [path.join(dir, `${output}-cpu.png`), path.join(dir, `${output}-gpu.png`)];
    run(['-v', 'error', '-y', ...src, '-frames:v', '1', '-vf', chain, a]);
    run(['-v', 'error', '-y', '-init_hw_device', 'vulkan=vk', '-filter_hw_device', 'vk', ...src, '-frames:v', '1', '-vf', vulkanV360(chain), b]);
    const psnr = Number(/average:(\S+)/.exec(run(['-hide_banner', '-i', a, '-i', b, '-lavfi', 'psnr', '-f', 'null', '-']))?.[1]);
    assert.ok(psnr > 25 || psnr === Infinity, `${output}: ${psnr} dB`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

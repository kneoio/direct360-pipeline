// What this computer's graphics card can do, tried with the ffmpeg the jobs run (D360_FFMPEG). Prints one JSON
// line: {"card": "nvenc"|"amf"|"qsv"|null, "vulkan": bool}. `card`: its encoder encodes a stitched sphere (HEVC)
// and a final (H.264); `vulkan`: v360_vulkan runs on it too.
import { spawnSync } from 'node:child_process';
import { CARDS, cardCodecArgs } from '../src/card.js';
import { FFMPEG } from '../src/encoder.js';

const works = (args) => spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args, '-f', 'null', '-'], { timeout: 30000 }).status === 0;
const picture = (size) => ['-f', 'lavfi', '-i', `color=s=${size}:r=30:d=0.2`];

const card = Object.keys(CARDS).find((name) => (
  works([...picture('5760x2880'), '-pix_fmt', 'nv12', ...cardCodecArgs(name, 'hevc', 24)])
  && works([...picture('1920x1080'), '-pix_fmt', 'nv12', ...cardCodecArgs(name, 'h264', 21)])
)) ?? null;
const vulkan = card !== null && works([
  '-init_hw_device', `vulkan=vk:${CARDS[card].vendor}`, '-filter_hw_device', 'vk', ...picture('512x256'),
  '-vf', 'format=yuv420p,hwupload,v360_vulkan=e:flat:w=320:h=240,hwdownload,format=yuv420p',
]);
console.log(JSON.stringify({ card, vulkan }));

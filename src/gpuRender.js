// Final renders on a GPU worker (`render_engine: 'gpu'`). The CPU renderer
// builds its ffmpeg commands as always; this rewrites each one: the source is
// decoded on the card (NVDEC), v360 becomes v360_vulkan, and the chunk is
// encoded by NVENC. Everything else in the graph (scroll, blur, warp, titles,
// watermark, blends) stays on the CPU. Needs FFmpeg 9+, which is installed
// beside the distribution's ffmpeg and used only here.
import fs from 'node:fs';
import { CARDS, cardCodecArgs, cardName } from './card.js';

export const gpuFfmpeg = (env = process.env) => env.D360_GPU_FFMPEG || '/opt/ffmpeg9/bin/ffmpeg';

/** ffmpeg processes at once on one card (NVENC also limits the sessions). */
export function gpuParallel(env = process.env) {
  const n = Number(env.D360_GPU_PARALLEL);
  return Number.isInteger(n) && n >= 1 ? n : 4;
}

/** NVENC's constant quality for final chunks. */
export function nvencCq(env = process.env) {
  const n = Number(env.D360_NVENC_CQ);
  return env.D360_NVENC_CQ && Number.isFinite(n) ? n : 21;
}

/** Vulkan on the card of that maker, when the helper named one (a laptop can have two cards). */
const device = (env) => ['-init_hw_device', env.D360_CARD ? `vulkan=vk:${CARDS[cardName(env)].vendor}` : 'vulkan=vk', '-filter_hw_device', 'vk'];
// Pannini has no shader in v360_vulkan: its v360 stays on the CPU.
const V360 = /(?<![\w])v360(@\w+)?=(input=e:output=(?:flat|fisheye|sg):[^,;[]*)/g;
const COMMAND = /(?<![\w])v360(@\w+)? (yaw|pitch|roll|h_fov|v_fov) (-?[\d.]+)/g;
const negated = (value) => String(Number(value) ? -Number(value) : 0);

/**
 * v360_vulkan turns the camera by the transpose of v360's rotation, so the
 * angles are negated and applied in the reverse order (rorder=rpy). It samples
 * linearly and takes every command as an absolute value, so `interp` and
 * `reset_rot` are dropped.
 */
export function vulkanV360(chain) {
  return chain.replace(V360, (_, name = '', params) => {
    const kept = params.split(':')
      .filter((p) => !/^(interp|reset_rot|rorder)=/.test(p))
      .map((p) => p.replace(/^(yaw|pitch|roll)=(.*)$/, (__, k, v) => `${k}=${negated(v)}`));
    return `format=yuv420p,hwupload,v360_vulkan${name}=${kept.join(':')}:rorder=rpy,hwdownload,format=yuv420p`;
  });
}

/** A sendcmd script's v360 commands, for v360_vulkan. Safe to apply twice. */
export function vulkanCommands(script) {
  return script.replace(COMMAND, (_, name = '', key, value) => (
    `v360_vulkan${name} ${key} ${key === 'h_fov' || key === 'v_fov' ? value : negated(value)}`
  ));
}

/** The x264 settings of a final chunk replaced by the card's encoder. Lossless intermediates are kept as they are. */
function finalArgs(args, env) {
  const codec = args.findIndex((a, i) => a === '-c:v' && args[i + 1] === 'libx264');
  if (codec < 0 || args.includes('-qp')) return args;
  const crf = args[args.indexOf('-crf') + 1];
  if (!args.includes('-crf') || Number(crf) === 0) return args;
  const card = cardName(env);
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-crf' || args[i] === '-preset' || args[i] === '-x264-params') { i += 1; continue; }
    if (args[i] === '-pix_fmt' && i > codec && card !== 'nvenc') { out.push('-pix_fmt', 'nv12'); i += 1; continue; }
    if (i === codec) {
      // One keyframe at the start, as the joined chunks expect.
      out.push(...cardCodecArgs(card, 'h264', nvencCq(env)), '-profile:v', 'high', '-maxrate', '100M', '-bufsize', '200M', '-g', '9999');
      if (card === 'nvenc') out.push('-rc-lookahead', '20');
      i += 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

/** One ffmpeg's arguments for the GPU. `src` is the source video, decoded on the card. Rewrites its sendcmd files. */
export function gpuArgs(args, src, { env = process.env } = {}) {
  let swapped = false;
  let out = args.map((arg, i) => {
    if (args[i - 1] !== '-vf' && args[i - 1] !== '-filter_complex') return arg;
    const next = vulkanV360(arg);
    if (next === arg) return arg;
    swapped = true;
    for (const [, file] of next.matchAll(/sendcmd=f='([^']+)'/g)) {
      const script = fs.readFileSync(file, 'utf8');
      const turned = vulkanCommands(script);
      if (turned !== script) fs.writeFileSync(file, turned);
    }
    return next;
  });
  out = finalArgs(out, env);
  const input = out.findIndex((a, i) => a === '-i' && out[i + 1] === src);
  // Without -hwaccel_output_format the frames come back to memory, and a source the card cannot read is decoded on the CPU.
  if (input >= 0) out.splice(input, 0, '-hwaccel', CARDS[cardName(env)].hwaccel);
  return swapped ? [...device(env), ...out] : out;
}

/** NVENC's H.264 cannot encode a picture wider or taller than this. */
export const NVENC_H264_MAX_SIDE = 4096;

/**
 * An upload-preparation command (preview proxy, steady frame rate) for the
 * card: the source decoded by NVDEC and encoded by NVENC at constant quality
 * `cq`, with the command's own rate cap, keyframe spacing and frame rate kept.
 * The scaling stays on the CPU.
 */
export function gpuEncodeArgs(args, src, cq) {
  const codec = args.findIndex((a, i) => a === '-c:v' && args[i + 1] === 'libx264');
  if (codec < 0) throw new Error('no libx264 encode to move to the card');
  const x264Only = new Set(['-preset', '-crf', '-x264-params', '-sc_threshold', '-keyint_min']);
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (x264Only.has(args[i])) { i += 1; continue; }
    if (i === codec) {
      out.push(
        '-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-profile:v', 'high',
        '-rc', 'vbr', '-cq', String(cq), '-b:v', '0', '-bf', '0', '-forced-idr', '1', '-no-scenecut', '1',
        ...(args.includes('-maxrate') ? [] : ['-maxrate', '200M', '-bufsize', '200M']),
      );
      i += 1;
      continue;
    }
    out.push(args[i]);
  }
  const input = out.findIndex((a, i) => a === '-i' && out[i + 1] === src);
  if (input < 0) throw new Error(`no -i ${src} in the command`);
  out.splice(input, 0, '-hwaccel', 'cuda');
  return out;
}

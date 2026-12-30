/**
 * Render a flat video from an edit decision list (EDL) against a 360°
 * source — the thing a future timeline-scrubbing tool would produce, and
 * this module's only job is to turn into pixels.
 *
 * An EDL is an array of keyframes, sorted by time:
 *   [{ t: 0, camera: 1 }, { t: 4, camera: 7 }, { t: 9, camera: 14, panSpeed: 30 }]
 * `camera` is a 1-based number into the same grid `matrix` numbers (so the
 * grid video and an EDL referencing it always agree on what "camera 7"
 * means). A plain cut holds the previous camera until `t`, then jumps.
 * `panSpeed: N` instead turns the last stretch before `t` into a smooth yaw
 * sweep from the previous camera to this one (shortest way around the
 * sphere), moving at N degrees/second — a real pan, not a cut. It's a speed,
 * not a fixed duration, on purpose: two cameras 180° apart and two adjacent
 * cameras 14° apart both feel like the same motion at a given panSpeed,
 * where a fixed duration would whip through the far pair and crawl through
 * the near one. The actual time a pan takes is angularDistance / panSpeed,
 * computed per pair of cameras in `planSegments`. An entry with panSpeed may
 * also say how the pan's speed changes over its length (`panCurve`, see
 * DEFAULT_PAN_CURVE), which way round the yaw turns (`panDirection`: left
 * or right; the short way when absent) and what it adds to its path on the way
 * (`panMoves`, see MOVE_REACH).
 *
 * Between two cameras of a different picture (projection, pannini zoom or shape) a pan bends one picture into the other
 * as it turns (`bend`). Between a flat camera and a little planet it is a cut unless the entry asks for `planet`
 * (`panKind`): it moves in the planet projection, tilting and widening, with only a short fade at the flat end.
 * `transitionKinds` says which a switch allows.
 *
 * Instead of a pan an entry may have an `effect` ({ kind, before, after }, see EFFECTS): over any two cameras, alike or
 * not, neither turns, and the picture goes from one to the other from `before` seconds before the cut to `after` after it.
 *
 * A switch right after a skip joins two moments of the footage, so nothing can turn from one to the other: a pan or a
 * planet there is a cut, an `effect` joins the two shots.
 *
 * A bar's shot (from its cut, or the end of the transition into it, to where the transition out of it starts) may move
 * its camera with `shotMoves` (curves as `panMoves`, over the whole shot, see shotOf); its ends are free but where a
 * transition joins it, which goes on from its camera.
 *
 * An entry may carry its own camera settings, `view`: any of `yaw`, `pitch`, `roll`, `fov`, `projection`, `bulge`. They
 * replace the footage's layout for that camera from that entry on, until the next entry; what `view` leaves out is
 * the layout's. So the same camera cut to twice can be aimed, zoomed and shaped differently each time.
 *
 * Flat footage (mode `flat`) never uses v360. It is one camera, the whole
 * frame, edit list exactly [{t: 0, camera: 1}]: the render scales the frame
 * to fit inside the output and pads the rest black. No crop, no pan.
 *
 * Each camera may also carry a roll and a field of view (the lens editor's
 * `rolls` and `fovs`, default 0° and 100°) and a projection (`projections`:
 * flat, fisheye, planet or pannini, default flat; v360 cannot change its output
 * while it runs, so a pan between cameras of different projections, or between
 * two pannini cameras of different fov, is a cut at the edit time instead). A
 * camera may also bow its sides (`bulges`, see bulgeWarp in formats.js): its
 * v360 draws a larger view and remap warps it into the frame. That warp is
 * fixed for the whole ffmpeg, so a pan between two different shapes is a cut
 * too. A hold is one static v360 with
 * them. A pan interpolates yaw, pitch, roll and fov on the same ease, and its
 * length counts all four (the 4-D distance in degrees, so two cameras that
 * only differ in roll or zoom still get a real pan, not a cut).
 *
 * On a 360 source, holds are one static v360. A pan whose pitch, roll and fov stay put is a horizontal
 * spin of the equirect: the scroll filter shifts each frame (same ease as
 * the old per-frame yaw) and one v360 with a fixed yaw builds its remap
 * once. A pan that also changes pitch is one v360 per chunk: the same
 * scroll carries the yaw, and sendcmd sets pitch at each frame time with
 * `reset_rot=1`. Without that flag v360 zeros the other axis and multiplies
 * the rotation onto the previous quaternion, so the picture walks away from
 * the eased pose. A pan whose roll or fov changes takes the same route, with
 * roll, h_fov and v_fov sent on every frame too (v360 accepts all three as
 * runtime commands). Holds and pans are split into chunks so those encodes run
 * together.
 *
 * Segments are concatenated video-only via the concat demuxer, same as
 * `reframe360`. That's deliberate: concatenating segments that *each already
 * carry their own audio* (`-c copy` stream-copy of both video+audio packets
 * together) reproducibly corrupts timestamps at every segment boundary —
 * confirmed with ffprobe: a clean, evenly-spaced frame sequence right up to
 * a boundary, then a ~1-2s presentation-timestamp jump at the first frame of
 * the next segment, every time, regardless of thread settings. `reframe360`
 * never hit this because its segments are video-only (`-an`) to begin with.
 * Since an EDL's segments are contiguous and never reordered — unlike
 * `reframe360`'s random-angle segments — audio never needs to be cut at all:
 * concatenate video-only (the proven-reliable path). The AAC encode of the
 * whole source starts with the chunks, and the join stream-copies both.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { run, runPiped, FFMPEG, probe } from './encoder.js';
import { gpuArgs, gpuFfmpeg, gpuParallel } from './gpuRender.js';
import { Worker } from 'node:worker_threads';
import { parseGrid, gridAims, isRearAim } from './matrix.js';
import { assertOverlayAvailable, withOverlay, filterPath } from './overlayFilter.js';
import {
  projectedFieldOfView, projectionOf, projectionStage, outputSize, FORMATS, FOV_DEFAULT, FOV_RANGES, bulgeOf,
  bulgeReach, hasBulge, sameBulge, strengthOf, frameBase, frameVector, fieldOfView, bulgeWarp, zoomedFov, BULGE_SUPERSAMPLE,
} from './formats.js';
import { checkSpec, effectSpec, ffmpegColor, parse as parseFormula, sanitizeSpec, toFfmpeg } from './transitionSpec.js';
import { viewAngles } from './stabilize.js';
import { assertFlatEdl, flatFitFilter } from './flatCameras.js';
import {
  stoppedError, seekTimestamp, seekOriginSec, rateArg, x264Args,
  isRenderOom, withOomRetry, retryChunk, videoTiming, audioOffsetSec, audioExtractArgs,
  concatFaststartArgs, ffmpegRssBytes, startDiskWatch, assertOutputVideo,
  runPass as runChunkPass,
} from './ffmpegTools.js';

export { isRenderOom };

const WATERMARK = fileURLToPath(new URL('../lib/watermark.png', import.meta.url));

/** `D360_RENDER_CRF` overrides the final-render CRF. Unset stays 18. */
export function finalCrf(raw) {
  if (raw == null || raw === '') return 18;
  const crf = Number(raw);
  if (!Number.isFinite(crf)) throw new Error(`D360_RENDER_CRF must be a number, got ${JSON.stringify(raw)}`);
  return crf;
}

/**
 * Pan easing: speed ramps up over the first PAN_RAMP of the pan, holds
 * steady, and ramps down over the last PAN_RAMP. A cubic ease-in-out peaked
 * at 3x the average speed mid-pan, which read as a whip in the middle; this
 * peaks at 1 / (1 - PAN_RAMP) — about 1.4x — and the pan still takes the
 * same total time.
 */
const PAN_RAMP = 0.3;
const easeInOut = (x) => {
  const peak = 1 / (1 - PAN_RAMP);
  if (x < PAN_RAMP) return (peak * x * x) / (2 * PAN_RAMP);
  if (x > 1 - PAN_RAMP) return 1 - (peak * (1 - x) * (1 - x)) / (2 * PAN_RAMP);
  return peak * (x - PAN_RAMP / 2);
};
const normalizeAngle = (deg) => (((deg + 180) % 360 + 360) % 360) - 180;

/**
 * A pan's speed over its length: points `[{at, level, slope?}]`, `at` from 0
 * to 1, `level` 0..100, the speed relative to the peak. A point with a `slope`
 * (levels per whole length) has a handle: the curve passes through it at that
 * slope and bends smoothly to the next point (a cubic Hermite, each end with
 * its own handle, or the straight line's slope where it has none); between two
 * points without handles it is the straight line. The default is the ramp
 * `easeInOut` is made from (mean level 70), so a pan without a curve moves
 * and lasts as it always did; a pan with one lasts 70 / mean(curve) as long.
 * The web editor draws and times a curve with the same table (curveTable).
 */
export const DEFAULT_PAN_CURVE = [{ at: 0, level: 0 }, { at: 0.3, level: 100 }, { at: 0.7, level: 100 }, { at: 1, level: 0 }];
const DEFAULT_PAN_MEAN = 70;
const PAN_CURVE_POINTS = [2, 12];
const PAN_CURVE_MIN_MEAN = 5;

/** The steepest a handle may be, in levels per whole length. */
export const PAN_SLOPE_MAX = 2000;
/** How many straight pieces one bent stretch of a curve is measured in. */
const CURVE_STEPS = 32;

/** The level of the stretch from point `a` to point `b` at `t` (0..1 of it): straight, or bent by their handles. */
function stretchLevel(a, b, t) {
  const width = b.at - a.at;
  const line = width > 0 ? (b.level - a.level) / width : 0;
  const ma = Number.isFinite(a.slope) ? a.slope : line;
  const mb = Number.isFinite(b.slope) ? b.slope : line;
  const t2 = t * t;
  const t3 = t2 * t;
  const level = (2 * t3 - 3 * t2 + 1) * a.level + (t3 - 2 * t2 + t) * width * ma + (-2 * t3 + 3 * t2) * b.level + (t3 - t2) * width * mb;
  return Math.min(100, Math.max(0, level));
}

const tableCache = new WeakMap();

/**
 * The curve as straight pieces: `xs` and `levels` of their ends and `sums`, the area under it up to each. A stretch
 * between two points without handles is one piece (exact); a bent one is CURVE_STEPS pieces.
 */
export function curveTable(curve) {
  let table = tableCache.get(curve);
  if (table) return table;
  const xs = [curve[0].at];
  const levels = [curve[0].level];
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1];
    const b = curve[i];
    const bent = (Number.isFinite(a.slope) || Number.isFinite(b.slope)) && b.at > a.at;
    const steps = bent ? CURVE_STEPS : 1;
    for (let k = 1; k <= steps; k++) {
      xs.push(k === steps ? b.at : a.at + ((b.at - a.at) * k) / steps);
      levels.push(k === steps ? b.level : stretchLevel(a, b, k / steps));
    }
  }
  const sums = [0];
  for (let j = 1; j < xs.length; j++) sums.push(sums[j - 1] + ((levels[j] + levels[j - 1]) / 2) * (xs[j] - xs[j - 1]));
  table = { xs, levels, sums };
  tableCache.set(curve, table);
  return table;
}

/** The area under the speed `curve` over 0..1: its mean level. */
export function panCurveMean(curve) {
  return curveTable(curve).sums.at(-1);
}

/** `raw` as a usable curve (numbers kept, a handle's slope held to ±PAN_SLOPE_MAX), or null when it is not one: 2 to 12 points in order from 0 to 1, levels 0..100, mean level at least 5. */
export function sanitizePanCurve(raw) {
  const curve = curvePoints(raw);
  return curve && panCurveMean(curve) >= PAN_CURVE_MIN_MEAN ? curve : null;
}

/** `raw` as a curve's points (see sanitizePanCurve, whatever its mean), or null. */
function curvePoints(raw, max = PAN_CURVE_POINTS[1]) {
  if (!Array.isArray(raw) || raw.length < PAN_CURVE_POINTS[0] || raw.length > max) return null;
  const curve = raw.map((point) => {
    const slope = Number(point?.slope);
    return {
      at: Number(point?.at),
      level: Number(point?.level),
      ...(point?.slope != null && Number.isFinite(slope) ? { slope: Math.min(PAN_SLOPE_MAX, Math.max(-PAN_SLOPE_MAX, slope)) } : {}),
      // Locked in the editor: the point keeps its value while the points beside it are moved.
      ...(point?.lock === true ? { lock: true } : {}),
    };
  });
  if (!curve.every((point) => Number.isFinite(point.at) && Number.isFinite(point.level) && point.level >= 0 && point.level <= 100)) return null;
  if (curve[0].at !== 0 || curve.at(-1).at !== 1) return null;
  if (curve.some((point, i) => i > 0 && point.at < curve[i - 1].at)) return null;
  return curve;
}

/**
 * A pan's own moves (`panMoves`: {yaw?, pitch?, roll?, zoom?}): per channel a curve over the pan's length of how much it
 * adds to the pan's path there. Its points are a speed curve's (levels 0..100), where 50 adds nothing, 100 the channel's
 * MOVE_REACH and 0 as much the other way (degrees; `zoom` in doublings). Both ends stay on 50, so the pan still starts
 * and ends exactly on its cameras. The web editor's plan.js is the same.
 */
export const MOVE_REACH = { yaw: 360, pitch: 180, roll: 360, zoom: 1 };
export const MOVE_CHANNELS = Object.keys(MOVE_REACH);
const MOVE_REST = 50;
/**
 * A tracked shot's moves (`reach: 'wide'`, a tracker's path): pan all the way round, tilt from any camera to either pole
 * (held at ±90), zoom three doublings either way (held to the lens), with up to TRACK_POINTS_MAX points a curve.
 */
export const MOVE_REACH_WIDE = { yaw: 360, pitch: 180, roll: 360, zoom: 3 };
export const TRACK_POINTS_MAX = 64;
/** The reach of `moves`: the wide one for a tracked shot's. */
export const reachOf = (moves) => (moves?.reach === 'wide' ? MOVE_REACH_WIDE : MOVE_REACH);

/** `raw` as a pan's moves, or null when it has none. A curve that does not start and end on 50, or never leaves it, is dropped; `free` ('start', 'end' or 'both') is an end that may be anywhere. */
export function sanitizePanMoves(raw, free = null, wide = false) {
  const moves = {};
  for (const channel of MOVE_CHANNELS) {
    const curve = curvePoints(raw?.[channel], wide ? TRACK_POINTS_MAX : undefined);
    const freeStart = free === 'start' || free === 'both';
    const freeEnd = free === 'end' || free === 'both';
    if (!curve || (!freeStart && curve[0].level !== MOVE_REST) || (!freeEnd && curve.at(-1).level !== MOVE_REST)) continue;
    if (curve.some((p) => p.level !== MOVE_REST || p.slope || p.lock)) moves[channel] = curve;
  }
  if (!Object.keys(moves).length) return null;
  return wide ? { ...moves, reach: 'wide' } : moves;
}

/** `raw` as a shot's moves (both ends may be anywhere; a tracked shot's wide), or null when it has none. */
export const sanitizeShotMoves = (raw) => sanitizePanMoves(raw, 'both', raw?.reach === 'wide');
/** Whether `moves` move any channel (`reach` is not one). */
const anyMove = (moves) => MOVE_CHANNELS.some((channel) => moves?.[channel]);

/**
 * The classic effects that join two cameras: the new one's picture fades in over the old one's, through black, or wipes
 * over it from the left. Each is a transition spec (transitionSpec.js PRESETS); an effect of kind `custom` carries its own.
 */
export const EFFECTS = ['blend', 'black', 'wipe'];
export const CUSTOM_EFFECT = 'custom';

/** The specs that passed checkSpec, by their text: an edit list is read often. */
const checked = new Map();
function usableSpec(raw) {
  const spec = sanitizeSpec(raw);
  if (!spec) return null;
  const key = JSON.stringify(spec);
  if (!checked.has(key)) {
    if (checked.size > 500) checked.clear();
    checked.set(key, checkSpec(spec).ok);
  }
  return checked.get(key) ? spec : null;
}

/** `raw` as an effect: how many seconds it reaches before and after its cut (and, for a custom one, its spec and name), or null. */
export function sanitizeEffect(raw) {
  const [before, after] = [Number(raw?.before), Number(raw?.after)];
  const custom = raw?.kind === CUSTOM_EFFECT;
  if (!(EFFECTS.includes(raw?.kind) || custom) || ![before, after].every((n) => Number.isFinite(n) && n >= 0) || !(before + after > 0)) return null;
  if (!custom) return { kind: raw.kind, before, after };
  const spec = usableSpec(raw.spec);
  if (!spec) return null;
  const name = typeof raw.name === 'string' ? raw.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60) : '';
  return { kind: CUSTOM_EFFECT, before, after, spec, ...(name ? { name } : {}) };
}

/** The level of `curve` at `x` (0..1). */
function levelAt(curve, x) {
  const { xs, levels } = curveTable(curve);
  let j = 1;
  x = Math.min(1, Math.max(0, x));
  while (j < xs.length - 1 && xs[j] <= x) j++;
  const width = xs[j] - xs[j - 1];
  return width > 0 ? levels[j - 1] + ((levels[j] - levels[j - 1]) * (x - xs[j - 1])) / width : levels[j];
}

/** What a pan's `moves` add to `channel` at `x` (0..1) of its length. */
export function moveAt(moves, channel, x) {
  const curve = moves?.[channel];
  if (!curve) return 0;
  return ((levelAt(curve, x) - MOVE_REST) / MOVE_REST) * reachOf(moves)[channel];
}

/**
 * A shot's speed ramp (`shotSpeed`): a curve over the shot of how fast its video plays. Level 50 is real time, every
 * SPEED_DOUBLING levels above it twice as fast and below it half as fast: 0 is a quarter of the speed, 100 four times it.
 * The sound follows the speed. The web editor's plan.js is the same.
 */
export const SPEED_REST = 50;
export const SPEED_DOUBLING = 25;

/** `raw` as a speed ramp, or null when it has none (any curve that never leaves 50). */
export function sanitizeShotSpeed(raw) {
  const curve = curvePoints(raw);
  return curve && curve.some((p) => p.level !== SPEED_REST || p.slope || p.lock) ? curve : null;
}

/** How fast a speed ramp plays at `x` (0..1) of its shot: 1 is real time. */
export function speedAt(curve, x) {
  return curve ? 2 ** ((levelAt(curve, x) - SPEED_REST) / SPEED_DOUBLING) : 1;
}

/** A ramp is measured in pieces this many source frames long; inside one the speed is even. */
export const RAMP_STEP = 8;

/**
 * Where a ramped shot of `frames` source frames is in the output: `at(u)` the output frames before its source frame `u`
 * (fractional, straight between the pieces' ends), `back(k)` the source frame (fractional) shown `k` output frames in.
 */
export function rampTable(curve, frames) {
  const knots = [0];
  for (let u = 0; u < frames; u += RAMP_STEP) {
    const width = Math.min(RAMP_STEP, frames - u);
    knots.push(knots.at(-1) + width / speedAt(curve, (u + width / 2) / frames));
  }
  const piece = (u) => Math.min(knots.length - 2, Math.max(0, Math.floor(u / RAMP_STEP)));
  const widthOf = (m) => Math.min(RAMP_STEP, frames - m * RAMP_STEP);
  const at = (u) => {
    const m = piece(u);
    return knots[m] + ((knots[m + 1] - knots[m]) * (u - m * RAMP_STEP)) / widthOf(m);
  };
  const back = (k) => {
    let m = 0;
    while (m < knots.length - 2 && knots[m + 1] <= k) m++;
    return m * RAMP_STEP + ((k - knots[m]) * widthOf(m)) / (knots[m + 1] - knots[m]);
  };
  return { knots, at, back, widthOf };
}

/** 'left' or 'right' as given, else null (the short way). */
export function sanitizePanDirection(raw) {
  return raw === 'left' || raw === 'right' ? raw : null;
}

/** The transitions a switch between two different pictures can ask for (`panKind`). */
export const PAN_KINDS = ['planet'];
/** Part of a planet transition (at its flat end) that fades between the flat and the planet picture. */
export const PLANET_FADE = 0.25;

/** 'planet' as given, else null (a plain pan). */
export function sanitizePanKind(raw) {
  return PAN_KINDS.includes(raw) ? raw : null;
}

/**
 * The same picture: same projection, the same shape, and the same zoom where the zoom is fixed while v360 runs: pannini
 * (it has none at run time) and a wide projection bent by a strength (its warp is built for one zoom).
 */
export function samePicture(a, b) {
  return a.projection === b.projection && (!fixedZoom(a) || a.fov === b.fov) && sameBulge(a.bulge, b.bulge);
}

/** A picture whose zoom cannot move while v360 runs: pannini, or a wide projection bent by a strength. */
export function fixedZoom(pic) {
  const kind = projectionOf(pic.projection);
  return kind === 'pannini' || (kind !== 'flat' && strengthOf(pic.bulge) !== 0);
}

/**
 * How a switch from pose `a` to pose `b` (each {projection, fov, bulge}) can move: ['planet'] between a flat camera and a
 * little planet, else ['pan'] (between two different pictures a pan that bends one into the other, see panKindOf).
 */
export function transitionKinds(a, b) {
  if (samePicture(a, b)) return ['pan'];
  const pair = [projectionOf(a.projection), projectionOf(b.projection)].sort().join('-');
  return pair === 'flat-planet' ? ['planet'] : ['pan'];
}

/**
 * The transition a pan from pose `a` to pose `b` makes: null for a plain pan (the same picture), the `asked` panKind
 * where the switch allows it, 'bend' (one picture bent into the other as it turns) where a pan is allowed, else 'cut'.
 */
export function panKindOf(a, b, asked) {
  if (samePicture(a, b)) return null;
  const kinds = transitionKinds(a, b);
  const kind = sanitizePanKind(asked);
  if (kind && kinds.includes(kind)) return kind;
  return kinds.includes('pan') ? 'bend' : 'cut';
}

/** The fewest degrees a transition between two pictures counts as, so it lasts even between cameras aimed the same way. */
export const TRANSITION_MIN = 45;

/** 0 to 1 with no corner at either end, so a fade starts and stops without a jolt. */
const smooth = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

/**
 * How much of the new picture a transition shows at progress `p` (0..1 on the pan's ease): planet
 * fades in its flat part, softly at both ends (the web editor's plan.js transitionWeight).
 */
export function transitionWeight(kind, fromProjection, p) {
  if (kind !== 'planet') return p;
  return smooth(projectionOf(fromProjection) === 'planet' ? (p - (1 - PLANET_FADE)) / PLANET_FADE : p / PLANET_FADE);
}

const RAD = Math.PI / 180;
/** v360's pannini square reaches this far (sine of longitude) at its edge (formats.js). */
const PANNINI_EDGE = Math.sin(84 * RAD);
const clamp1 = (x) => Math.min(1, Math.max(-1, x));

/** How far out from the middle (in frame units, 1 is half the frame) a transition's two pictures are matched. */
export const MATCH_AT = 0.1;

/** The angle (radians) off the middle that a camera's picture shows MATCH_AT out across (axis 0) or up (axis 1), at frame zoom `z`. */
function matchAngle(pic, base, axis, z) {
  const d = frameVector(pic.projection, axis ? 0 : MATCH_AT * z, axis ? MATCH_AT * z : 0, base, pic.fov, strengthOf(pic.bulge));
  return Math.acos(clamp1(d[2]));
}

/** The frame zoom at which a camera's picture shows `angle` MATCH_AT out along `axis` (the angle grows with the zoom). */
function zoomForAngle(pic, base, axis, angle) {
  let lo = Math.log(1 / 64);
  let hi = Math.log(64);
  for (let n = 0; n < 48; n++) {
    const mid = (lo + hi) / 2;
    if (matchAngle(pic, base, axis, Math.exp(mid)) < angle) lo = mid;
    else hi = mid;
  }
  return Math.exp((lo + hi) / 2);
}

/**
 * The two pictures of a transition `p` of the way (on the pan's ease), as the web editor's lens.js transitionLayers
 * draws them: each at its own camera's zoom with a frame `zoom` ([across, up]) so both show the same thing MATCH_AT
 * out from the middle, across and up; that angle goes evenly (in log) from the first camera's to the second's. At p 0
 * the first is exactly its camera, at p 1 the second. `pose` is the first picture ({projection, fov, bulge}) with the
 * second in `mix` ({projection, fov, bulge, p}); `base` is the frame's frameBase.
 */
export function transitionLayers(pose, base) {
  const { mix, ...under } = pose;
  const p = mix.p;
  const zooms = [0, 1].map((axis) => {
    const a = matchAngle(under, base, axis, 1);
    const b = matchAngle(mix, base, axis, 1);
    const angle = Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * p);
    return [p <= 0 ? 1 : zoomForAngle(under, base, axis, angle), p >= 1 ? 1 : zoomForAngle(mix, base, axis, angle)];
  });
  return [{ ...under, zoom: [zooms[0][0], zooms[1][0]] }, { ...mix, zoom: [zooms[0][1], zooms[1][1]] }];
}

/**
 * How far along the yaw (and everything else) a pan is at `x` of its length:
 * the area under the speed curve up to x over its whole area. Without a curve
 * that is `easeInOut`.
 */
export function panProgress(curve, x) {
  if (!curve) return easeInOut(x);
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const { xs, levels, sums } = curveTable(curve);
  let j = 1;
  while (j < xs.length - 1 && xs[j] <= x) j++;
  const width = xs[j] - xs[j - 1];
  const d = x - xs[j - 1];
  const slope = width > 0 ? (levels[j] - levels[j - 1]) / width : 0;
  return (sums[j - 1] + levels[j - 1] * d + (slope * d * d) / 2) / sums.at(-1);
}

/**
 * The yaw change of a pan in degrees: the short way, or forced to the left
 * (negative) or right (positive). Two different yaws turn a full 360° when
 * they only differ by the wrap and a side is forced.
 */
export function panYawDelta(fromYaw, toYaw, direction = null) {
  const delta = normalizeAngle(toYaw - fromYaw);
  if (direction === 'left') return delta > 0 ? delta - 360 : (delta === 0 && fromYaw !== toYaw ? -360 : delta);
  if (direction === 'right') return delta < 0 ? delta + 360 : (delta === 0 && fromYaw !== toYaw ? 360 : delta);
  return delta;
}

/** Shortest-path angular distance between two yaws, in degrees (0-180). */
function angularDistance(a, b) {
  return Math.abs(normalizeAngle(b - a));
}

const MB = 1024 * 1024;
const GI = 1024 * MB;
/** Left for node, the page cache, and ffmpeg's own allocations past the estimate. */
const MEM_HEADROOM = Math.round(1.5 * GI);
/** One per-frame v360 (seek + decode one frame + project + PNG). */
const LIGHT_DEFAULT = Math.round(0.8 * GI);
/**
 * Peak RSS of one hold or yaw-pan ffmpeg, measured on a 5760×2880 source
 * with libx264 medium, 2 threads, and a lookahead of 20. Rows are
 * [output pixels, KiB]. 10-bit sources sit higher because the decoder does.
 * A 1.5× margin on top of the 720p 10-bit row (449 MiB) is what leaves 16
 * of them inside a 32 GB container after the 1.5 GB headroom.
 */
const HEAVY_MARGIN = 1.5;
const HEAVY_RSS_KIB = {
  narrow: [
    [1280 * 720, 360136],
    [1920 * 1080, 547632],
    [3840 * 2160, 1481356],
  ],
  wide: [
    [1280 * 720, 460072],
    [1920 * 1080, 650724],
    [3840 * 2160, 1599884],
  ],
};
/**
 * Peak RSS of one pitch-pan ffmpeg (v360 with sendcmd, libx264 medium,
 * 2 threads, lookahead 20). Measured on a 3840×1920 source.
 * Rows are [output pixels, KiB]. 10-bit sources sit higher because the
 * decoder does. A larger source is scaled by the pixel ratio.
 */
const PITCH_SOURCE_PIXELS = 3840 * 1920;
const PITCH_RSS_KIB = {
  narrow: [
    [480 * 270, 138972],
    [1280 * 720, 263224],
    [1920 * 1080, 449856],
  ],
  wide: [
    [480 * 270, 277216],
    [1280 * 720, 403808],
    [1920 * 1080, 593040],
  ],
};

/**
 * CPUs and memory this process may actually use. Inside a container,
 * os.cpus() and os.totalmem() report the whole host. The cgroup limits are
 * the real numbers (v2 first, then v1).
 */
export function containerLimits() {
  const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return null; } };
  let mem = Number(read('/sys/fs/cgroup/memory.max')) || Number(read('/sys/fs/cgroup/memory/memory.limit_in_bytes')) || os.totalmem();
  mem = Math.min(mem, os.totalmem());
  let cpus = os.availableParallelism?.() ?? os.cpus().length;
  const v2 = read('/sys/fs/cgroup/cpu.max')?.split(' ');
  const quota = v2 ? Number(v2[0]) : Number(read('/sys/fs/cgroup/cpu/cpu.cfs_quota_us'));
  const period = v2 ? Number(v2[1]) : Number(read('/sys/fs/cgroup/cpu/cpu.cfs_period_us'));
  if (quota > 0 && period > 0) cpus = Math.min(cpus, Math.max(1, Math.floor(quota / period)));
  return { cpus, mem };
}

function envMb(name, env) {
  const raw = env?.[name];
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number of megabytes, got ${JSON.stringify(raw)}`);
  return Math.round(n * MB);
}

function envCount(name, env) {
  const raw = env?.[name];
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  return n;
}

function widePixels(pixFmt) {
  return /10|12|16/.test(String(pixFmt || ''));
}

/** Linear between the measured sizes; the same slope outside that range. */
function sampleRssKib(pixels, table) {
  for (const [px, kib] of table) {
    if (px === pixels) return kib;
  }
  const slope = (x0, y0, x1, y1) => (y1 - y0) / (x1 - x0);
  if (pixels <= table[0][0]) {
    const m = slope(table[0][0], table[0][1], table[1][0], table[1][1]);
    return table[0][1] + m * (pixels - table[0][0]);
  }
  for (let i = 1; i < table.length; i++) {
    if (pixels <= table[i][0]) {
      const m = slope(table[i - 1][0], table[i - 1][1], table[i][0], table[i][1]);
      return table[i - 1][1] + m * (pixels - table[i - 1][0]);
    }
  }
  const last = table.length - 1;
  const m = slope(table[last - 1][0], table[last - 1][1], table[last][0], table[last][1]);
  return table[last][1] + m * (pixels - table[last][0]);
}

function rssBytes(kib) {
  return Math.round(kib * 1024 * HEAVY_MARGIN);
}

/**
 * One output encode (hold, yaw pan, or the x264 pass after a pitch pan),
 * from the output frame size. `D360_MEM_HEAVY_MB` replaces the measurement.
 */
export function heavyEncodeBytes(width, height, pixFmt, env = process.env, sourcePixels = 0) {
  const override = envMb('D360_MEM_HEAVY_MB', env);
  if (override != null) return override;
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const table = widePixels(pixFmt) ? HEAVY_RSS_KIB.wide : HEAVY_RSS_KIB.narrow;
  let bytes = w < 2 || h < 2
    ? rssBytes(table[table.length - 1][1])
    : rssBytes(sampleRssKib(w * h, table));
  // Measured on a 5760×2880 source. An 8K decode is larger by the pixel ratio.
  const ref = 5760 * 2880;
  const src = Number(sourcePixels) || 0;
  if (src > ref) bytes = Math.round(bytes * (src / ref));
  return bytes;
}

/**
 * One pitch-pan ffmpeg, from the output frame size. `D360_MEM_PITCH_MB`
 * replaces the measurement. Sources larger than the measured 3840×1920
 * are scaled up so the reservation stays above the real RSS.
 */
export function pitchPanBytes(width, height, pixFmt, env = process.env, sourcePixels = 0) {
  const override = envMb('D360_MEM_PITCH_MB', env);
  if (override != null) return override;
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const table = widePixels(pixFmt) ? PITCH_RSS_KIB.wide : PITCH_RSS_KIB.narrow;
  let bytes = w < 2 || h < 2
    ? rssBytes(table[table.length - 1][1])
    : rssBytes(sampleRssKib(w * h, table));
  const src = Number(sourcePixels) || 0;
  if (src > PITCH_SOURCE_PIXELS) bytes = Math.round(bytes * (src / PITCH_SOURCE_PIXELS));
  return bytes;
}

/**
 * Live RSS is close to the budget. Another ffmpeg has to wait until one
 * exits. 10% of the budget is the gap that still counts as approaching it.
 */
export function rssBlocksLaunch(rss, budget) {
  if (!(rss > 0) || !(budget > 0)) return false;
  return rss >= budget * 0.9;
}

/** Per-frame v360 call, in bytes. */
export function lightEncodeBytes(env = process.env) {
  const override = envMb('D360_MEM_LIGHT_MB', env);
  if (override != null) return override;
  return LIGHT_DEFAULT;
}

function concurrentSlots(budget, cost, cap) {
  const fit = cost > 0 ? Math.floor(budget / cost) : 1;
  let n = Math.max(1, fit);
  if (cap != null) n = Math.min(n, cap);
  return Math.max(1, n);
}

/**
 * Memory budget for one render. `D360_MEM_BUDGET_MB`, `D360_MEM_HEAVY_MB`,
 * `D360_MEM_LIGHT_MB`, and `D360_MAX_PARALLEL` replace the computed numbers.
 * `maxParallel` is a hard cap when the env var is unset.
 */
export function ffmpegMemoryPlan({ cpus = 1, mem = 0, width, height, pixFmt, env = process.env, maxParallel = null, sourcePixels = 0 } = {}) {
  const budgetOverride = envMb('D360_MEM_BUDGET_MB', env);
  const budget = budgetOverride != null ? budgetOverride : Math.max(MB, mem - MEM_HEADROOM);
  const heavyOverride = envMb('D360_MEM_HEAVY_MB', env);
  const heavy = heavyEncodeBytes(width, height, pixFmt, env, sourcePixels);
  const pitch = pitchPanBytes(width, height, pixFmt, env, sourcePixels);
  const light = lightEncodeBytes(env);
  const heavyDetail = heavyOverride != null
    ? 'D360_MEM_HEAVY_MB'
    : `${width || 0}x${height || 0} ${pixFmt || 'yuv420p'}, ${HEAVY_MARGIN}× measured RSS`;
  const fromEnv = envCount('D360_MAX_PARALLEL', env);
  const fromArg = Number.isInteger(maxParallel) && maxParallel > 0 ? maxParallel : null;
  const cap = fromEnv ?? fromArg;
  // The per-frame pan pool used to take every light slot that fit in RAM, so
  // an 8-core box and a 16-core box with the same memory both peaked at the
  // same process count. The cap is the core count unless D360_MAX_PARALLEL
  // (or the caller) asks for fewer.
  const cpuCap = Math.max(1, Math.floor(Number(cpus)) || 1);
  const processCap = cap != null ? Math.min(cap, cpuCap) : cpuCap;
  const heavySlots = concurrentSlots(budget, heavy, processCap);
  const lightSlots = concurrentSlots(budget, light, processCap);
  const heavyThreads = Math.max(2, Math.floor(cpus / heavySlots));
  return {
    cpus, mem, budget, heavy, heavyDetail, pitch, light, maxParallel: cap, processCap, heavySlots, lightSlots, heavyThreads,
  };
}

/** Threads for a heavy ffmpeg when at most `slots` of them run at once. */
export function heavyThreadCount(cpus, slots) {
  return Math.max(2, Math.floor((cpus || 1) / Math.max(1, slots)));
}

export function freeDiskBytes(dir) {
  const stat = fs.statfsSync(dir);
  return Number(stat.bavail) * Number(stat.bsize);
}

/**
 * Run `fn(i)` for i in [0, count) in batches of `pool` concurrent calls.
 * The shared limiter is what actually keeps memory inside the budget; the
 * batch only caps how many calls sit in that queue.
 */
async function runPooled(count, pool, fn) {
  const width = Math.max(1, pool || 1);
  for (let i = 0; i < count; i += width) {
    const batch = [];
    for (let k = 0; k < width && i + k < count; k++) batch.push(fn(i + k));
    // Wait for the whole batch. Promise.all would leave the other ffmpeg
    // running after the first failure, and those writes still need the temp dir.
    const settled = await Promise.allSettled(batch);
    const failure = settled.find((r) => r.status === 'rejected' && r.reason?.name !== 'AbortError')
      || settled.find((r) => r.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

/**
 * Shared ffmpeg gate. Each call reserves `costs.heavy` or `costs.light`
 * bytes and starts only when that fits in the remaining budget. The first
 * process always starts, even if its cost is larger than the budget, so a
 * single oversized encode cannot deadlock the queue. `maxParallel` is an
 * optional hard cap on the number of processes.
 */
export function createFfmpegLimiter({ budget, costs, maxParallel = null, signal, exec, measureRss } = {}) {
  const start = exec || ((args) => runFfmpeg(args, { signal }));
  const readRss = measureRss || (() => 0);
  let used = 0;
  let active = 0;
  let peak = 0;
  const waiters = [];

  function fits(cost) {
    if (active === 0) return true;
    if (maxParallel != null && active >= maxParallel) return false;
    if (rssBlocksLaunch(readRss(), budget)) return false;
    return used + cost <= budget;
  }

  function grant(cost) {
    used += cost;
    active += 1;
    if (active > peak) peak = active;
  }

  function pump() {
    let i = 0;
    while (i < waiters.length) {
      const waiter = waiters[i];
      if (!fits(waiter.cost)) { i += 1; continue; }
      waiters.splice(i, 1);
      signal?.removeEventListener('abort', waiter.onAbort);
      if (signal?.aborted) {
        waiter.reject(stoppedError());
        continue;
      }
      grant(waiter.cost);
      waiter.resolve();
    }
  }

  function acquire(cost) {
    if (signal?.aborted) return Promise.reject(stoppedError());
    if (fits(cost)) {
      grant(cost);
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { cost, resolve, reject };
      const onAbort = () => {
        const idx = waiters.indexOf(waiter);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(stoppedError());
      };
      waiter.onAbort = onAbort;
      waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function release(cost) {
    used = Math.max(0, used - cost);
    active = Math.max(0, active - 1);
    pump();
  }

  return {
    run(args, weight = 'light') {
      const cost = costs[weight] ?? costs.light;
      return acquire(cost).then(() => start(args).finally(() => release(cost)));
    },
    peak() { return peak; },
    active() { return active; },
  };
}


/** Drop unusable keyframes and keep a strictly increasing `t`. Empty is allowed. */
export function sanitizeEdl(edl, cameraCount) {
  if (!Array.isArray(edl)) return [];
  const cleaned = [];
  for (const raw of edl) {
    const t = Number(raw?.t);
    const camera = Number(raw?.camera);
    if (!Number.isFinite(t) || t < 0) continue;
    if (!Number.isInteger(camera) || camera < 1) continue;
    if (cameraCount != null && camera > cameraCount) continue;
    const entry = { t, camera };
    const shotMoves = sanitizeShotMoves(raw?.shotMoves);
    if (shotMoves) entry.shotMoves = shotMoves;
    const shotSpeed = sanitizeShotSpeed(raw?.shotSpeed);
    if (shotSpeed) entry.shotSpeed = shotSpeed;
    const pan = Number(raw?.panSpeed);
    const effect = sanitizeEffect(raw?.effect);
    if (effect) entry.effect = effect;
    else if (Number.isFinite(pan) && pan > 0) {
      entry.panSpeed = pan;
      const curve = sanitizePanCurve(raw?.panCurve);
      if (curve) entry.panCurve = curve;
      const direction = sanitizePanDirection(raw?.panDirection);
      if (direction) entry.panDirection = direction;
      const moves = sanitizePanMoves(raw?.panMoves);
      if (moves) entry.panMoves = moves;
      const kind = sanitizePanKind(raw?.panKind);
      if (kind) entry.panKind = kind;
    }
    cleaned.push(entry);
  }
  cleaned.sort((a, b) => a.t - b.t);
  const out = [];
  for (const e of cleaned) {
    if (out.length && e.t <= out[out.length - 1].t) continue;
    out.push(e);
  }
  return out;
}

/** Cuts stored on the footage `aims` jsonb: `edls[format]`, or legacy `edl`. */
export function edlFromAims(aims, format, cameraCount) {
  const bag = aims && typeof aims === 'object' ? aims : {};
  const byFormat = bag.edls && typeof bag.edls === 'object' ? bag.edls[format] : null;
  return sanitizeEdl(byFormat ?? bag.edl, cameraCount);
}

/** `edl` must already be sorted by `t` — this also catches two entries at the
 * same instant, which planSegments would otherwise turn into a zero-duration
 * hold and silently drop rather than erroring on. */
function validateEdl(edl, cameraCount) {
  if (!Array.isArray(edl) || !edl.length) throw new Error('edl must be a non-empty array of {t, camera} keyframes');
  for (let i = 0; i < edl.length; i++) {
    const e = edl[i];
    if (typeof e.t !== 'number' || e.t < 0) throw new Error(`edl entry has a bad "t": ${JSON.stringify(e)}`);
    if (!Number.isInteger(e.camera) || e.camera < 1 || e.camera > cameraCount) {
      throw new Error(`edl entry references camera ${e.camera}, which is out of range (1-${cameraCount})`);
    }
    if (i > 0 && e.t <= edl[i - 1].t) {
      throw new Error(`edl entries must have strictly increasing "t" — ${edl[i - 1].t} then ${e.t}`);
    }
  }
}

/**
 * Expand a sorted EDL into a gapless list of {type: 'hold'|'pan', start, dur, ...}
 * segments spanning [0, duration).
 */
function aimDistance(yawA, pitchA, yawB, pitchB, rollA = 0, rollB = 0, fovA = FOV_DEFAULT, fovB = FOV_DEFAULT, direction = null) {
  return Math.hypot(Math.abs(panYawDelta(yawA, yawB, direction)), pitchB - pitchA, angularDistance(rollA, rollB), fovB - fovA);
}

/**
 * The skip right before a cut at `t`, given the kept `ranges` ({ start, end } in source seconds; null: all of it), or
 * null when the moment just before `t` is kept: `before` is the kept range the output shows up to the skip, `after` the
 * one it goes on with (null: none).
 */
export function skipBefore(t, ranges) {
  if (!Array.isArray(ranges) || !ranges.length) return null;
  const eps = 1e-3;
  if (ranges.some((r) => r.start < t - eps && r.end >= t - eps)) return null;
  const before = ranges.filter((r) => r.end <= t + eps).sort((a, b) => b.end - a.end)[0] ?? null;
  const after = ranges.filter((r) => r.start >= t - eps).sort((a, b) => a.start - b.start)[0] ?? null;
  return { before, after };
}

/** The kept parts of [start, end] in `ranges` (null: all of it). */
export function keptPieces(start, end, ranges) {
  if (!Array.isArray(ranges) || !ranges.length) return end > start ? [{ start, end }] : [];
  return ranges.map((r) => ({ start: Math.max(start, r.start), end: Math.min(end, r.end) })).filter((p) => p.end - p.start > 1e-3).sort((a, b) => a.start - b.start);
}

/**
 * A bar's shot from `start` to `end` with what its `shotMoves` move (`pic` is its camera: a fixed zoom does not move):
 * { start, end, moves }, or null when nothing moves or it has no time. The web editor's shotOf.
 */
export function shotOf(raw, start, end, pic) {
  const shot = sanitizeShotMoves(raw);
  if (!shot || !(end - start > 1e-3)) return null;
  const { zoom, ...turns } = shot;
  const moves = { ...turns, ...(zoom && !fixedZoom(pic) ? { zoom } : {}) };
  return anyMove(moves) ? { start, end, moves } : null;
}

/**
 * The stretch of the effect into cut `entry`: it leaves the old shot at `join` and goes on in the new one at `resume` (the
 * cut, or both sides of the skip right before it), `before` seconds in the one and `after` in the other, as much as they
 * have: the old shot back to `floor`, the new one to its end (`next`: the cut after it). Null when there is none.
 */
export function effectAt(entry, floor, next, ranges) {
  const effect = sanitizeEffect(entry?.effect);
  if (!effect) return null;
  const skip = skipBefore(entry.t, ranges);
  if (skip && !(skip.before && skip.after)) return null;
  const join = skip ? skip.before.end : entry.t;
  const resume = skip ? skip.after.start : entry.t;
  const lo = Math.max(floor, skip ? skip.before.start : keptPieces(0, join, ranges).at(-1)?.start ?? 0);
  const hi = skip ? Math.min(next, skip.after.end) : keptPieces(resume, next, ranges)[0]?.end ?? next;
  if (join < lo - 1e-3 || hi < resume) return null;
  const before = Math.max(0, Math.min(effect.before, join - lo));
  const after = Math.max(0, Math.min(effect.after, hi - resume));
  return before + after > 1e-3 ? { kind: effect.kind, ...(effect.spec ? { spec: effect.spec } : {}), join, resume, before, after, skipped: Boolean(skip) } : null;
}

/**
 * `ranges` (the kept stretches, as the render keeps them) say which cuts come right after a skip. There a move is a cut.
 * An entry's `effect` (effectAt) is a hold of the old camera with a `fade` (side 'over') of the new one, playing too, over
 * it; right after a skip two holds, up to the skip ('out': the old camera plays, the other shot is its first frame) and
 * from its end ('in': the new camera plays, the other shot is the old one's last frame), so the output keeps its length
 * and its sound, and nothing skipped is shown. `x0` and `x1` say which part of the effect a hold is.
 * A bar's shot that moves (shotOf) is a pan from its camera to itself, `own` 'shot', over the whole shot. A shot with a
 * speed ramp (`shotSpeed`) carries it as `speed`.
 */
export function planSegments(edl, cameras, pitches, duration, flat = false, rolls = null, fovs = null, { withCameras = false, projections = null, bulges = null, ranges = null } = {}) {
  if (flat) {
    assertFlatEdl(edl);
    if (cameras.length !== 1) throw new Error(`flat render has ${cameras.length} cameras, expected 1`);
    return [{
      type: 'hold', start: 0, dur: duration, yaw: 0, pitch: 0, roll: 0, fov: FOV_DEFAULT, flat: true,
      ...(withCameras ? { camera: 1 } : {}),
    }];
  }
  const segments = [];
  let cursor = 0;
  const rollOf = (index) => (Number.isFinite(rolls?.[index]) ? rolls[index] : 0);
  const projectionAt = (index) => projectionOf(projections?.[index]);
  const fovOf = (index) => (Number.isFinite(fovs?.[index]) ? fovs[index] : FOV_RANGES[projectionAt(index)].default);
  const bulgeAt = (index) => bulgeOf(bulges?.[index]);
  // How an entry's camera is set: the footage's layout for it (every bar is its camera).
  const poseOf = (entry) => {
    const index = entry.camera - 1;
    return {
      index,
      yaw: cameras[index],
      pitch: pitches[index] ?? 0,
      roll: rollOf(index),
      fov: fovOf(index),
      projection: projectionAt(index),
      bulge: bulgeAt(index),
    };
  };
  const hold = (start, end, pose, fade = null) => {
    if (end - start <= 1e-9) return;
    segments.push({
      type: 'hold', start, dur: end - start, ...(fade ? { end } : {}), yaw: pose.yaw, pitch: pose.pitch, roll: pose.roll, fov: pose.fov, projection: pose.projection,
      ...(hasBulge(pose.bulge) ? { bulge: pose.bulge } : {}),
      ...(withCameras ? { camera: pose.index + 1 } : {}),
      ...(fade ? { fade } : {}),
    });
  };
  const move = (own, side, pose) => segments.push({
    type: 'pan', own: side, start: own.start, dur: own.end - own.start, fromYaw: pose.yaw, toYaw: pose.yaw, fromPitch: pose.pitch, toPitch: pose.pitch,
    fromRoll: pose.roll, toRoll: pose.roll, fromFov: pose.fov, toFov: pose.fov, projection: pose.projection,
    ...(hasBulge(pose.bulge) ? { bulge: pose.bulge } : {}),
    panMoves: own.moves,
    ...(withCameras ? { camera: pose.index + 1 } : {}),
  });
  const view = ({ yaw, pitch, roll, fov, projection, bulge }) => ({ yaw, pitch, roll, fov, projection, bulge: hasBulge(bulge) ? bulge : null });
  let cur = poseOf(edl[0]);
  for (let i = 1; i <= edl.length; i++) {
    const entry = edl[i]; // undefined on the final pass — that's the trailing hold to `duration`
    const nextT = entry ? entry.t : duration;
    const to = entry ? poseOf(entry) : null;
    const floor = cursor;
    // The bar's shot from the cursor to `end`: its camera, moved by its curves.
    const bar = (end) => {
      const shot = shotOf(edl[i - 1].shotMoves, cursor, end, cur);
      const speed = end - cursor > 1e-3 ? sanitizeShotSpeed(edl[i - 1].shotSpeed) : null;
      const count = segments.length;
      if (shot) move(shot, 'shot', cur);
      else hold(cursor, end, cur);
      if (speed && segments.length > count) segments.at(-1).speed = speed;
      cursor = end;
    };
    // v360's output cannot change while it runs, and pannini has no runtime zoom: those moves are cuts, unless the
    // entry asks for a transition this pair allows. The warp of a bowed frame is fixed too.
    const skip = entry ? skipBefore(entry.t, ranges) : null;
    const effect = entry ? effectAt(entry, floor, edl[i + 1]?.t ?? duration, ranges) : null;
    if (effect) {
      const { kind, spec, join, resume, before, after } = effect;
      const named = spec ? { kind, spec } : { kind };
      const part = before / (before + after);
      bar(join - before);
      if (effect.skipped) {
        hold(join - before, join, cur, { side: 'out', ...named, x0: 0, x1: part, at: resume, view: view(to) });
        hold(join, resume, cur);
        hold(resume, resume + after, to, { side: 'in', ...named, x0: part, x1: 1, at: join, view: view(cur) });
      } else {
        hold(join - before, resume + after, cur, { side: 'over', ...named, x0: 0, x1: 1, view: view(to) });
      }
      cursor = resume + after;
      cur = to;
      continue;
    }
    const motion = entry ? panKindOf(cur, to, entry.panKind) : null;
    const same = !motion;
    const kind = motion === 'cut' ? null : motion;
    const allowed = !skip && motion !== 'cut';
    const speed = allowed && !sanitizeEffect(entry?.effect) ? (entry?.panSpeed || 0) : 0;
    const panCurve = speed > 0 ? sanitizePanCurve(entry.panCurve) : null;
    const panDirection = speed > 0 ? sanitizePanDirection(entry.panDirection) : null;
    // A transition to another picture takes time even where the two cameras aim the same way (TRANSITION_MIN).
    const distance = speed > 0 ? aimDistance(cur.yaw, cur.pitch, to.yaw, to.pitch, cur.roll, to.roll, cur.fov, to.fov, panDirection) : 0;
    const apart = speed > 0 && !same ? Math.max(distance, TRANSITION_MIN) : distance;
    // A curve dragged lower is a slower pan, so a longer one; the default curve is 70 / 70 = exactly 1.
    const desiredPan = (apart / (speed || 1)) * (panCurve ? DEFAULT_PAN_MEAN / panCurveMean(panCurve) : 1);
    // A pan can use at most the time since the previous pick — it can eat the
    // whole preceding hold, but never run past its start (which would mean
    // seeking to a negative timestamp). If the requested speed doesn't fit,
    // the pan is shorter than asked for rather than corrupting the timeline.
    const room = Math.max(0, nextT - floor);
    const pan = Math.min(desiredPan, room);
    const holdEnd = pan > 0 ? nextT - pan : nextT;
    // Pan, tilt and roll moves go on any pan, a transition's too; zoom only on a plain pan (a transition keeps each
    // camera's own zoom), and a picture whose zoom is fixed has no zoom to move.
    const { zoom: zoomMove, ...turnMoves } = (pan > 0 && sanitizePanMoves(entry.panMoves)) || {};
    const ownMoves = { ...turnMoves, ...(zoomMove && !kind && !fixedZoom(cur) ? { zoom: zoomMove } : {}) };
    const panMoves = Object.keys(ownMoves).length ? ownMoves : null;
    bar(holdEnd);
    if (entry && pan > 0) {
      segments.push({
        type: 'pan', start: cursor, dur: pan, fromYaw: cur.yaw, toYaw: to.yaw, fromPitch: cur.pitch, toPitch: to.pitch,
        fromRoll: cur.roll, toRoll: to.roll, fromFov: cur.fov, toFov: to.fov, projection: cur.projection,
        ...(hasBulge(cur.bulge) ? { bulge: cur.bulge } : {}),
        ...(panCurve ? { panCurve } : {}),
        ...(panDirection ? { panDirection } : {}),
        ...(panMoves ? { panMoves } : {}),
        ...(kind ? { blend: kind, toProjection: to.projection, ...(hasBulge(to.bulge) ? { toBulge: to.bulge } : {}) } : {}),
        // The pan the speed asked for did not fit before the cut: it is this long instead.
        ...(desiredPan > room + 1e-9 ? { capped: true, desiredSec: desiredPan } : {}),
        ...(withCameras ? { fromCamera: cur.index + 1, toCamera: to.index + 1 } : {}),
      });
      cursor += pan;
    }
    if (entry) cur = to;
  }
  return segments;
}

/**
 * Camera text for each stretch of the output: `{start, end, text}` in output
 * seconds. A hold is "CAM 7 · FRONT" (no lens for flat footage), a pan is
 * "CAM 3 → CAM 7".
 */
export function cameraTimeline({ edl, cameras, pitches, duration, flat = false, rolls = null, fovs = null, projections = null, bulges = null, ranges = null }) {
  const sorted = [...edl].sort((a, b) => a.t - b.t);
  const segments = planSegments(sorted, cameras, pitches, duration, flat, rolls, fovs, { withCameras: true, projections, bulges, ranges });
  return segments.map((seg) => {
    let text;
    if (seg.type === 'pan' && !seg.own) {
      text = `CAM ${seg.fromCamera} → CAM ${seg.toCamera}`;
    } else if (flat) {
      text = `CAM ${seg.camera}`;
    } else {
      const rear = isRearAim(seg.yaw ?? cameras[seg.camera - 1], seg.pitch ?? pitches[seg.camera - 1] ?? 0);
      text = `CAM ${seg.camera} · ${rear ? 'BACK' : 'FRONT'}`;
    }
    return { start: seg.start, end: seg.start + seg.dur, text, pan: seg.type === 'pan' && !seg.own };
  });
}

/**
 * Chunk length for one render. At least `D360_CHUNK_MIN_SEC` (default 4),
 * and otherwise the clip divided across two waves of cores, so a long clip
 * produces at least as many chunks as there are cores.
 */
export function chunkMinSeconds(clipDuration, cores, env = process.env) {
  const raw = env?.D360_CHUNK_MIN_SEC;
  let min = 4;
  if (raw != null && raw !== '') {
    min = Number(raw);
    if (!Number.isFinite(min) || min <= 0) {
      throw new Error(`D360_CHUNK_MIN_SEC must be a positive number of seconds, got ${JSON.stringify(raw)}`);
    }
  }
  const n = Math.max(1, Number(cores) || 1);
  const dur = Math.max(0, Number(clipDuration) || 0);
  return Math.max(min, dur / (2 * n));
}

/**
 * Yaw, pitch, roll and fov on the same ease the per-frame pan uses.
 * `unwrapped` does not fold at ±180. Roll takes the short way round like yaw.
 * `extra` carries the other two channels: {fromRoll, toRoll, fromFov, toFov};
 * left out they stay at 0° and the default fov. Its `moves` add to yaw, pitch, roll and zoom on the way; with a
 * zoom, `zoomed` is the fov they make of `fov` in `extra.projection` (null without one).
 */
export function panPose(fromYaw, toYaw, fromPitch, toPitch, index, panFrames, extra = {}) {
  const denom = Math.max(1, panFrames - 1);
  const x = panFrames <= 1 ? 0 : index / denom;
  const p = panProgress(extra.curve, x);
  const add = (channel) => moveAt(extra.moves, channel, x);
  const delta = panYawDelta(fromYaw, toYaw, extra.direction);
  const unwrapped = fromYaw + delta * p + add('yaw');
  const pitch0 = fromPitch ?? 0;
  const pitch1 = toPitch ?? pitch0;
  const roll0 = extra.fromRoll ?? 0;
  const roll1 = extra.toRoll ?? roll0;
  const fov0 = extra.fromFov ?? FOV_DEFAULT;
  const fov1 = extra.toFov ?? fov0;
  return {
    p,
    unwrapped,
    yaw: normalizeAngle(unwrapped),
    pitch: extra.moves?.pitch ? Math.min(90, Math.max(-90, pitch0 + (pitch1 - pitch0) * p + add('pitch'))) : pitch0 + (pitch1 - pitch0) * p,
    roll: normalizeAngle(roll0 + normalizeAngle(roll1 - roll0) * p + add('roll')),
    fov: fov0 + (fov1 - fov0) * p,
    zoomed: extra.moves?.zoom ? zoomedFov(extra.projection, fov0 + (fov1 - fov0) * p, add('zoom')) : null,
  };
}

/** The roll/fov part of a pan chunk or segment, in the shape `panPose` takes. */
const panExtra = (seg) => ({ fromRoll: seg.fromRoll, toRoll: seg.toRoll, fromFov: seg.fromFov, toFov: seg.toFov, curve: seg.panCurve, direction: seg.panDirection, moves: seg.panMoves, projection: seg.projection });

/**
 * v360's h_fov/v_fov at `fov` degrees for the output size, and at a pose
 * `p` of the way between two fovs: both ends use `fieldOfView` (so a pan
 * starts and ends exactly on its holds) and the pair moves linearly.
 */
export function panFieldOfView(width, height, fromFov, toFov, p, projection = 'flat', bulge = null) {
  const a = projectedFieldOfView(width, height, fromFov, projection, bulge);
  const b = projectedFieldOfView(width, height, toFov, projection, bulge);
  return { hfov: a.hfov + (b.hfov - a.hfov) * p, vfov: a.vfov + (b.vfov - a.vfov) * p };
}

/**
 * v360's h_fov/v_fov of a pan's `pose` (panPose): panFieldOfView, and with a zoom of its own that view closer or wider by
 * as much as the zoomed fov's is (not rounded, so it does not step), so the pan still starts and ends on its holds.
 */
export function panView(width, height, fromFov, toFov, pose, projection = 'flat', bulge = null) {
  const view = panFieldOfView(width, height, fromFov, toFov, pose.p, projection, bulge);
  if (pose.zoomed == null) return view;
  const exact = (fov) => projectedFieldOfView(width, height, fov, projection, bulge, (n) => n);
  const path = exact(pose.fov);
  const zoomed = exact(pose.zoomed);
  return { hfov: (view.hfov * zoomed.hfov) / path.hfov, vfov: (view.vfov * zoomed.vfov) / path.vfov };
}

const SAME = 1e-3;

/** True when a pan's roll changes on the way: between its cameras, or by its own moves. */
const rollMovesOf = (seg) => Math.abs(normalizeAngle((seg.toRoll ?? 0) - (seg.fromRoll ?? 0))) > SAME || Boolean(seg.panMoves?.roll);

/** True when a pan's tilt changes on the way: between its cameras, or by its own moves. */
const pitchMovesOf = (seg) => Math.abs((seg.toPitch ?? 0) - (seg.fromPitch ?? 0)) > SAME || Boolean(seg.panMoves?.pitch);

/** True when a pan's zoom changes on the way: between its cameras, or by its own moves. */
const fovMovesOf = (seg) => Math.abs((seg.toFov ?? FOV_DEFAULT) - (seg.fromFov ?? FOV_DEFAULT)) > SAME || Boolean(seg.panMoves?.zoom);

/**
 * Split any hold or pan longer than `chunkSeconds` into back-to-back frame
 * ranges. Chunks tile the kept `ranges` (`[{ fromFrame, toFrame }]`, the whole
 * video unless the edit is trimmed or has skips) and never cross a range
 * boundary, so a later concat neither repeats nor drops a frame. A pan
 * chunk's `index0` is its first frame inside the pan, which is what the ease
 * is evaluated at; a range that starts inside a pan keeps the pan's own ease.
 * `outFrame` is the chunk's first frame in the output. A shot with a speed ramp (`speed`) is cut in output frames, each
 * chunk with its `ramp` (rampOf): its `frames` are output frames, its `index0` and `seekFrame` its first source frame.
 */
export function planChunks(segments, { totalFrames, fps, chunkSeconds, ranges = [{ fromFrame: 0, toFrame: totalFrames }] }) {
  const chunkFrames = Math.max(1, Math.round(chunkSeconds * fps));
  const rampFrames = Math.max(1, Math.min(chunkFrames, Math.round(RAMP_CHUNK_SEC * fps)));
  const soundFrames = Math.max(1, Math.round(RAMP_SOUND_SEC * fps));
  const chunks = [];
  // Chunks come in the output's order: each starts where the one before ends.
  let out = 0;
  let frame = 0;
  segments.forEach((seg, segIndex) => {
    const end = segIndex === segments.length - 1
      ? totalFrames
      : Math.min(totalFrames, Math.max(frame + 1, Math.round((seg.end ?? seg.start + seg.dur) * fps)));
    const segFrames = Math.max(0, end - frame);
    const table = seg.speed && segFrames > 0 ? rampTable(seg.speed, segFrames) : null;
    ranges.forEach((range) => {
      let offset = Math.max(0, range.fromFrame - frame);
      let left = Math.max(0, Math.min(end, range.toFrame) - frame - offset);
      const push = (fields) => {
        chunks.push({ ...common(seg, segIndex, segFrames, totalFrames, fps), ...fields, outFrame: out });
        out += fields.frames;
      };
      if (table) {
        if (left <= 0) return;
        const [a, b] = [offset, offset + left];
        const last = Math.round(table.at(b));
        for (let k = Math.round(table.at(a)); k < last;) {
          const n = Math.min(rampFrames, last - k);
          const ramp = rampOf(table, k, n, a, b, soundFrames);
          push({ index0: ramp.j0, seekFrame: frame + ramp.j0, frames: n, ramp });
          k += n;
        }
        return;
      }
      while (left > 0) {
        const n = Math.min(chunkFrames, left);
        push({ index0: offset, seekFrame: frame + offset, frames: n });
        offset += n;
        left -= n;
      }
    });
    frame = end;
  });
  return chunks;
}

/** A ramped chunk is at most this many seconds of output. */
export const RAMP_CHUNK_SEC = 4;
/** The sound of a ramped shot is sped up or slowed down in pieces about this many seconds of output long. */
export const RAMP_SOUND_SEC = 0.5;

/** A number as it is written into a filter, and read back the same way. */
const written = (x) => Number(x.toPrecision(12));

/**
 * A ramped chunk of `n` output frames from output frame `k0` of its shot (`table`: rampTable), kept from source frame `a`
 * to `b` of it. `j0` is its first source frame. ffmpeg gives each source frame `u` (N = u - j0) its output frame
 * max(0, ceil(at(u) - k0)), `terms` straight pieces of that; the output frame shows the last source frame at or before
 * it (`picks`). `at` is where each output frame is in the source (fractional, for the camera's moves), `sound` its sound
 * in pieces of `soundFrames` output frames, all from j0.
 */
function rampOf(table, k0, n, a, b, soundFrames) {
  const lift = (u) => Math.ceil(table.at(u) - k0 - 1e-6);
  let j0 = a;
  while (j0 + 1 < b && lift(j0 + 1) <= 0) j0++;
  const terms = [];
  for (let m = Math.floor(j0 / RAMP_STEP); m < table.knots.length - 1; m++) {
    const slope = (table.knots[m + 1] - table.knots[m]) / table.widthOf(m);
    const lo = Math.max(0, m * RAMP_STEP - j0);
    const done = table.knots[m] - k0 > n + 1 || m === table.knots.length - 2;
    terms.push({ lo, hi: done ? null : m * RAMP_STEP + table.widthOf(m) - 1 - j0, c0: written(table.knots[m] - k0 + slope * (j0 - m * RAMP_STEP)), c1: written(slope) });
    if (done) break;
  }
  const q = (N) => {
    const term = terms.find((t) => N >= t.lo && (t.hi == null || N <= t.hi));
    return Math.max(0, Math.ceil(term.c0 + term.c1 * N - 1e-6));
  };
  const picks = [];
  for (let t = 0, N = 0; t < n; t++) {
    while (q(N + 1) <= t) N++;
    picks.push(N);
  }
  const clamp = (u) => Math.min(b - 1, Math.max(a, u));
  const at = Array.from({ length: n }, (_, t) => clamp(table.back(k0 + t)) - j0);
  const sound = [];
  for (let t = 0; t < n; t += soundFrames) {
    const frames = Math.min(soundFrames, n - t);
    sound.push({ from: Math.min(b, Math.max(a, table.back(k0 + t))) - j0, to: Math.min(b, Math.max(a, table.back(k0 + t + frames))) - j0, frames });
  }
  return { j0, terms, picks, at, sound };
}

/** What every chunk of `seg` carries. */
function common(seg, segIndex, segFrames, totalFrames, fps) {
  return {
    type: seg.type,
    yaw: seg.yaw,
    pitch: seg.pitch,
    fromYaw: seg.fromYaw,
    toYaw: seg.toYaw,
    fromPitch: seg.fromPitch,
    toPitch: seg.toPitch,
    roll: seg.roll,
    fov: seg.fov,
    fromRoll: seg.fromRoll,
    toRoll: seg.toRoll,
    fromFov: seg.fromFov,
    toFov: seg.toFov,
    panCurve: seg.panCurve,
    panDirection: seg.panDirection,
    panMoves: seg.panMoves,
    ...(seg.blend ? { blend: seg.blend, toProjection: seg.toProjection, ...(seg.toBulge ? { toBulge: seg.toBulge } : {}) } : {}),
    yawOnly: Boolean(seg.flat) || (seg.type === 'pan' && !seg.blend
      && !pitchMovesOf(seg)
      && !rollMovesOf(seg)
      && !fovMovesOf(seg)),
    flat: Boolean(seg.flat),
    // The other shot of an effect over a skip is one frame of it: the first after the skip, or the last before it.
    ...(seg.fade?.side === 'over' ? { fade: seg.fade } : seg.fade ? { fade: { ...seg.fade, frame: Math.max(0, Math.min(totalFrames, Math.round(seg.fade.at * fps)) - (seg.fade.side === 'in' ? 1 : 0)) } } : {}),
    projection: seg.projection,
    ...(seg.bulge ? { bulge: seg.bulge } : {}),
    segIndex,
    panFrames: segFrames,
  };
}

/**
 * The sound of `chunks` (planChunks) as audioExtractArgs' cuts, in source seconds at `fps`: what plays at its own speed
 * in as few cuts as it can, a ramp's sound in its pieces, each with its length in the output (`out`). A cut that goes
 * on where the one before ends is `join`: no fade between them.
 */
export function soundCuts(chunks, fps) {
  const cuts = [];
  for (const chunk of chunks) {
    const pieces = chunk.ramp
      ? chunk.ramp.sound.map((p) => ({ from: chunk.seekFrame + p.from, to: chunk.seekFrame + p.to, frames: p.frames }))
      : [{ from: chunk.seekFrame, to: chunk.seekFrame + chunk.frames, frames: chunk.frames }];
    for (const piece of pieces) {
      if (!(piece.frames > 0)) continue;
      const last = cuts.at(-1);
      const join = Boolean(last) && Math.abs(last.to - piece.from) < 1e-6;
      if (join && !chunk.ramp && !last.ramped) {
        last.to = piece.to;
        last.frames += piece.frames;
        continue;
      }
      cuts.push({ ...piece, ramped: Boolean(chunk.ramp), join });
    }
  }
  return cuts.map((c) => ({ start: c.from / fps, end: c.to / fps, ...(c.ramped ? { out: c.frames / fps } : {}), ...(c.join ? { join: true } : {}) }));
}

/**
 * Where source seconds land in the output of `segments` (planSegments) kept in `ranges` (keptFrameRanges) at `fps`, when
 * a shot has a speed ramp: `toOutput(t)`, straight between the pieces the render plays (soundCuts), a skipped second
 * where its skip is, and those `pieces` ({start, end} of the source, `out` where they start in the output, `len` how
 * long they play there). Null without a ramp: then the output is the kept ranges back to back.
 */
export function outputClock(segments, { totalFrames, fps, ranges }) {
  if (!segments.some((seg) => seg.speed)) return null;
  const pieces = [];
  let out = 0;
  for (const cut of soundCuts(planChunks(segments, { totalFrames, fps, chunkSeconds: totalFrames / fps + 1, ranges }), fps)) {
    const len = cut.out ?? cut.end - cut.start;
    pieces.push({ start: cut.start, end: cut.end, out, len });
    out += len;
  }
  return {
    total: out,
    pieces,
    toOutput(t) {
      for (const p of pieces) {
        if (t <= p.start) return p.out;
        if (t < p.end) return p.out + ((t - p.start) * p.len) / (p.end - p.start);
      }
      return out;
    },
  };
}

/**
 * The kept frame ranges `[{ fromFrame, toFrame }]` of an edit. `ranges` is
 * `[{ start, end }]` in source seconds, or null for the whole video. Throws
 * when the ranges keep nothing.
 */
export function keptFrameRanges(ranges, fps, totalFrames) {
  if (!ranges) return [{ fromFrame: 0, toFrame: totalFrames }];
  const frames = [];
  for (const range of ranges) {
    const fromFrame = Math.max(0, Math.min(totalFrames, Math.round(Number(range.start) * fps)));
    const toFrame = Math.max(0, Math.min(totalFrames, Math.round(Number(range.end) * fps)));
    if (Number.isFinite(fromFrame) && Number.isFinite(toFrame) && toFrame > fromFrame) frames.push({ fromFrame, toFrame });
  }
  if (!frames.length) throw new Error(`ranges ${JSON.stringify(ranges)} keep no frames of ${totalFrames}`);
  return frames;
}

/**
 * Yaws and pitches the matrix grid and the render both use.
 * A caller-supplied yaw list wins. Otherwise the format grid supplies aims.
 */
export function resolveView({ grid, format, yaws, pitches, rolls, fovs, projections, bulges, pitch = 0, fov = FOV_DEFAULT } = {}) {
  const { rows, cols } = parseGrid(grid || FORMATS[format]?.grid || '3x7');
  const aims = yaws && yaws.length ? null : gridAims(rows, cols, format);
  const cameras = aims ? aims.yaws : yaws;
  const cellPitches = pitches && cameras && pitches.length === cameras.length
    ? pitches
    : (aims ? aims.pitches : (cameras || []).map(() => pitch));
  // A list that does not fit the cameras is not a layout for them: defaults.
  const fit = (list, fallback) => (Array.isArray(list) && cameras && list.length === cameras.length
    ? cameras.map((_, i) => (Number.isFinite(list[i]) ? list[i] : fallback))
    : (cameras || []).map(() => fallback));
  const kinds = (cameras || []).map((_, i) => (Array.isArray(projections) && projections.length === cameras.length ? projectionOf(projections[i]) : 'flat'));
  const fits = Array.isArray(fovs) && cameras && fovs.length === cameras.length;
  return {
    cameras,
    pitches: cellPitches,
    rolls: fit(rolls, 0),
    fovs: (cameras || []).map((_, i) => (fits && Number.isFinite(fovs[i]) ? fovs[i] : (kinds[i] === 'flat' ? fov : FOV_RANGES[kinds[i]].default))),
    projections: kinds,
    bulges: (cameras || []).map((_, i) => (Array.isArray(bulges) && bulges.length === cameras.length ? bulgeOf(bulges[i]) : bulgeOf(null))),
  };
}

/**
 * v360 remap rebuilds per frame of a pan chunk: pitch alone is sent every
 * other frame (0.5), but once roll or fov moves everything that moves is sent
 * on every frame, and a fov change is two commands (h_fov and v_fov).
 */
function rebuildsPerFrame(chunk) {
  const rollMoves = rollMovesOf(chunk);
  const fovMoves = fovMovesOf(chunk);
  const pitchMoves = pitchMovesOf(chunk);
  if (!rollMoves && !fovMoves) return 0.5;
  return (pitchMoves ? 1 : 0) + (rollMoves ? 1 : 0) + (fovMoves ? 2 : 0);
}

/**
 * Work units for one chunk. At 1080p and above, a pitch pan rebuilds the
 * v360 remap often enough to cost about three hold chunks of the same length;
 * a pan that also rolls or zooms rebuilds it more often still, and costs
 * `1 + 4 × rebuilds per frame` (so 3 for pitch alone, 5 for a roll, 9 for a
 * zoom). A 720p roll or zoom pan carries half that surcharge.
 */
export function chunkCost(chunk, { width = 0, height = 0 } = {}) {
  const frames = Number(chunk?.frames) || 0;
  const pixels = (Number(width) || 0) * (Number(height) || 0);
  // Two cameras are drawn.
  if (chunk?.fade?.side === 'over') return 2 * frames;
  const pitchPan = chunk?.type === 'pan' && !chunk.yawOnly;
  if (!pitchPan) return frames;
  const rebuilds = rebuildsPerFrame(chunk);
  if (pixels >= 1920 * 1080) return frames * (1 + 4 * rebuilds);
  if (pixels >= 1280 * 720 && rebuilds > 0.5) return frames * (1 + 2 * rebuilds);
  return frames;
}

/**
 * Contiguous chunk-index ranges, one per worker, balanced by estimated cost.
 * Each range is inclusive [from, to]. Fewer chunks than workers means fewer parts.
 */
export function splitChunkRanges(chunks, workerCount, size = {}) {
  const n = chunks.length;
  const workers = Math.max(1, Math.min(Math.trunc(Number(workerCount)) || 1, Math.max(1, n)));
  if (!n) return [];
  if (workers === 1) return [[0, n - 1]];
  const frames = chunks.map((chunk) => chunkCost(chunk, size));
  const total = frames.reduce((sum, count) => sum + count, 0);
  const ranges = [];
  let start = 0;
  let used = 0;
  for (let part = 0; part < workers; part++) {
    const remaining = workers - part;
    if (part === workers - 1) {
      ranges.push([start, n - 1]);
      break;
    }
    const target = (total - used) / remaining;
    const maxEnd = n - remaining;
    let end = start;
    let sum = frames[start];
    while (end < maxEnd) {
      const next = sum + frames[end + 1];
      if (sum >= target) break;
      if (next <= target || Math.abs(next - target) <= Math.abs(sum - target)) {
        end += 1;
        sum = next;
      } else break;
    }
    ranges.push([start, end]);
    used += sum;
    start = end + 1;
  }
  return ranges;
}

/**
 * Whole-clip time split for upload fan-out (stitch + matrix + proxy), not
 * the EDL/chunk-index split above (that one is render-specific, with
 * pitch-pan cost weighting that doesn't apply to a plain time-range split).
 *
 * Boundary `i` snaps to the nearest whole second first, then to the nearest
 * source frame — not a single direct frame-rounding — so every part start
 * lands exactly on a whole second (within half a frame of rounding slop).
 * That's what the matrix's one-keyframe-per-second GOP and a `concat -c
 * copy` join both depend on. Returns `workers` parts tiling [0,
 * totalFrames) with no gap or overlap; fewer whole seconds than `workers`
 * yields fewer, larger parts (never a zero-frame part).
 */
export function splitFrameRange(totalFrames, fps, workers) {
  const n = Math.max(0, Math.trunc(Number(totalFrames)) || 0);
  const rate = Number(fps) > 0 ? Number(fps) : 30;
  if (!n) return [];
  const totalSeconds = n / rate;
  // More parts than whole seconds would force two boundaries onto the same
  // second (or worse, non-whole-second splits) — cap at one part per second.
  const maxWholeSecondParts = Math.max(1, Math.floor(totalSeconds));
  const w = Math.max(1, Math.min(Math.trunc(Number(workers)) || 1, n, maxWholeSecondParts));
  if (w === 1) return [{ startFrame: 0, frames: n }];
  const bounds = [0];
  for (let i = 1; i < w; i++) {
    const atSecond = Math.round((totalSeconds * i) / w);
    const frame = Math.max(bounds[i - 1] + 1, Math.min(n - (w - i), Math.round(atSecond * rate)));
    bounds.push(frame);
  }
  bounds.push(n);
  return bounds.slice(0, -1).map((start, i) => ({ startFrame: start, frames: bounds[i + 1] - start }));
}

/** Same mark the old full-file pass used: 16.5% of the width, 3% margin, 60% opacity, bottom-right. */
function watermarkOverlay(width, height, base) {
  const wmW = Math.max(2, Math.round(width * 0.165) & ~1);
  const margin = Math.max(4, Math.round(Math.min(width, height) * 0.03));
  const filter = `[1:v]scale=${wmW}:-1,format=rgba,colorchannelmixer=aa=0.6[wm];`
    + `${base}[wm]overlay=W-w-${margin}:H-h-${margin}`;
  return filter;
}

/**
 * The v360 view of one camera; `fov` (across the long side) only matters to pannini, which crops a larger square.
 * `hfov`/`vfov` come from projectedFieldOfView with the same `bulge`.
 */
function v360Filter(yaw, pitch, hfov, vfov, width, height, { resetRot = false, interp = null, roll = 0, projection = 'flat', fov = FOV_DEFAULT, bulge = null, tag = 'w' } = {}) {
  const rot = resetRot ? ':reset_rot=1' : '';
  const sample = interp ? `:interp=${interp}` : '';
  const tilt = Number(roll) ? Number(roll).toFixed(3) : '0';
  const stage = projectionStage(projection, width, height, fov, bulge, tag);
  return `v360=input=e:output=${stage.output}:yaw=${Number(yaw).toFixed(3)}:pitch=${Number(pitch).toFixed(3)}:roll=${tilt}:h_fov=${+Number(hfov).toFixed(4)}:v_fov=${+Number(vfov).toFixed(4)}:w=${stage.w}:h=${stage.h}${sample}${rot}${stage.post}`;
}

/**
 * A hold's filters and inputs: its `chain`, with an effect's other picture mixed into it (`fade`: its file, its `kind` (and
 * `spec` when custom), the part `x0`..`x1` of the effect this hold's `total` frames are, the chunk's place `index0` in
 * them), then the overlay and the watermark. Everything is drawn at the middle of each frame, as the web editor's
 * effectDraw. The mix is the effect's spec (transitionSpec.js): how much of the new picture shows at each point of the
 * frame at each step p of the effect, as one expression of ffmpeg's blend filter, and a dip colour over it where it has one.
 */
/**
 * The filters that play a ramped chunk (rampOf) at its speed: each source frame stamped with its output frame, and one
 * frame out for every output frame, the last source frame at or before it. Empty for a chunk without a ramp.
 */
export function retimeFilter(ramp, num, den) {
  if (!ramp) return '';
  const sum = ramp.terms.map(({ lo, hi, c0, c1 }) => `${hi == null ? `gte(N,${lo})` : `between(N,${lo},${hi})`}*((${c0})+(${c1})*N)`).join('+');
  return `setpts='max(0,ceil(${sum}-0.000001))*${den}/${num}/TB',fps=${num}/${den},`;
}

function holdInputs(src, chain, { start, width, height, threads, watermark, overlay, fade, num, den }) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-threads', String(threads),
    '-filter_threads', String(threads),
    '-ss', String(start), '-i', src,
  ];
  if (watermark) args.push('-i', WATERMARK);
  if (fade) args.push('-i', fade.file);
  if (!fade && !watermark) return [...args, '-vf', withOverlay(chain, overlay)];
  let graph = `[0:v]${withOverlay(chain, overlay)}`;
  if (fade) {
    const spec = effectSpec(fade);
    if (!spec) throw new Error(`no transition spec for the effect ${fade.kind}`);
    const sec = den / num;
    // The effect's whole length in frames, and the first frame's place in it.
    const whole = fade.total / (fade.x1 - fade.x0);
    const at = fade.x0 * whole + fade.index0 + 0.5;
    // Every picture at its own frame's place, so the pictures that are mixed meet frame for frame; the step p of the effect
    // is read from that place (blend's T), not from its own frame count.
    const clock = `settb=1/90000,setpts=N*${sec.toFixed(10)}/TB`;
    // The new camera is the other picture, but in the half after a skip it plays and the old shot lies over it.
    const newOver = fade.side !== 'in';
    const other = `[${watermark ? 2 : 1}:v]${fade.side === 'over' ? '' : 'loop=loop=-1:size=1:start=0,'}format=yuv420p,${clock}[other]`;
    const vars = { u: '((X+0.5)/W)', v: '((Y+0.5)/H)', p: `((T/${sec.toFixed(10)}+${at.toFixed(8)})/${whole.toFixed(8)})`, a: (width / height).toFixed(8) };
    const reveal = `clip(${toFfmpeg(parseFormula(spec.mask), vars)},0,1)`;
    // The weight of the other picture (above the live one): the reveal where it is the new one, what is left of it where it is the old one.
    const weight = newOver ? reveal : `(1-${reveal})`;
    const live = `[0:v]${chain},format=yuv420p,${clock}[live]`;
    let mixed = `[live][other]blend=all_expr='A*(1-${weight})+B*${weight}'[mixed]`;
    if (spec.dip) {
      const amount = `clip(${toFfmpeg(parseFormula(spec.dip.amount), vars)},0,1)`;
      mixed += `;color=c=${ffmpegColor(spec.dip.color)}:s=${width}x${height}:r=${num}/${den},format=yuv420p,${clock}[dip];`
        + `[mixed][dip]blend=all_expr='A*(1-${amount})+B*${amount}':shortest=1[dipped]`;
    }
    const zero = 'setpts=PTS-STARTPTS';
    graph = `${other};${live};${mixed};${withOverlay(`[${spec.dip ? 'dipped' : 'mixed'}]${zero}`, overlay)}`;
  }
  return [...args, '-filter_complex_threads', String(threads), '-filter_complex', watermark ? watermarkOverlay(width, height, `${graph}[base];[base]`) : graph];
}

/** The still of an effect over a skip: the frame of the other shot at `start`, through its camera, kept without loss. */
async function renderStill(src, out, { start, yaw, pitch, roll, resetRot, projection, fov, bulge, width, height, threads = 2, ff }) {
  const { hfov, vfov } = projectedFieldOfView(width, height, fov, projection, bulge);
  await ff([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-threads', String(threads),
    '-filter_threads', String(threads),
    '-ss', String(start), '-i', src,
    '-frames:v', '1', '-an',
    '-vf', `${v360Filter(yaw, pitch, hfov, vfov, width, height, { resetRot, roll, projection, fov, bulge })},format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', out,
  ], 'heavy');
}

async function renderFlatHold(src, out, { start, srcW, srcH, width, height, preset, crf, threads = 2, watermark = false, overlay = null, frames, num, den, ff = (args) => run(FFMPEG, args) }) {
  const chain = withOverlay(flatFitFilter(srcW, srcH, width, height), overlay);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-threads', String(threads),
    '-filter_threads', String(threads),
    '-ss', String(start), '-i', src,
  ];
  if (watermark) {
    args.push('-i', WATERMARK, '-filter_complex_threads', String(threads), '-filter_complex', watermarkOverlay(width, height, `[0:v]${chain}[base];[base]`));
  } else {
    args.push('-vf', chain);
  }
  args.push(...x264Args({ threads, preset, crf, num, den, frames }), out);
  await ff(args, 'heavy');
}

async function renderHold(src, out, { start, yaw, pitch, roll = 0, hfov, vfov, projection, fov, bulge = null, width, height, preset, crf, threads = 2, watermark = false, overlay = null, fade = null, frames, num, den, retime = '', ff = (args) => run(FFMPEG, args) }) {
  const chain = `${retime}${v360Filter(yaw, pitch, hfov, vfov, width, height, { roll, projection, fov, bulge })},setpts=PTS-STARTPTS`;
  const args = holdInputs(src, chain, { start, width, height, threads, watermark, overlay, fade, num, den });
  args.push(...x264Args({ threads, preset, crf, num, den, frames }), out);
  await ff(args, 'heavy');
}

/**
 * Yaw-only pan. Positive yaw is a positive scroll (the equirect moves left,
 * which is the direction v360 looks). Speed is applied after each frame, so
 * the command at frame n is the step from n to n+1 and frame 0 stays put.
 * The fractional pixel accumulates inside scroll and lands on the next
 * integer when it crosses one, so a slow pan does not drift.
 */
async function renderYawPan(src, out, {
  start, frames, index0, panFrames, fromYaw, toYaw, pitch, roll = 0, hfov, vfov, projection, fov, bulge = null, width, height,
  preset, crf, threads = 2, watermark = false, overlay = null, num, den, ff, tmp, chunkIndex, panCurve, panDirection, panMoves = null, srcW,
  retime = '', at = (n) => n,
}) {
  const extra = { curve: panCurve, direction: panDirection, moves: panMoves };
  const poseAt = (n) => panPose(fromYaw, toYaw, pitch, pitch, index0 + at(n), panFrames, extra);
  const pose0 = poseAt(0);
  const cmdFile = path.join(tmp, `scroll-${chunkIndex}.cmd`);
  const blur = blurFilters(panBlurPixels(poseAt, frames, { fps: num / (den || 1), fromFov: fov, toFov: fov, width, height, srcWidth: srcW }), path.join(tmp, `blur-${chunkIndex}.cmd`), { num, den });
  const aim = blur ? blurScroll(pose0.yaw) : { hpos: 0, yaw: pose0.yaw };
  let shift = blur ? `scroll=horizontal=0:hpos=${aim.hpos.toFixed(8)},${blur}` : '';
  if (frames > 1) {
    const lines = [];
    for (let n = 0; n < frames - 1; n++) {
      const a = poseAt(n);
      const b = poseAt(n + 1);
      const step = (b.unwrapped - a.unwrapped) / 360;
      lines.push(`${seekTimestamp(n, num, den)} scroll horizontal ${step.toFixed(8)};`);
    }
    fs.writeFileSync(cmdFile, `${lines.join('\n')}\n`);
    // Native pixel format: a yuv444 detour changes the samples v360 sees.
    // scroll keeps a fractional-pixel accumulator and emits it when it
    // crosses an integer, so the pan does not drift; the picture steps by
    // at most one source pixel.
    shift = `sendcmd=f='${filterPath(cmdFile)}',scroll=horizontal=0:hpos=${aim.hpos.toFixed(8)},${blur}`;
  }
  const chain = withOverlay(`${retime}setpts=PTS-STARTPTS,${shift}${v360Filter(aim.yaw, pose0.pitch, hfov, vfov, width, height, { roll, projection, fov, bulge })},setpts=PTS-STARTPTS`, overlay);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-threads', String(threads),
    '-filter_threads', String(threads),
    '-ss', String(start), '-i', src,
  ];
  if (watermark) {
    args.push('-i', WATERMARK, '-filter_complex_threads', String(threads), '-filter_complex', watermarkOverlay(width, height, `[0:v]${chain}[base];[base]`));
  } else {
    args.push('-vf', chain);
  }
  args.push(...x264Args({ threads, preset, crf, num, den, frames }), out);
  await ff(args, 'heavy');
}

/**
 * The sendcmd lines of a pitch-, roll- or fov-changing pan over `frames` frames: on every frame the yaw step to the
 * next (scroll) and each channel that moves (`pitchMoves`, `rollMoves`, `fovMoves`), at its pose (`poseAt(n)`) and
 * view (`viewAt(pose)`). Every frame has its own tilt: sending it on every other frame showed each tilt twice.
 */
export function pitchPanCommands(poseAt, viewAt, frames, { num, den, pitchMoves, rollMoves, fovMoves }) {
  const lines = [];
  for (let n = 0; n < frames; n++) {
    const pose = poseAt(n);
    const parts = [];
    if (n < frames - 1) parts.push(`scroll horizontal ${((poseAt(n + 1).unwrapped - pose.unwrapped) / 360).toFixed(8)}`);
    if (pitchMoves) parts.push(`v360 pitch ${pose.pitch.toFixed(6)}`);
    if (rollMoves) parts.push(`v360 roll ${pose.roll.toFixed(6)}`);
    if (fovMoves) {
      const view = viewAt(pose);
      parts.push(`v360 h_fov ${view.hfov.toFixed(6)}`, `v360 v_fov ${view.vfov.toFixed(6)}`);
    }
    if (parts.length) lines.push(`${seekTimestamp(n, num, den)} ${parts.join(', ')};`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Motion blur of a fast pan, the web editor's rule (plan.js panBlurOf): a pan turning more than BLUR_FROM frame widths a
 * second smears the picture sideways by how far it turns past that in BLUR_EXPOSURE seconds. Only the side-to-side
 * turn (yaw) blurs: the 360 picture is blurred across before the camera is drawn from it (a turn of the world is a
 * sideways shift of the 360 picture), never in a transition.
 */
export const BLUR_FROM = 0.5;
export const BLUR_EXPOSURE = 1 / 60;

/** Degrees of yaw a picture `across` degrees wide smears by when it turns at `speed` degrees a second. */
export const panBlurOf = (speed, across) => Math.max(0, Math.abs(speed) - BLUR_FROM * across) * BLUR_EXPOSURE;

/** About how many degrees of yaw a camera of `fov` (across the long side) spans across a `width` x `height` frame. */
export function frameAcross(fov, width, height) {
  const base = frameBase(width, height);
  return base.hfov >= base.vfov ? fov : (fov * base.hfov) / base.vfov;
}

/**
 * The blur of each frame of a pan chunk, in pixels across a 360 picture `srcWidth` wide: from the turn to the next
 * frame (`poseAt(n)`: panPose, its `unwrapped` yaw and `p`) at `fps`, the camera's fov going from `fromFov` to `toFov`
 * (or its own zoom: `zoomed`).
 */
export function panBlurPixels(poseAt, frames, { fps, fromFov, toFov, width, height, srcWidth }) {
  const out = [];
  for (let n = 0; n < frames; n++) {
    const [a, b] = n < frames - 1 ? [poseAt(n), poseAt(n + 1)] : [poseAt(Math.max(0, n - 1)), poseAt(n)];
    const speed = (b.unwrapped - a.unwrapped) * fps;
    const pose = poseAt(n);
    const fov = pose.zoomed ?? fromFov + (toFov - fromFov) * pose.p;
    out.push((panBlurOf(speed, frameAcross(fov, width, height)) / 360) * srcWidth);
  }
  return out;
}

/** gblur's sigma for a sideways smear `px` long (a box that long has this spread). */
const blurSigma = (px) => px / Math.sqrt(12);
/**
 * gblur's sigmaV: no blur up and down. Not 0: ffmpeg 5.1 (Debian's, in the RunPod image) outputs an all-zero picture,
 * green, for sigmaV=0 with a sigma above 0. 0.01 looks the same as 0 (PSNR 92 dB on ffmpeg 8).
 */
const BLUR_SIGMA_V = 0.01;

/**
 * The filters that blur a chunk's 360 picture across by `pxs` (panBlurPixels), from `cmdFile` which this writes:
 * empty when no frame blurs. The picture is blurred before the camera is drawn; its edges do not wrap, so the caller
 * keeps them behind the camera (blurScroll).
 */
export function blurFilters(pxs, cmdFile, { num, den }) {
  if (!pxs.some((px) => px > 0)) return '';
  const lines = [];
  let last = null;
  pxs.forEach((px, n) => {
    const sigma = blurSigma(px).toFixed(3);
    if (sigma !== last) lines.push(`${seekTimestamp(n, num, den)} gblur@mb sigma ${sigma};`);
    last = sigma;
  });
  fs.writeFileSync(cmdFile, `${lines.join('\n')}\n`);
  return `sendcmd=f='${filterPath(cmdFile)}',gblur@mb=sigma=${blurSigma(pxs[0]).toFixed(3)}:sigmaV=${BLUR_SIGMA_V}:steps=3,`;
}

/**
 * Where a blurred pan starts its scroll so the camera looks at the middle of the 360 picture and its edges (which the
 * blur does not wrap) stay behind it: `hpos` for scroll and the yaw the v360 then has (0). scroll at `hpos` turns the
 * world so a v360 at yaw y shows what y + 360 * hpos showed.
 */
export function blurScroll(yaw) {
  return { hpos: (((-yaw / 360) % 1) + 1) % 1, yaw: 0 };
}

/**
 * Pitch-, roll- or fov-changing pan: one ffmpeg for the chunk. Yaw uses the
 * same scroll steps as a yaw-only pan (a spin of the equirect is the same
 * for any roll and fov, which sit inside the v360). Pitch, roll and fov are
 * absolute sendcmd values (`reset_rot=1`, so v360 does not accumulate them),
 * sent on every frame (pitchPanCommands). interp=linear is the
 * cheaper sampler. Output size is the v360 size. The seek is the same
 * half-frame timestamp as a hold.
 */
async function renderPitchPan(src, out, {
  start, frames, index0, panFrames, fromYaw, toYaw, fromPitch, toPitch,
  fromRoll = 0, toRoll = 0, fromFov = FOV_DEFAULT, toFov = FOV_DEFAULT, projection = 'flat', bulge = null,
  width, height, preset, crf, threads = 2, watermark = false, overlay = null,
  num, den, ff, tmp, chunkIndex, panCurve, panDirection, panMoves = null, srcW, retime = '', at = (n) => n,
}) {
  const extra = { fromRoll, toRoll, fromFov, toFov, curve: panCurve, direction: panDirection, moves: panMoves, projection };
  const pitchMoves = pitchMovesOf({ fromPitch, toPitch, panMoves });
  const rollMoves = rollMovesOf({ fromRoll, toRoll, panMoves });
  const fovMoves = fovMovesOf({ fromFov, toFov, panMoves });
  const poseAt = (n) => panPose(fromYaw, toYaw, fromPitch, toPitch, index0 + at(n), panFrames, extra);
  const viewAt = (pose) => panView(width, height, fromFov, toFov, pose, projection, bulge);
  const pose0 = poseAt(0);
  const view0 = viewAt(pose0);
  const cmdFile = path.join(tmp, `pitch-${chunkIndex}.cmd`);
  fs.writeFileSync(cmdFile, pitchPanCommands(poseAt, viewAt, frames, { num, den, pitchMoves, rollMoves, fovMoves }));
  const blur = blurFilters(panBlurPixels(poseAt, frames, { fps: num / (den || 1), fromFov, toFov, width, height, srcWidth: srcW }), path.join(tmp, `blur-${chunkIndex}.cmd`), { num, den });
  const aim = blur ? blurScroll(pose0.yaw) : { hpos: 0, yaw: pose0.yaw };
  const shift = frames > 1 || blur ? `sendcmd=f='${filterPath(cmdFile)}',scroll=horizontal=0:hpos=${aim.hpos.toFixed(8)},${blur}` : `sendcmd=f='${filterPath(cmdFile)}',`;
  const chain = withOverlay(`${retime}setpts=PTS-STARTPTS,${shift}${v360Filter(aim.yaw, pose0.pitch, view0.hfov, view0.vfov, width, height, { resetRot: true, interp: 'linear', roll: pose0.roll, projection, fov: fromFov, bulge })},setpts=PTS-STARTPTS`, overlay);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-threads', String(threads),
    '-filter_threads', String(threads),
    '-ss', String(start), '-i', src,
  ];
  if (watermark) {
    args.push('-i', WATERMARK, '-filter_complex_threads', String(threads), '-filter_complex', watermarkOverlay(width, height, `[0:v]${chain}[base];[base]`));
  } else {
    args.push('-vf', chain);
  }
  args.push(...x264Args({ threads, preset, crf, num, den, frames }), out);
  await ff(args, 'pitch');
}

/**
 * A transition between two pictures (`blend` or `planet`, see planSegments), drawn as the web editor's live view draws
 * it (morph.js): one picture bent from the first camera into the second on the same per-frame aim (`angles`, absolute,
 * so stabilized chunks use it too), each fitted to the other by its frame zoom (transitionLayers at its progress `ps`),
 * by the new camera's `weights`. One ffmpeg decodes the source's equirect frames, each is drawn here (bendFrame), and
 * a second ffmpeg encodes them, with the overlay and the watermark as any chunk.
 */
async function renderTransition(src, out, {
  start, frames, angles, ps, weights, from, to, width, height, srcWidth, srcHeight, preset, crf, threads = 2, watermark = false,
  overlay = null, num, den, ff = (args) => runFfmpeg(args),
}) {
  const base = frameBase(width, height);
  const decode = [
    '-hide_banner', '-loglevel', 'error',
    '-threads', String(threads),
    '-ss', String(start), '-i', src,
    '-frames:v', String(frames),
    '-an', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ];
  const chain = withOverlay('format=yuv420p,setpts=PTS-STARTPTS', overlay);
  const encode = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-framerate', rateArg(num, den), '-i', 'pipe:0',
  ];
  if (watermark) {
    encode.push('-i', WATERMARK, '-filter_complex_threads', String(threads), '-filter_complex', watermarkOverlay(width, height, `[0:v]${chain}[base];[base]`));
  } else {
    encode.push('-vf', chain);
  }
  encode.push(...x264Args({ threads, preset, crf, num, den, frames }), out);
  const frameIn = srcWidth * srcHeight * 3;
  const frameOut = width * height * 3;
  // The frames are drawn on a thread of their own (morphWorker.js), one at a time.
  const worker = new Worker(new URL('./morphWorker.js', import.meta.url));
  const failed = new Promise((_, reject) => worker.once('error', reject));
  failed.catch(() => {});
  const draw = async (frame, n) => {
    const k = Math.min(n, frames - 1);
    const layers = transitionLayers({ ...from, mix: { ...to, p: ps[k] } }, base);
    // The frame owns its whole buffer (runPiped), so it moves to the worker without a copy.
    const src = frame.byteOffset === 0 && frame.buffer.byteLength === frame.length
      ? frame.buffer
      : frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.length);
    const drawn = new Promise((resolve) => worker.once('message', resolve));
    worker.postMessage({ src, sw: srcWidth, sh: srcHeight, w: width, h: height, layers, weight: weights[k], aim: angles[k], base }, [src]);
    return Buffer.from(await Promise.race([drawn, failed]));
  };
  try {
    await ff({ piped: { decode, encode, frameIn, frameOut, draw } }, 'pitch');
  } finally {
    await worker.terminate();
  }
}

/** Runs an ffmpeg: its args, or a transition's two ffmpegs joined through a drawing step (`{ piped }`, runPiped). */
function runFfmpeg(args, options = {}, bin = FFMPEG) {
  return args.piped ? runPiped(bin, args.piped, options) : run(bin, args, options);
}

/**
 * Stabilized chunk (hold, cut or pan): one ffmpeg, per-frame v360. `angles` is
 * this chunk's slice of the correction composed with the aim, one {yaw, pitch,
 * roll} per output frame. They are absolute (`reset_rot=1`), so the chunk
 * needs no horizontal-shift shortcut and every part can start anywhere.
 * `rotStep` > 1 sends a new rotation every Nth frame.
 */
export function stabilizedCommands(angles, { num, den, rotStep = 1, target = 'v360@s', views = null }) {
  const lines = [];
  for (let n = 0; n < angles.length; n++) {
    if (n % rotStep !== 0) continue;
    const a = angles[n];
    // `views` is one {hfov, vfov} per frame, only given when the zoom moves.
    const zoom = views ? `, ${target} h_fov ${views[n].hfov.toFixed(4)}, ${target} v_fov ${views[n].vfov.toFixed(4)}` : '';
    lines.push(`${seekTimestamp(n, num, den)} ${target} yaw ${a.yaw.toFixed(4)}, ${target} pitch ${a.pitch.toFixed(4)}, ${target} roll ${a.roll.toFixed(4)}${zoom};`);
  }
  return `${lines.join('\n')}\n`;
}

async function renderStabilized(src, out, {
  start, frames, angles, hfov, vfov, views = null, projection = 'flat', fov = FOV_DEFAULT, bulge = null, width, height, preset, crf, threads = 2, watermark = false, overlay = null, fade = null,
  num, den, ff, tmp, chunkIndex, rotStep = 1, blurPx = null, retime = '',
}) {
  const cmdFile = path.join(tmp, `stab-${chunkIndex}.cmd`);
  // A fast pan's blur (blurPx: panBlurPixels): the 360 picture turned so the middle of the pan's aim sits in its middle.
  const blur = blurPx ? blurFilters(blurPx, path.join(tmp, `blur-${chunkIndex}.cmd`), { num, den }) : '';
  let shift = '';
  if (blur) {
    const { hpos } = blurScroll(angles[Math.floor(angles.length / 2)].yaw);
    angles = angles.map((a) => ({ ...a, yaw: normalizeAngle(a.yaw + 360 * hpos) }));
    shift = `scroll=horizontal=0:hpos=${hpos.toFixed(8)},${blur}`;
  }
  fs.writeFileSync(cmdFile, stabilizedCommands(angles, { num, den, rotStep, views }));
  const a0 = angles[0];
  if (views) ({ hfov, vfov } = views[0]);
  const stage = projectionStage(projection, width, height, fov, bulge);
  const v360 = `v360@s=input=e:output=${stage.output}:yaw=${a0.yaw.toFixed(4)}:pitch=${a0.pitch.toFixed(4)}:roll=${a0.roll.toFixed(4)}:h_fov=${hfov}:v_fov=${vfov}:w=${stage.w}:h=${stage.h}:reset_rot=1${stage.post}`;
  const chain = `${retime}setpts=PTS-STARTPTS,sendcmd=f='${filterPath(cmdFile)}',${shift}${v360},setpts=PTS-STARTPTS`;
  const args = holdInputs(src, chain, { start, width, height, threads, watermark, overlay, fade, num, den });
  args.push(...x264Args({ threads, preset, crf, num, den, frames }), out);
  await ff(args, 'pitch');
}

/**
 * Preview pan: two speedups over `renderPan`, both aimed at the same bottleneck
 * (repeated expensive seeks into the big source).
 *  1. Decode+downscale the pan's own time window ONCE into a small proxy —
 *     every subsequent seek is against that (cheap), not the source (slow).
 *  2. Only render `sampleCount` distinct angles (not one per output frame),
 *     then repeat each rendered frame to fill out the full native frame
 *     count. The output frame rate and frame count still match the hold
 *     segments, so the concat time base does not change. This only skips
 *     angles nobody will tell apart at preview size.
 */
async function renderPanPreview(src, out, {
  start, fromYaw, toYaw, fromPitch, toPitch, pitch = 0, roll = 0, hfov, vfov, projection, fov, bulge = null, width, height,
  num, den, tmp, preset, crf, sampleFps, parallel, direct = false,
  frames, index0 = 0, panFrames, seekFrame = 0, seekOrigin = 0, ff = (args) => run(FFMPEG, args), disk, panCurve, panDirection, panMoves = null,
}) {
  fromPitch = fromPitch ?? pitch;
  toPitch = toPitch ?? pitch;
  const outputFrames = frames;
  const parentFrames = panFrames ?? outputFrames;
  const chunkDur = outputFrames * (den || 1) / num;
  // The stored 2K proxy is already small enough to seek. A full source still
  // gets a per-pan window so those seeks don't land in the original file.
  let input = src;
  let framesDir;
  const proxy = !direct;
  try {
    if (proxy) {
      input = path.join(tmp, `${path.basename(out)}.proxy.mp4`);
      await ff([
        '-hide_banner', '-loglevel', 'error', '-y',
        '-threads', '2', '-filter_threads', '2',
        '-ss', String(start), '-i', src,
        '-frames:v', String(outputFrames),
        '-vf', 'scale=960:-2',
        '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p',
        input,
      ]);
      disk?.note();
    }

    let sampleCount = Math.round(chunkDur * sampleFps);
    sampleCount = Math.max(outputFrames >= 2 ? 2 : 1, sampleCount);
    sampleCount = Math.min(outputFrames, sampleCount);
    framesDir = fs.mkdtempSync(path.join(tmp, 'pan-'));

    const samples = Array.from({ length: sampleCount }, (_, i) => path.join(framesDir, `s${String(i).padStart(4, '0')}.png`));
    await runPooled(sampleCount, parallel, (i) => {
      const along = sampleCount <= 1 ? 0 : Math.round((i * (outputFrames - 1)) / (sampleCount - 1));
      const global = index0 + along;
      const { yaw, pitch: framePitch } = panPose(fromYaw, toYaw, fromPitch, toPitch, global, parentFrames, { curve: panCurve, direction: panDirection, moves: panMoves });
      const t = direct ? seekTimestamp(seekFrame + along, num, den, seekOrigin) : seekTimestamp(along, num, den);
      return ff([
        '-hide_banner', '-loglevel', 'error', '-y', '-threads', '1', '-filter_threads', '1',
        '-ss', t, '-i', input, '-frames:v', '1',
        '-vf', v360Filter(yaw, framePitch, hfov, vfov, width, height, { roll, projection, fov, bulge }),
        samples[i],
      ]);
    });
    if (proxy) {
      disk?.note();
      fs.rmSync(input, { force: true });
    }
    for (let i = 0; i < outputFrames; i++) {
      const sampleIdx = Math.min(sampleCount - 1, Math.floor((i / outputFrames) * sampleCount));
      fs.copyFileSync(samples[sampleIdx], path.join(framesDir, `f${String(i).padStart(6, '0')}.png`));
    }
    await ff([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-framerate', rateArg(num, den), '-i', path.join(framesDir, 'f%06d.png'),
      ...x264Args({ threads: 2, preset, crf, num, den, frames: outputFrames }),
      out,
    ], 'heavy');
    disk?.note();
  } finally {
    if (proxy && input !== src) fs.rmSync(input, { force: true });
    if (framesDir) fs.rmSync(framesDir, { recursive: true, force: true });
  }
}

/**
 * Render `src` through the EDL. Returns {file, cameras, segments}.
 */
export async function renderFromEdl(src, out, edl, {
  grid,
  format = 'youtube',
  yaws,
  pitches,
  rolls,
  fovs,
  projections,
  bulges,
  pitch = 0,
  fov = 100,
  width,
  height,
  preview = false,
  resolution,
  watermark,
  previewSampleFps = 4,
  proxySource = false,
  parallel = null,
  onSegment,
  signal: externalSignal,
  log,
  chunkRange = null,
  chunkSeconds = null,
  expectedChunks = null,
  expectedFrames = null,
  includeAudio = true,
  audioOut = null,
  mode = null,
  trace = null,
  stabilization = null,
  overlay = null,
  metadata = null,
  ranges = null,
  engine = null,
} = {}) {
  // A requested overlay is never dropped: without libass the render fails.
  const burnOverlay = !preview && overlay?.assFile ? overlay : null;
  if (burnOverlay) await assertOverlayAvailable();
  const size = outputSize(format, { preview, resolution });
  width ??= size.width;
  height ??= size.height;
  // Final encodes only. Preview stays ultrafast / CRF 30. Defaults stay
  // medium / 18 until a size-and-time comparison says otherwise.
  const preset = preview ? 'ultrafast' : (process.env.D360_RENDER_PRESET || 'medium');
  const crf = preview ? 30 : finalCrf(process.env.D360_RENDER_CRF);
  // Preview never watermarks. Finals stamp only when the plan says so.
  const applyWatermark = preview ? false : watermark === true;
  if (mode !== null && mode !== '360' && mode !== 'flat') throw new Error(`unknown render mode "${mode}"`);
  const flat = mode === 'flat';
  // `engine: 'gpu'` is for 360° finals: previews and flat videos render as always.
  const gpu = engine === 'gpu' && !preview && !flat;
  const view = flat
    ? { cameras: [0], pitches: [0], rolls: [0], fovs: [fov], projections: ['flat'], bulges: [bulgeOf(null)] }
    : resolveView({ grid, format, yaws, pitches, rolls, fovs, projections, bulges, pitch, fov });
  const cameras = view.cameras;
  const cellPitches = view.pitches;
  const sorted = [...edl].sort((a, b) => a.t - b.t);
  validateEdl(sorted, cameras.length);

  const info = await probe(src);
  const videoStream = info.streams.find((s) => s.codec_type === 'video');
  if (!videoStream) throw new Error(`${src} has no video stream`);
  const timing = videoTiming(videoStream);
  const { num, den, frames: totalFrames, duration } = timing;
  const seekOrigin = seekOriginSec(videoStream, info.format);
  const pixFmt = videoStream.pix_fmt || 'yuv420p';
  const audioStream = info.streams.find((s) => s.codec_type === 'audio');
  const noteArgs = (args) => { if (trace) trace.push(...(args.piped ? [args.piped.decode, args.piped.encode] : [args])); };

  const segments = planSegments(sorted, cameras, cellPitches, duration, flat, view.rolls, view.fovs, { projections: view.projections, bulges: view.bulges, ranges });

  const limits = containerLimits();
  // A bowed camera's v360 draws a larger view: budget each ffmpeg for that size.
  const drawn = segments.reduce((most, seg) => {
    if (!seg.bulge) return most;
    const reach = bulgeReach(seg.bulge, { projection: seg.projection, width, height, fov: seg.type === 'hold' ? seg.fov : seg.fromFov });
    return Math.max(most, BULGE_SUPERSAMPLE * BULGE_SUPERSAMPLE * reach.x * reach.y);
  }, 1);
  const plan = ffmpegMemoryPlan({
    cpus: limits.cpus,
    mem: limits.mem,
    width: Math.round(width * Math.sqrt(drawn)),
    height: Math.round(height * Math.sqrt(drawn)),
    pixFmt,
    maxParallel: gpu ? Math.min(parallel || gpuParallel(), gpuParallel()) : parallel,
    sourcePixels: Number(videoStream.width) * Number(videoStream.height),
  });
  const frameRanges = keptFrameRanges(ranges, num / (den || 1), totalFrames);
  const sourceFrames = frameRanges.reduce((sum, r) => sum + r.toFrame - r.fromFrame, 0);
  const chunkSec = chunkSeconds > 0 ? chunkSeconds : chunkMinSeconds(ranges ? sourceFrames * (den || 1) / num : duration, plan.cpus);
  const allChunks = planChunks(segments, { totalFrames, fps: num / (den || 1), chunkSeconds: chunkSec, ranges: frameRanges });
  // A speed ramp changes the output's length: it is what the chunks make.
  const ramped = allChunks.some((chunk) => chunk.ramp);
  const keptFrames = allChunks.reduce((sum, chunk) => sum + chunk.frames, 0);
  const keptDuration = ranges || ramped ? keptFrames * (den || 1) / num : duration;
  if (expectedChunks != null && allChunks.length !== Number(expectedChunks)) {
    throw new Error(`chunk count ${allChunks.length} does not match expected ${expectedChunks}`);
  }
  if (expectedFrames != null && totalFrames !== Number(expectedFrames)) {
    throw new Error(`frame count ${totalFrames} does not match expected ${expectedFrames}`);
  }
  let rangeFrom = 0;
  let rangeTo = allChunks.length - 1;
  if (chunkRange) {
    rangeFrom = Math.trunc(Number(chunkRange[0]));
    rangeTo = Math.trunc(Number(chunkRange[1]));
    if (!Number.isInteger(rangeFrom) || !Number.isInteger(rangeTo) || rangeFrom < 0 || rangeTo >= allChunks.length || rangeFrom > rangeTo) {
      throw new Error(`chunk_range [${chunkRange}] is outside 0..${allChunks.length - 1}`);
    }
  }
  const partRender = Boolean(chunkRange);
  const withAudio = Boolean(audioStream) && includeAudio !== false && (!partRender || includeAudio === true);
  const chunks = allChunks.slice(rangeFrom, rangeTo + 1);
  const gb = (n) => (n / GI).toFixed(2);
  log?.(`${plan.cpus} cpus, ${gb(plan.mem)} GB memory, budget ${gb(plan.budget)} GB, heavy ${gb(plan.heavy)} GB (${plan.heavyDetail}) → ${plan.heavySlots} ffmpeg, light ${gb(plan.light)} GB`);
  log?.(`chunk length ${chunkSec.toFixed(2)}s, ${chunks.length} chunks across ${segments.length} segments`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-edl-'));
  const files = new Array(chunks.length);
  let completed = 0;
  let peak = 0;
  const watch = startDiskWatch(tmp);
  const disk = { note: watch.note };

  if (stabilization) {
    if (stabilization.corrections.length !== totalFrames) {
      log?.(`stabilization: ${stabilization.corrections.length} orientation frames vs ${totalFrames} video frames (last value is held past the end)`);
    }
  }
  const pitchChunks = stabilization ? chunks.length > 0 : chunks.some((seg) => seg.type === 'pan' && !seg.yawOnly);
  if (pitchChunks) log?.(`pitch-pan per process ${gb(plan.pitch)} GB`);
  // The chunk pass and the concat that follows share this. A retry replaces
  // it. The external cancel stays wired until concat has finished.
  let encodePass = null;
  // AAC for the whole edit, started now so it overlaps the chunks. The join
  // then stream-copies it. Aborting a chunk pass does not cancel this.
  let audioAbort = null;
  let audioFile = null;
  let audioError = null;
  let audioDone = null;
  let audioLive = false;
  let audioMs = 0;
  if (withAudio) {
    audioAbort = new AbortController();
    if (externalSignal?.aborted) audioAbort.abort();
    else externalSignal?.addEventListener('abort', () => audioAbort.abort(), { once: true });
    audioFile = path.join(tmp, 'audio.m4a');
    const audioStarted = Date.now();
    audioLive = true;
    const audioCuts = ramped
      ? soundCuts(allChunks, num / (den || 1))
      : frameRanges.length > 1
        ? frameRanges.map((r) => ({ start: (r.fromFrame * (den || 1)) / num, end: (r.toFrame * (den || 1)) / num }))
        : null;
    const audioArgs = audioExtractArgs({
      src,
      out: audioFile,
      offsetSec: audioOffsetSec(videoStream, audioStream) - (audioCuts ? 0 : (frameRanges[0].fromFrame * (den || 1)) / num),
      duration: keptDuration,
      copy: false,
      cuts: audioCuts,
    });
    noteArgs(audioArgs);
    audioDone = run(FFMPEG, audioArgs, { signal: audioAbort.signal }).then(() => {
      audioLive = false;
      audioMs = Date.now() - audioStarted;
      log?.(`audio encode in ${((Date.now() - audioStarted) / 1000).toFixed(1)}s`);
    }).catch((err) => {
      audioLive = false;
      audioError = err;
    });
  }

  async function renderOne(seg, i, ff, threads) {
    const file = path.join(tmp, `seg-${String(i).padStart(3, '0')}.mp4`);
    const started = Date.now();
    const seek = seekTimestamp(seg.seekFrame, num, den, seekOrigin);
    // A ramped chunk's output frame n is at source frame index0 + at(n) for the camera's moves and shows seekFrame + pick(n).
    const at = seg.ramp ? (n) => seg.ramp.at[Math.min(n, seg.frames - 1)] : (n) => n;
    const pick = seg.ramp ? (n) => seg.ramp.picks[n] : (n) => n;
    const shared = {
      start: seek,
      seekFrame: seg.seekFrame,
      seekOrigin,
      frames: seg.frames,
      index0: seg.index0,
      panFrames: seg.panFrames,
      num,
      den,
      ...projectedFieldOfView(width, height, seg.type === 'hold' ? seg.fov : seg.fromFov, seg.projection, seg.bulge),
      projection: seg.projection,
      bulge: seg.bulge ?? null,
      fov: seg.type === 'hold' ? seg.fov : seg.fromFov,
      panCurve: seg.panCurve,
      panDirection: seg.panDirection,
      panMoves: seg.panMoves,
      retime: retimeFilter(seg.ramp, num, den),
      at,
      width,
      height,
      preset,
      crf,
      threads,
      watermark: applyWatermark,
      // The ASS file covers this part; a chunk starts that far into it.
      overlay: burnOverlay
        ? { ...burnOverlay, offsetSec: ((seg.outFrame - chunks[0].outFrame) * (den || 1)) / num }
        : null,
      ff,
    };
    if (seg.fade?.side === 'over') {
      const other = seg.fade.view;
      const corr = stabilization?.corrections;
      const clip = path.join(tmp, `over-${i}.mp4`);
      const through = {
        ...shared, ...projectedFieldOfView(width, height, other.fov, other.projection, other.bulge), projection: other.projection, fov: other.fov, bulge: other.bulge,
        preset: 'ultrafast', crf: 0, watermark: false, overlay: null,
      };
      if (corr) {
        await renderStabilized(src, clip, {
          ...through, tmp, chunkIndex: `over-${i}`, rotStep: stabilization.rotStep || 1,
          angles: viewAngles(Array.from({ length: seg.frames }, (_, n) => corr[Math.min(corr.length - 1, seg.seekFrame + n)]), () => other),
        });
      } else await renderHold(src, clip, { ...through, yaw: other.yaw, pitch: other.pitch, roll: other.roll });
      disk.note();
      shared.fade = { ...seg.fade, file: clip, index0: seg.index0, total: seg.panFrames };
    } else if (seg.fade) {
      const { view: other, frame } = seg.fade;
      const corr = stabilization?.corrections;
      const aim = corr ? viewAngles([corr[Math.min(corr.length - 1, frame)]], other)[0] : other;
      const still = path.join(tmp, `still-${i}.mp4`);
      await renderStill(src, still, {
        start: seekTimestamp(frame, num, den, seekOrigin), yaw: aim.yaw, pitch: aim.pitch, roll: aim.roll, resetRot: Boolean(corr),
        projection: other.projection, fov: other.fov, bulge: other.bulge, width, height, threads, ff,
      });
      disk.note();
      shared.fade = { ...seg.fade, file: still, index0: seg.index0, total: seg.panFrames };
    }
    if (seg.blend) {
      const pose = (n) => panPose(seg.fromYaw, seg.toYaw, seg.fromPitch ?? 0, seg.toPitch ?? seg.fromPitch ?? 0, seg.index0 + n, seg.panFrames, panExtra(seg));
      const poses = Array.from({ length: seg.frames }, (_, n) => pose(n));
      const corr = stabilization?.corrections;
      const angles = corr
        ? viewAngles(Array.from({ length: seg.frames }, (_, n) => corr[Math.min(corr.length - 1, seg.seekFrame + n)]), (n) => poses[n])
        : poses.map((p) => ({ yaw: p.yaw, pitch: p.pitch, roll: p.roll }));
      await renderTransition(src, file, {
        ...shared,
        angles,
        ps: poses.map((p) => p.p),
        weights: poses.map((p) => transitionWeight(seg.blend, seg.projection, p.p)),
        srcWidth: videoStream.width,
        srcHeight: videoStream.height,
        from: { projection: seg.projection, fov: seg.fromFov ?? FOV_DEFAULT, bulge: seg.bulge ?? null },
        to: { projection: seg.toProjection, fov: seg.toFov ?? FOV_DEFAULT, bulge: seg.toBulge ?? null },
      });
    } else if (stabilization && !seg.flat) {
      const pose = (n) => panPose(seg.fromYaw, seg.toYaw, seg.fromPitch ?? 0, seg.toPitch ?? seg.fromPitch ?? 0, seg.index0 + at(n), seg.panFrames, panExtra(seg));
      const aimAt = seg.type === 'hold'
        ? () => ({ yaw: seg.yaw, pitch: seg.pitch, roll: seg.roll })
        : pose;
      const zoomMoves = seg.type === 'pan' && fovMovesOf(seg);
      const corr = stabilization.corrections;
      const slice = Array.from({ length: seg.frames }, (_, n) => corr[Math.min(corr.length - 1, seg.seekFrame + pick(n))]);
      await renderStabilized(src, file, {
        ...shared,
        angles: viewAngles(slice, aimAt),
        views: zoomMoves
          ? Array.from({ length: seg.frames }, (_, n) => panView(width, height, seg.fromFov, seg.toFov, pose(n), seg.projection, seg.bulge))
          : null,
        rotStep: zoomMoves ? 1 : (stabilization.rotStep || 1),
        blurPx: seg.type === 'pan'
          ? panBlurPixels(pose, seg.frames, { fps: num / (den || 1), fromFov: seg.fromFov ?? FOV_DEFAULT, toFov: seg.toFov ?? FOV_DEFAULT, width, height, srcWidth: videoStream.width })
          : null,
        tmp,
        chunkIndex: i,
      });
    } else if (seg.flat && seg.type === 'hold') {
      await renderFlatHold(src, file, { ...shared, srcW: videoStream.width, srcH: videoStream.height });
    } else if (seg.type === 'hold') {
      await renderHold(src, file, { ...shared, yaw: seg.yaw, pitch: seg.pitch, roll: seg.roll });
    } else if (seg.yawOnly && !preview) {
      await renderYawPan(src, file, {
        ...shared,
        srcW: videoStream.width,
        fromYaw: seg.fromYaw,
        toYaw: seg.toYaw,
        pitch: seg.fromPitch ?? 0,
        roll: seg.fromRoll ?? 0,
        tmp,
        chunkIndex: i,
      });
    } else if (seg.yawOnly && preview && !seg.ramp) {
      await renderPanPreview(src, file, {
        ...shared,
        fromYaw: seg.fromYaw,
        toYaw: seg.toYaw,
        fromPitch: seg.fromPitch,
        toPitch: seg.toPitch,
        roll: seg.fromRoll ?? 0,
        tmp,
        sampleFps: previewSampleFps,
        parallel: plan.lightSlots,
        direct: proxySource,
        disk,
      });
    } else {
      await renderPitchPan(src, file, {
        ...shared,
        srcW: videoStream.width,
        fromYaw: seg.fromYaw,
        toYaw: seg.toYaw,
        fromPitch: seg.fromPitch ?? 0,
        toPitch: seg.toPitch ?? 0,
        fromRoll: seg.fromRoll ?? 0,
        toRoll: seg.toRoll ?? 0,
        fromFov: seg.fromFov ?? FOV_DEFAULT,
        toFov: seg.toFov ?? FOV_DEFAULT,
        tmp,
        chunkIndex: i,
      });
    }
    files[i] = file;
    completed += 1;
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const kind = seg.fade ? `${seg.fade.kind}${stabilization ? ' stab' : ''}` : seg.blend ? `${seg.blend}${stabilization ? ' stab' : ''}` : stabilization && !seg.flat ? `${seg.type} stab` : seg.flat ? 'hold fit' : (seg.type === 'pan' ? (seg.yawOnly ? 'pan yaw' : 'pan pitch') : seg.type);
    const absolute = rangeFrom + i;
    log?.(`chunk ${absolute + 1}/${allChunks.length} ${kind} ${seg.frames}f in ${seconds}s`);
    onSegment?.(seg, i, chunks.length, completed);
  }

  async function runPass(maxParallel) {
    // Halve heavySlots on an out-of-memory retry. That is the memory-budget
    // slot count, not the raw core cap.
    await runChunkPass({
      signal: externalSignal,
      releasePrevious: () => encodePass?.release(),
      onPass: (pass) => { encodePass = pass; },
      slotCount: plan.heavySlots,
      maxParallel,
      audioLive: () => audioLive,
      onPeak: (n) => { peak = Math.max(peak, n); },
      items: chunks,
      done: files,
      openLimiter: (slots, pass) => createFfmpegLimiter({
        budget: plan.budget,
        costs: { heavy: plan.heavy, light: plan.light, pitch: plan.pitch },
        maxParallel: slots,
        signal: pass.signal,
        measureRss: ffmpegRssBytes,
        exec: (args) => {
          noteArgs(args);
          if (flat && (args.piped || args.some((arg) => String(arg).includes('v360')))) {
            throw new Error('flat render must not use v360');
          }
          if (!gpu) return runFfmpeg(args, { signal: pass.signal });
          const onGpu = args.piped
            ? { piped: { ...args.piped, decode: gpuArgs(args.piped.decode, src), encode: gpuArgs(args.piped.encode, src) } }
            : gpuArgs(args, src);
          return runFfmpeg(onGpu, { signal: pass.signal }, gpuFfmpeg());
        },
      }),
      runOne: async ({ item, index, slots, limiter }) => {
        const threads = heavyThreadCount(plan.cpus, slots);
        await retryChunk(() => renderOne(item, index, limiter.run.bind(limiter), threads), log);
      },
    });
  }

  try {
    await withOomRetry({ slots: plan.heavySlots, log, run: runPass });

    const listFile = path.join(tmp, 'list.txt');
    fs.writeFileSync(listFile, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
    fs.mkdirSync(path.dirname(out), { recursive: true });

    if (withAudio) {
      const step = Date.now();
      await audioDone;
      const waited = (Date.now() - step) / 1000;
      if (audioError) throw audioError;
      if (waited >= 0.05) log?.(`waited ${waited.toFixed(1)}s for audio`);
    }
    let step = Date.now();
    peak = Math.max(peak, 1);
    const muxAudio = partRender ? null : audioFile;
    const concatArgs = concatFaststartArgs({ listFile, audioFile: muxAudio, out, metadata: partRender || preview ? null : metadata });
    noteArgs(concatArgs);
    await run(FFMPEG, concatArgs, { signal: encodePass?.signal });
    encodePass?.release();
    encodePass = null;
    const concatMs = Date.now() - step;
    log?.(`concat + faststart in ${(concatMs / 1000).toFixed(1)}s`);
    step = Date.now();
    const partFrames = chunks.reduce((sum, chunk) => sum + chunk.frames, 0);
    const expectFrames = partRender ? partFrames : keptFrames;
    const expectDuration = partRender ? partFrames * (den || 1) / num : keptDuration;
    await assertOutputVideo(out, {
      frames: expectFrames,
      duration: expectDuration,
      fps: num / (den || 1),
      chunks: chunks.length,
      what: partRender ? 'render part' : 'render',
      durationName: partRender ? 'part duration' : 'edit duration',
    });
    log?.(`frame check in ${((Date.now() - step) / 1000).toFixed(1)}s`);
    if (audioOut && audioFile && fs.existsSync(audioFile)) fs.copyFileSync(audioFile, audioOut);
    watch.note();
    for (const file of files) fs.rmSync(file, { force: true });
    fs.rmSync(listFile, { force: true });

    return {
      file: out,
      cameras,
      segments,
      chunkSeconds: chunkSec,
      chunks: allChunks.length,
      partChunks: chunks.length,
      frames: expectFrames,
      totalFrames,
      chunkRange: [rangeFrom, rangeTo],
      peak,
      peakDisk: watch.peakDisk,
      peakMem: watch.peakMem,
      audioMs,
      concatMs,
    };
  } finally {
    encodePass?.release();
    watch.stop();
    audioAbort?.abort();
    await audioDone;
    log?.(`peak concurrent ffmpeg: ${peak}`);
    if (watch.peakMem) log?.(`peak memory ${(watch.peakMem / GI).toFixed(2)} GB`);
    log?.(`peak disk ${(watch.peakDisk / GI).toFixed(2)} GB`);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * A part built with -copyts keeps its place in the clip as its start time, and
 * concat can turn that into a gap. Copies such a part to start at zero; a part
 * that already does is returned as it is. Also gives the part's length from
 * its frames at `fps`, or null when it does not say how many it has.
 */
async function zeroStartPart(file, dir, index, fps, signal) {
  const info = await probe(file);
  const video = info.streams?.find((stream) => stream.codec_type === 'video');
  const counted = Number(video?.nb_frames);
  const seconds = Number.isInteger(counted) && counted > 0 && fps > 0 ? counted / fps : null;
  const start = Number(video?.start_time ?? info.format?.start_time);
  if (!(Math.abs(start) > 0.001)) return { file, seconds };
  const zeroed = path.join(dir, `part-${index}.mp4`);
  await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-map', '0:v:0', '-c', 'copy', zeroed], { signal });
  return { file: zeroed, seconds };
}

/**
 * Stream-copy part files, mux audio once, faststart, and check the edit. Each
 * part's length goes in the concat list: left to the container's own figure,
 * a part a little over its frames pushes every later part late. A failed check
 * is `finalCheck`: the same parts would fail it again.
 */
export async function joinRenderParts(partFiles, out, { audioFile = null, frames, duration, fps, chunks = 0, signal, log, metadata = null } = {}) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(out), '.d360-join-'));
  const started = Date.now();
  try {
    const listFile = path.join(tmp, 'list.txt');
    const parts = await Promise.all(partFiles.map((file, index) => zeroStartPart(file, tmp, index, fps, signal)));
    fs.writeFileSync(listFile, parts.map(({ file, seconds }) => `file '${file.replace(/'/g, "'\\''")}'${seconds ? `\nduration ${seconds.toFixed(6)}` : ''}`).join('\n') + '\n');
    await run(FFMPEG, concatFaststartArgs({ listFile, audioFile, out, metadata }), { signal });
    await assertOutputVideo(out, { frames, duration, fps, chunks, what: 'joined render', durationName: 'edit duration' }).catch((e) => {
      e.finalCheck = true;
      throw e;
    });
    log?.(`join in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return { file: out, frames };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

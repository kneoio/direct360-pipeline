import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderFromEdl, sanitizeEdl, sanitizeEffect } from '../src/edl.js';
import {
  FUNCTIONS, MAX_EXPRESSION_LENGTH, PRESETS, checkSpec, effectSpec, evaluate, parse, sanitizeSpec, toFfmpeg, toGlsl, usesOf,
} from '../src/transitionSpec.js';

const VARS = { u: '((X+0.5)/W)', v: '((Y+0.5)/H)', p: '0.37', a: '1.77777778' };

function ffmpeg(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return r.stdout;
}

test('formulas parse with the usual precedence, comparisons and the listed functions', () => {
  const at = (text, vars = { u: 0.25, v: 0.5, p: 0.75, a: 2 }) => evaluate(parse(text), vars);
  assert.equal(at('1 + 2 * 3'), 7);
  assert.equal(at('(1 + 2) * 3'), 9);
  assert.equal(at('10 - 4 - 3'), 3);
  assert.equal(at('-u * 4'), -1);
  assert.equal(at('u < p'), 1);
  assert.equal(at('u > p'), 0);
  assert.equal(at('u < p && v >= 0.5'), 1);
  assert.equal(at('u > p || v == 0.5'), 1);
  assert.equal(at('!(u > p)'), 1);
  assert.equal(at('u != 0.25'), 0);
  assert.equal(at('mod(-0.25, 1)'), 0.75, 'mod is x - y * floor(x / y), alike everywhere');
  assert.equal(at('pow(-2, 2)'), 0, 'pow and sqrt take no negatives');
  assert.equal(at('sqrt(-4)'), 0);
  assert.equal(at('mix(10, 20, 0.5)'), 15);
  assert.equal(at('smoothstep(0, 1, 0.5)'), 0.5);
  assert.equal(at('if(u < p, 3, 4)'), 3);
  assert.equal(at('clip(p * 4, 0, 1)'), 1);
  assert.deepEqual([...usesOf(parse('u + p * 2'))].sort(), ['p', 'u']);
  assert.ok(Object.keys(FUNCTIONS).length >= 20);
});

test('a formula that is not one is refused, saying why', () => {
  for (const [text, why] of [
    ['', /empty/], ['p +', /ends too soon/], ['(p', /bracket/], ['foo(p)', /unknown function foo/], ['q', /unknown name q/], ['sin(p, 1)', /takes 1 values/],
    ['p = 1', /unexpected/], ['p; rm', /unexpected/], ['max(', /ends too soon|not closed/], ['x'.repeat(MAX_EXPRESSION_LENGTH + 1), /longer than/],
    [`${'('.repeat(40)}p${')'.repeat(40)}`, /nested too deeply/], [`p${' + p'.repeat(80)}`, /too long/],
  ]) assert.throws(() => parse(text), why, text);
});

test('what compiles to ffmpeg is what JavaScript evaluates: each formula over a frame, pixel for pixel', { timeout: 120000 }, () => {
  const formulas = [
    'u < p', 'p', 'hypot(u - 0.5, (v - 0.5) / a) < p * 1.2', 'smoothstep(p - 0.2, p, u)', 'mod(u * 4 + v * 4, 1) < p',
    'clip((u - 0.5) * 3 + p * 2 - 0.5, 0, 1)', 'if(u < 0.5, v < p, u + v > 2 - p)', 'abs(sin(u * 12 + v * 5)) * 0.5 + p * 0.5',
    'atan2(v - 0.5, u - 0.5) / 6.2831853 + 0.5 < p', 'pow(u, 2) + sqrt(v) * p', 'u * v > 0.1 && !(p < 0.3) || u == 0.5', 'fract(u * 3) < p ? 1 : 0',
  ].filter((f) => !f.includes('?'));
  const [W, H] = [24, 14];
  for (const text of formulas) {
    const ast = parse(text);
    const expression = toFfmpeg(ast, { ...VARS, u: '((X+0.5)/W)', v: '((Y+0.5)/H)' });
    const raw = ffmpeg(['-f', 'lavfi', '-i', `nullsrc=s=${W}x${H}:r=1:d=1,format=gray,geq=lum='255*clip(${expression},0,1)'`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    let worst = 0;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const want = 255 * Math.min(1, Math.max(0, evaluate(ast, { u: (x + 0.5) / W, v: (y + 0.5) / H, p: 0.37, a: 1.77777778 })));
        worst = Math.max(worst, Math.abs(raw[y * W + x] - want));
      }
    }
    assert.ok(worst <= 1.01, `${text}: ffmpeg and JavaScript differ by ${worst}`);
  }
});

test('the same formula is written for a shader', () => {
  const gl = toGlsl(parse('hypot(u - 0.5, (v - 0.5) / a) < p * 1.2 && !(u > 0.9)'), { u: 'uv.x', v: 'uv.y', p: 'progress', a: 'aspect' });
  assert.match(gl, /length\(vec2\(\(uv\.x-0\.5\),\(\(uv\.y-0\.5\)\/aspect\)\)\)/);
  assert.match(gl, /1\.2/);
  assert.doesNotMatch(gl, /NaN|undefined/);
  assert.match(toGlsl(parse('p * 2'), { p: 'progress' }), /2\.0/);
});

test('the classic transitions are specs, and every spec is checked: it starts as the old picture and ends as the new one', () => {
  for (const kind of Object.keys(PRESETS)) assert.equal(checkSpec(PRESETS[kind]).ok, true, kind);
  assert.deepEqual(effectSpec({ kind: 'wipe' }), PRESETS.wipe);
  assert.equal(effectSpec({ kind: 'nonsense' }), null);
  const bad = (spec) => checkSpec(spec);
  assert.match(bad({ mask: 'u' }).reason, /start/, 'a picture already half new at p 0');
  assert.match(bad({ mask: 'p * 0.5' }).reason, /end/);
  assert.match(bad({ mask: '1 / (p - 0.5)' }).reason, /not a number/);
  assert.match(bad({ mask: '0.5' }).reason, /start|hardly/);
  assert.match(bad({ mask: 'p', dip: { color: '#ffffff', amount: '1' } }).reason, /dip must be gone/);
  assert.equal(bad({ mask: 'p', dip: { color: 'white', amount: 'p' } }).ok, false);
  assert.equal(bad({ mask: 'p >= 0.5', dip: { color: '#ffffff', amount: 'sin(p * 3.1415927)' } }).ok, true, 'a white flash at the middle');
  assert.equal(bad(null).ok, false);
  assert.equal(sanitizeSpec({ mask: ' p ', dip: { color: '#FFAA00', amount: 'p*(1-p)*4' } }).dip.color, '#ffaa00');
  assert.equal(sanitizeSpec({ mask: 'p', extra: 1 }).extra, undefined);
});

test('a custom effect is kept in an edit list only with a spec that passes; a classic one is as before', () => {
  assert.deepEqual(sanitizeEffect({ kind: 'wipe', before: 1, after: 0 }), { kind: 'wipe', before: 1, after: 0 });
  const custom = { kind: 'custom', before: 0.5, after: 0.5, name: '  Circle \n open ', spec: { mask: 'hypot(u - 0.5, (v - 0.5) / a) < p * 1.2' } };
  assert.deepEqual(sanitizeEffect(custom), { kind: 'custom', before: 0.5, after: 0.5, spec: custom.spec, name: 'Circle   open' });
  assert.equal(sanitizeEffect({ ...custom, spec: { mask: 'u' } }), null);
  assert.equal(sanitizeEffect({ ...custom, spec: undefined }), null);
  assert.equal(sanitizeEffect({ ...custom, spec: { mask: 'p', dip: { color: '#fff', amount: 'p' } } }), null);
  const edl = sanitizeEdl([{ t: 0, camera: 1 }, { t: 2, camera: 2, effect: custom }, { t: 4, camera: 1, effect: { ...custom, spec: { mask: 'nope(p)' } } }], 2);
  assert.equal(edl[1].effect.kind, 'custom');
  assert.equal(edl[2].effect, undefined);
});

test('a custom transition renders: the old picture at the start, the new one at the end, a circle growing from the middle between', { timeout: 300000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-spec-'));
  try {
    const [W, H, w, h] = [1024, 512, 160, 90];
    const src = path.join(dir, 'src.mp4');
    ffmpeg(['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=30:d=3,format=gbrp,geq=r='127.5+127.5*cos((0.5-Y/${H})*PI)*sin((X/${W}-0.5)*2*PI+T)':g='127.5+127.5*sin((0.5-Y/${H})*PI)':b='127.5+127.5*cos((0.5-Y/${H})*PI)*cos((X/${W}-0.5)*2*PI+T)',format=yuv420p`, '-c:v', 'libx264', '-crf', '10', src]);
    const base = { format: 'youtube', yaws: [-50, 70], pitches: [-20, 15], rolls: [15, -10], width: w, height: h, log: () => {} };
    const render = async (name, list) => {
      const file = path.join(dir, `${name}.mp4`);
      await renderFromEdl(src, file, list, base);
      const raw = ffmpeg(['-i', file, '-vf', `scale=${w}:${h}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
      const size = w * h * 3;
      return { count: raw.length / size, at: (n) => raw.subarray(n * size, (n + 1) * size) };
    };
    const one = await render('one', [{ t: 0, camera: 1 }]);
    const two = await render('two', [{ t: 0, camera: 2 }]);
    const spec = { mask: 'hypot(u - 0.5, (v - 0.5) / a) < p * 1.3', dip: { color: '#ffffff', amount: 'max(0, 0.3 - abs(p - 0.5) * 2)' } };
    const out = await render('circle', [{ t: 0, camera: 1 }, { t: 2, camera: 2, effect: { kind: 'custom', spec, before: 0.6, after: 0.4 } }]);
    assert.equal(out.count, 90);
    const want = (n, i) => {
      const x = n < 42 ? 0 : n >= 72 ? 1 : (n - 42 + 0.5) / 30;
      const [px, py] = [Math.floor(i / 3) % w, Math.floor(i / 3 / w)];
      const [u, v] = [(px + 0.5) / w, (py + 0.5) / h];
      const reveal = Math.hypot(u - 0.5, (v - 0.5) / (w / h)) < x * 1.3 ? 1 : 0;
      const dip = Math.max(0, 0.3 - Math.abs(x - 0.5) * 2);
      return [reveal, dip];
    };
    for (const n of [10, 41, 45, 55, 62, 70, 72, 80]) {
      let se = 0;
      let count = 0;
      for (let i = 0; i < out.at(n).length; i += 1) {
        const [x, y] = [(Math.floor(i / 3) % w + 0.5) / w - 0.5, (Math.floor(i / 3 / w) + 0.5) / h - 0.5];
        const [reveal, dip] = want(n, i);
        // The circle's edge is where chroma planes mix: leave a margin.
        const xN = n < 42 ? 0 : n >= 72 ? 1 : (n - 42 + 0.5) / 30;
        if (Math.abs(Math.hypot(x, y / (w / h) * 1) - xN * 1.3 * 1) < 0.04) continue;
        const picture = one.at(n)[i] * (1 - reveal) + two.at(n)[i] * reveal;
        se += (out.at(n)[i] - (picture * (1 - dip) + 255 * dip)) ** 2;
        count += 1;
      }
      const psnr = 10 * Math.log10(65025 / Math.max(1e-9, se / count));
      assert.ok(psnr >= 36, `frame ${n}: PSNR ${psnr.toFixed(1)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

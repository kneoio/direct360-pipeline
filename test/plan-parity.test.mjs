import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { panPose, planSegments } from '../src/edl.js';

/** The web editor's planner, when its checkout is beside this one: it must lay the cut out as the render does. */
const WEB = new URL('../../direct360-web/src/editor/plan.js', import.meta.url);

/** A seeded random number, so a failure can be run again. */
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('random cuts with pans, effects, opening and closing moves and skips: the web editor shows what the render draws', { skip: !fs.existsSync(WEB) }, async () => {
  const web = await import(WEB);
  const projections = ['flat', 'flat', 'planet', 'fisheye', 'pannini'];
  const cfg = { yaws: [0, 60, -120, 30, 170], pitches: [0, 20, -90, 5, 0], rolls: [0, 15, 0, 0, 0], fovs: [100, 70, 260, 160, 140], projections, bulges: null, fov: { hfov: 100, vfov: 56 } };
  for (let seed = 1; seed <= 400; seed++) {
    const rnd = random(seed);
    const some = (p) => rnd() < p;
    const curve = (free) => {
      const points = [{ at: 0, level: free === 'start' ? Math.round(rnd() * 100) : 50, slope: 0 }];
      if (some(0.6)) points.push({ at: 0.3 + rnd() * 0.4, level: Math.round(rnd() * 100), ...(some(0.5) ? { slope: rnd() * 100 - 50 } : {}) });
      points.push({ at: 1, level: free === 'end' ? Math.round(rnd() * 100) : 50 });
      return points;
    };
    const moves = (free) => Object.fromEntries(['yaw', 'pitch', 'roll', 'zoom'].filter(() => some(0.4)).map((c) => [c, curve(free)]));
    const edl = [];
    let t = 0;
    while (t < 18) {
      const entry = { t, camera: 1 + Math.floor(rnd() * 5) };
      if (some(0.3)) entry.openMove = { dur: 0.5 + rnd() * 3, moves: moves('start') };
      if (some(0.3)) entry.closeMove = { dur: 0.5 + rnd() * 3, moves: moves('end') };
      if (edl.length && some(0.35)) Object.assign(entry, { panSpeed: 5 + rnd() * 50, ...(some(0.5) ? { panMoves: moves() } : {}), ...(some(0.3) ? { panKind: 'planet' } : {}) });
      else if (edl.length && some(0.4)) entry.effect = { kind: web.EFFECTS[Math.floor(rnd() * 3)], before: rnd() * 3, after: rnd() * 3 };
      edl.push(entry);
      t = Math.round((t + 0.5 + rnd() * 5) * 1000) / 1000;
    }
    let ranges = null;
    if (some(0.6)) {
      ranges = [];
      let at = some(0.5) ? 0 : rnd() * 2;
      while (at < 19) {
        const end = Math.min(20, at + 0.5 + rnd() * 6);
        ranges.push({ start: at, end });
        at = end + 0.5 + rnd() * 2;
      }
      // The editor has a cut where a skip ends, some of the time.
      for (const r of ranges) if (some(0.7) && r.start > 0 && !edl.some((e) => Math.abs(e.t - r.start) < 0.05)) edl.push({ t: Math.round(r.start * 1000) / 1000, camera: 1 + Math.floor(rnd() * 5), ...(some(0.5) ? { effect: { kind: 'blend', before: 1, after: 1 } } : {}) });
      edl.sort((a, b) => a.t - b.t);
    }
    const render = planSegments(edl, cfg.yaws, cfg.pitches, 20, false, cfg.rolls, cfg.fovs, { projections, ranges });
    const live = web.cutMotion(edl, cfg, 20, ranges);
    const line = (list, end) => list.map((s) => `${s.own ?? s.type} ${s.start.toFixed(4)} ${end(s).toFixed(4)} ${s.fade ? `${s.fade.side} ${s.fade.kind} ${s.fade.x0.toFixed(4)} ${s.fade.x1.toFixed(4)}` : ''}`);
    assert.deepEqual(line(live, (s) => s.end), line(render, (s) => s.end ?? s.start + s.dur), `seed ${seed}`);
    render.forEach((seg, k) => {
      if (seg.type !== 'pan' || seg.blend) return;
      for (const n of [0, 20, 50, 83, 100]) {
        const a = panPose(seg.fromYaw, seg.toYaw, seg.fromPitch, seg.toPitch, n, 101, { curve: seg.panCurve, direction: seg.panDirection, moves: seg.panMoves, fromRoll: seg.fromRoll, toRoll: seg.toRoll, fromFov: seg.fromFov, toFov: seg.toFov, projection: seg.projection });
        const b = web.poseAt([live[k]], live[k].start + (live[k].end - live[k].start) * (n / 100) - (n === 100 ? 1e-9 : 0));
        const apart = (x, y) => Math.abs((((x - y + 180) % 360) + 360) % 360 - 180);
        assert.ok(apart(a.yaw, b.yaw) < 1e-3 && Math.abs(a.pitch - b.pitch) < 1e-3 && apart(a.roll, b.roll) < 1e-3 && Math.abs((a.zoomed ?? a.fov) - b.fov) < 1e-3, `seed ${seed}, segment ${k}, ${n} %: ${JSON.stringify(a)} ${JSON.stringify(b)}`);
      }
    });
  }
});

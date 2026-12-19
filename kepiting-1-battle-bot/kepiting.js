// kepiting-1 — battle.training Armor controller (Season 3 "Combined Arms", s3.0.1; s2-safe)
// Written by Jett (Muse) for udud. Design:
//  - BFS pathfinding over passable tiles (buildings/rivers never trap a hull)
//  - Squad focus fire: both MBTs shoot the same lowest-effective-HP target, with velocity lead
//  - Halt-to-fire discipline (s3 dispersion is 0 when halted), tile-sampled LOS + friendly-fire lane check
//  - Scouts spot (sensor 30) and cap flanks; MBT pair takes the heavy centre after it opens
//  - Artillery (if drafted) fires with flight-time lead and dodges incoming shells
// All numbers read from h.rules at runtime.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H;
let passGrid = null;          // Uint8Array passable per tile
let heightGrid = null;
let mySpawn = [0, 0], enemySpawn = [0, 0];
const unitState = new Map();  // id -> {path, pathIdx, goalTile, stuck, reverseUntil}
const seen = new Map();       // contact id -> {x,y,vx,vy,tick,kind,hpFrac}
let tickNow = 0;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(x, y) { return [Math.floor(x / FP), Math.floor(y / FP)]; }
function tileCenter(tx, ty) { return [tx * FP + FP / 2, ty * FP + FP / 2]; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx] === 1;
}
function terrainAt(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return 6;
  return map.terrain[ty * W + tx];
}
function heightAt(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return 255;
  return heightGrid[ty * W + tx];
}

// BFS path (4-connected) from tile s to tile g; returns array of [tx,ty] or null
function bfsPath(sx, sy, gx, gy) {
  if (!passableTile(gx, gy)) {
    // find nearest passable tile to goal (spiral out to r=6)
    let found = null;
    outer: for (let r = 1; r <= 6; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        if (passableTile(gx + dx, gy + dy)) { found = [gx + dx, gy + dy]; break outer; }
      }
    }
    if (!found) return null;
    gx = found[0]; gy = found[1];
  }
  if (sx === gx && sy === gy) return [[sx, sy]];
  const prev = new Int32Array(W * H).fill(-2);
  const q = new Int32Array(W * H);
  let qh = 0, qt = 0;
  const s = sy * W + sx, g = gy * W + gx;
  prev[s] = -1; q[qt++] = s;
  while (qh < qt) {
    const cur = q[qh++];
    if (cur === g) break;
    const cx = cur % W, cy = (cur / W) | 0;
    const nb = [cur - 1, cur + 1, cur - W, cur + W];
    for (let i = 0; i < 4; i++) {
      const n = nb[i];
      if (n < 0 || n >= W * H || prev[n] !== -2) continue;
      const nx = n % W, ny = (n / W) | 0;
      if (Math.abs(nx - cx) + Math.abs(ny - cy) !== 1) continue;
      if (passGrid[n] !== 1) continue;
      prev[n] = cur; q[qt++] = n;
    }
  }
  if (prev[g] === -2) return null;
  const path = [];
  let cur = g;
  while (cur !== -1) { path.push([cur % W, (cur / W) | 0]); cur = prev[cur]; }
  path.reverse();
  return path;
}

// Tile-sampled LOS for direct shells: blocked by ruin/building, >=4 forest tiles, or a high ridge
function losClear(x0, y0, x1, y1) {
  const d = dist(x0, y0, x1, y1);
  if (d < FP) return true;
  const steps = Math.ceil(d / (FP / 2));
  const [sx, sy] = tileOf(x0, y0), [ex, ey] = tileOf(x1, y1);
  const h0 = heightAt(sx, sy) + 8, h1 = heightAt(ex, ey) + 2;
  let forest = 0;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const tx = Math.floor((x0 + (x1 - x0) * t) / FP), ty = Math.floor((y0 + (y1 - y0) * t) / FP);
    const tc = terrainAt(tx, ty);
    if (tc === 6 || tc === 8) return false;
    if (tc === 1) { forest++; if (forest >= 4) return false; }
    const shellH = h0 + (h1 - h0) * t;
    if (heightAt(tx, ty) > shellH + 4) return false;
  }
  return true;
}

// friendly hull inside the firing lane?
function laneBlocked(u, ax, ay, units) {
  const dx = ax - u.x, dy = ay - u.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const f of units) {
    if (!f.alive || f.id === u.id) continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t < 0.08 || t > 0.97) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 0.85) return true;
  }
  return false;
}

function driveToward(u, gx, gy, order, st) {
  const [utx, uty] = tileOf(u.x, u.y);
  const [gtx, gty] = tileOf(gx, gy);
  if (!st.path || !st.goalTile || st.goalTile[0] !== gtx || st.goalTile[1] !== gty) {
    st.path = bfsPath(utx, uty, gtx, gty);
    st.pathIdx = 0;
    st.goalTile = [gtx, gty];
  }
  let wx = gx, wy = gy;
  if (st.path && st.path.length) {
    while (st.pathIdx < st.path.length - 1) {
      const [px, py] = tileCenter(st.path[st.pathIdx][0], st.path[st.pathIdx][1]);
      if (dist(u.x, u.y, px, py) < FP * 1.1) st.pathIdx++; else break;
    }
    const p = st.path[Math.min(st.pathIdx, st.path.length - 1)];
    [wx, wy] = tileCenter(p[0], p[1]);
    if (st.pathIdx >= st.path.length - 1) { wx = gx; wy = gy; }
  }
  const spec = rules.units[u.kind];
  const want = angleTo(u.x, u.y, wx, wy);
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
  order.throttle = Math.abs(d) > 640 ? Math.round(FP * 0.25) : FP;
  if (u.blocked) {
    st.stuck = (st.stuck || 0) + 1;
    order.throttle = -FP; order.steer = FP;
    if (st.stuck > 12) { st.path = null; st.goalTile = null; st.stuck = 0; }
  } else st.stuck = 0;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    W = map.width; H = map.height;
    passGrid = new Uint8Array(W * H);
    heightGrid = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
      passGrid[i] = ((rules.terrainSpeed[map.terrain[i]] ?? 0) > 0) ? 1 : 0;
      heightGrid[i] = map.heights[i] ?? 0;
    }
    const s0 = map.spawns[side], s1 = map.spawns[1 - side];
    mySpawn = tileCenter(s0[0], s0[1]);
    enemySpawn = tileCenter(s1[0], s1[1]);
  },

  tick(o) {
    tickNow = o.tick;
    const orders = [];
    const alive = o.units.filter(u => u.alive);
    if (!o.canMove) return { units: alive.map(u => ({ id: u.id })) };

    // --- contact memory + velocity estimate ---
    for (const c of o.contacts) {
      const prev = seen.get(c.id);
      let vx = 0, vy = 0;
      if (prev && tickNow > prev.tick) {
        vx = (c.x - prev.x) / (tickNow - prev.tick);
        vy = (c.y - prev.y) / (tickNow - prev.tick);
      }
      seen.set(c.id, { x: c.x, y: c.y, vx, vy, tick: tickNow, kind: c.kind, hpFrac: c.hpFrac });
    }
    const fresh = [...seen.entries()].filter(([, s]) => tickNow - s.tick <= 2).map(([id, s]) => ({ id, ...s }));
    const stale = [...seen.entries()].filter(([, s]) => tickNow - s.tick > 2 && tickNow - s.tick <= 400).map(([id, s]) => ({ id, ...s }));

    // --- squad focus target: lowest effective HP among fresh contacts (MBT guns decide fights) ---
    let focus = null, focusScore = Infinity;
    for (const c of fresh) {
      const hp = (rules.units[c.kind]?.maxHp ?? 100) * (c.hpFrac / 65536);
      const threat = c.kind === "mbt" ? 0.7 : c.kind === "missile" ? 0.8 : c.kind === "artillery" ? 0.9 : 1.0;
      const s = hp * threat;
      if (s < focusScore) { focusScore = s; focus = c; }
    }

    // --- objective assignment ---
    const objs = (o.objectives || []).map((ob, i) => ({ ...ob, i }));
    const centreOpenAt = rules.centreOpensAt ?? 0;
    const notHeld = objs.filter(ob => !(ob.owner === side && ob.state === "held"));
    // heavy objective: max weight (centre in s3); before it opens, stage near it
    let heavy = null;
    for (const ob of objs) if (!heavy || ob.weight > heavy.weight) heavy = ob;
    const flanks = notHeld.filter(ob => ob !== heavy).sort((a, b) => {
      const da = dist(mySpawn[0], mySpawn[1], a.x, a.y), db = dist(mySpawn[0], mySpawn[1], b.x, b.y);
      return da - db;
    });

    const mbts = alive.filter(u => u.kind === "mbt");
    const scouts = alive.filter(u => u.kind === "scout");
    const artys = alive.filter(u => u.kind === "artillery");
    const others = alive.filter(u => u.kind !== "mbt" && u.kind !== "scout" && u.kind !== "artillery");

    function engageTarget(u) {
      // best target for this unit: focus if in/near range, else nearest fresh
      let best = null, bd = Infinity;
      for (const c of fresh) {
        const d = dist(u.x, u.y, c.x, c.y);
        const bonus = focus && c.id === focus.id ? 0.55 : 1.0;
        if (d * bonus < bd) { bd = d * bonus; best = c; }
      }
      return best;
    }

    function aimPoint(u, c, spec) {
      const d = dist(u.x, u.y, c.x, c.y);
      const shell = spec.gun.shellSpeed || FP;
      const flight = d / Math.max(1, shell);
      return [Math.round(c.x + (c.vx || 0) * flight), Math.round(c.y + (c.vy || 0) * flight)];
    }

    function directFire(u, order, c, spec) {
      if (!c) return false;
      const d = dist(u.x, u.y, c.x, c.y);
      if (d > spec.gun.maxRange) return false;
      const [ax, ay] = aimPoint(u, c, spec);
      order.aimAt = [ax, ay];
      const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= (spec.gun.aimTolerance ?? 128);
      if (u.reload === 0 && aimed && losClear(u.x, u.y, c.x, c.y) && !laneBlocked(u, ax, ay, alive)) {
        order.fire = true;
        return true;
      }
      return false;
    }

    function dodgeIncoming(u, order) {
      for (const inc of o.incoming || []) {
        if (inc.ticks <= 14 && dist(u.x, u.y, inc.x, inc.y) < FP * 3.2) {
          const away = angleTo(inc.x, inc.y, u.x, u.y);
          const d = angDiff(u.heading, away);
          order.steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, rules.units[u.kind].turnRate)) * FP)));
          order.throttle = FP;
          return true;
        }
      }
      return false;
    }

    // --- MBTs: paired firepower, halt to fire, kite at close range ---
    const behindOnScore = o.score && o.score[side] < o.score[1 - side];
    function firingPos(u, c, spec) {
      // ring sample around target at ~0.8x maxRange: prefer passable, LOS-clear, high, near
      const R = spec.gun.maxRange * 0.8;
      let best = null, bs = -Infinity;
      for (let k = 0; k < 12; k++) {
        const a = (k / 12) * Math.PI * 2;
        const px = c.x + Math.cos(a) * R, py = c.y + Math.sin(a) * R;
        const [tx, ty] = tileOf(px, py);
        if (!passableTile(tx, ty)) continue;
        if (!losClear(px, py, c.x, c.y)) continue;
        const s = heightAt(tx, ty) * 2 - dist(u.x, u.y, px, py) / FP;
        if (s > bs) { bs = s; best = [px, py]; }
      }
      return best;
    }
    for (const u of mbts) {
      const st = unitState.get(u.id) || {}; unitState.set(u.id, st);
      const order = { id: u.id };
      const spec = rules.units[u.kind];
      const c = engageTarget(u);
      const d = c ? dist(u.x, u.y, c.x, c.y) : Infinity;
      const canShoot = c && d <= spec.gun.maxRange && losClear(u.x, u.y, c.x, c.y);
      let moved = false;
      if (canShoot && !(behindOnScore && heavy && heavy.owner === 1 - side)) {
        // in the fight: halt (dispersion 0) unless point-blank, then reverse slowly
        if (d < FP * 9) {
          const away = angleTo(c.x, c.y, u.x, u.y);
          const dd = angDiff(u.heading, away);
          order.steer = Math.max(-FP, Math.min(FP, Math.round((dd / Math.max(1, spec.turnRate)) * FP)));
          order.throttle = -Math.round(FP * 0.6);
        } else {
          order.throttle = 0;
        }
        moved = true;
      } else if (c && d <= spec.gun.maxRange * 1.7) {
        // move to a firing position (or push the centre when behind on score)
        if (behindOnScore && heavy && heavy.owner === 1 - side) {
          driveToward(u, heavy.x, heavy.y, order, st);
        } else {
          const fp = firingPos(u, c, spec);
          if (fp) driveToward(u, fp[0], fp[1], order, st);
          else driveToward(u, c.x, c.y, order, st);
        }
        moved = true;
      }
      if (!moved) {
        // no firing solution: take/keep the heavy objective (stage until it opens), else hunt freshest memory
        let goal = null;
        if (heavy && !(heavy.owner === side && heavy.state === "held")) {
          goal = [heavy.x, heavy.y];
          if (tickNow < centreOpenAt) {
            // stage 6 tiles short of centre on our side
            const t = 0.78;
            goal = [mySpawn[0] + (heavy.x - mySpawn[0]) * t, mySpawn[1] + (heavy.y - mySpawn[1]) * t];
          }
        } else if (flanks.length) goal = [flanks[0].x, flanks[0].y];
        else if (stale.length) { const s = stale.sort((a, b) => b.tick - a.tick)[0]; goal = [s.x, s.y]; }
        else goal = enemySpawn;
        // keep the pair together: second MBT offsets toward first
        if (mbts.length > 1 && u !== mbts[0]) {
          const lead = mbts[0];
          if (dist(u.x, u.y, lead.x, lead.y) > FP * 7) goal = [lead.x, lead.y];
        }
        if (goal && dist(u.x, u.y, goal[0], goal[1]) > FP * 1.2) driveToward(u, goal[0], goal[1], order, st);
        else order.throttle = 0;
      }
      dodgeIncoming(u, order);
      directFire(u, order, c, spec);
      orders.push(order);
    }

    // --- Scouts: cap flanks, screen ahead, shoot only safe targets ---
    scouts.forEach((u, idx) => {
      const st = unitState.get(u.id) || {}; unitState.set(u.id, st);
      const order = { id: u.id };
      const spec = rules.units[u.kind];
      const c = engageTarget(u);
      const d = c ? dist(u.x, u.y, c.x, c.y) : Infinity;
      // danger: enemy MBT/missile within 24 tiles -> break contact toward our MBTs
      const danger = fresh.some(e => (e.kind === "mbt" || e.kind === "missile") && dist(u.x, u.y, e.x, e.y) < FP * 24);
      let goal = null;
      if (danger && mbts.length) {
        goal = [mbts[0].x, mbts[0].y];
      } else if (idx === 0 && flanks.length) {
        goal = [flanks[0].x, flanks[0].y];
      } else if (idx === 1 && flanks.length > 1) {
        goal = [flanks[1].x, flanks[1].y];
      } else if (heavy && !(heavy.owner === side && heavy.state === "held") && tickNow >= centreOpenAt) {
        goal = [heavy.x, heavy.y];
      } else if (stale.length) {
        const s = stale.sort((a, b) => b.tick - a.tick)[0]; goal = [s.x, s.y];
      } else {
        // screen: midpoint between our MBTs and enemy spawn
        const ax = mbts.length ? mbts[0].x : mySpawn[0], ay = mbts.length ? mbts[0].y : mySpawn[1];
        goal = [ax + (enemySpawn[0] - ax) * 0.45, ay + (enemySpawn[1] - ay) * 0.45];
      }
      // sit on the objective once inside its radius
      const onObj = objs.some(ob => dist(u.x, u.y, ob.x, ob.y) <= (ob.radius || FP * 3));
      if (goal && !(onObj && !danger) && dist(u.x, u.y, goal[0], goal[1]) > FP * 1.0) driveToward(u, goal[0], goal[1], order, st);
      else order.throttle = 0;
      dodgeIncoming(u, order);
      // scout gun is fixed to the hull: steer the hull onto the aim point, fire when aligned
      if (c && d <= spec.gun.maxRange) {
        const [ax, ay] = aimPoint(u, c, spec);
        const wantA = angleTo(u.x, u.y, ax, ay);
        const aligned = Math.abs(angDiff(u.turret, wantA)) <= (spec.gun.aimTolerance ?? 102);
        if (!aligned && !danger) {
          const dd = angDiff(u.heading, wantA);
          order.steer = Math.max(-FP, Math.min(FP, Math.round((dd / Math.max(1, spec.turnRate)) * FP)));
          if (Math.abs(dd) > 256) order.throttle = Math.round(FP * 0.3);
        }
        if (u.reload === 0 && aligned && losClear(u.x, u.y, c.x, c.y) && !laneBlocked(u, ax, ay, alive)) order.fire = true;
      }
      orders.push(order);
    });

    // --- Artillery: indirect fire with flight-time lead, keep distance ---
    for (const u of artys) {
      const st = unitState.get(u.id) || {}; unitState.set(u.id, st);
      const order = { id: u.id };
      const spec = rules.units[u.kind];
      const c = focus || engageTarget(u);
      const d = c ? dist(u.x, u.y, c.x, c.y) : Infinity;
      if (c && d < spec.gun.minRange * 1.4) {
        driveToward(u, u.x * 2 - c.x, u.y * 2 - c.y, order, st);
      } else if (c && d > spec.gun.maxRange * 0.8) {
        driveToward(u, c.x, c.y, order, st);
      } else order.throttle = 0;
      dodgeIncoming(u, order);
      if (c && u.reload === 0 && d >= spec.gun.minRange && d <= spec.gun.maxRange) {
        const flightTicks = 40 + (d / FP); // 2 s + 0.05 s/tile at 20 Hz
        order.fire = [Math.round(c.x + (c.vx || 0) * flightTicks), Math.round(c.y + (c.vy || 0) * flightTicks)];
      }
      orders.push(order);
    }

    // --- Others (apc/engineer/missile/drone if drafted): follow MBTs, cap, shoot what's in range ---
    for (const u of others) {
      const st = unitState.get(u.id) || {}; unitState.set(u.id, st);
      const order = { id: u.id };
      const spec = rules.units[u.kind];
      const c = engageTarget(u);
      let goal = null;
      if (u.kind === "apc" && heavy && tickNow >= centreOpenAt) goal = [heavy.x, heavy.y];
      else if (mbts.length) goal = [mbts[0].x, mbts[0].y];
      else if (flanks.length) goal = [flanks[0].x, flanks[0].y];
      if (goal && dist(u.x, u.y, goal[0], goal[1]) > FP * 2.5) driveToward(u, goal[0], goal[1], order, st);
      else order.throttle = 0;
      dodgeIncoming(u, order);
      if (spec.gun && spec.gun.mode === "direct") directFire(u, order, c, spec);
      if (u.kind === "missile" && c) {
        order.target = c.id;
        const d = dist(u.x, u.y, c.x, c.y);
        if (u.lockTarget === c.id && u.lockTicks >= (spec.gun.lockTicks ?? 40) && d >= spec.gun.minRange && d <= spec.gun.maxRange) order.fire = true;
      }
      orders.push(order);
    }

    return { units: orders };
  },
};

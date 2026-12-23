// Shared by server and browser. Both sides predict the predictable values (distance,
// timers, scrolling) the same way, so the server only sends what prediction gets wrong.
(function (root) {
  "use strict";
  const down = (v, s) => Math.max(0, v - s);

  // State `s` advanced by `el` seconds. Never mutates `s`.
  function predict(s, el) {
    if (!s || s.over || !el) return s;
    const o = { ...s };
    o.t = s.t + el;
    o.d = Math.min(1000, s.d + s.v * el);
    for (const k of ["sh", "shcd", "inv", "lock"]) o[k] = down(s[k], el);
    o.mt = s.mt - el;
    o.th = s.th.map(t => ({ ...t, age: t.age + el, x: t.k === "monster" && !t.solved && !t.done ? t.x - 35 * el : t.x }));
    o.dl = s.dl.map(q => ({ ...q, sx: q.sx - s.v * 40 * 0.35 * el }));
    if (s.hand) o.hand = s.hand.map(c => ({ ...c, cd: down(c.cd, el) }));
    return o;
  }

  // How far a value may drift from the prediction before it is worth sending.
  const TOL = { d: 0.12, t: 0.15, v: 0.05, y: 2, sh: 0.15, shcd: 0.15, inv: 0.15, lock: 0.15, mt: 0.15, stam: 0.1, x: 3, sx: 4, age: 0.15, cd: 0.3, hp: 0.05 };

  function same(a, b, key) {
    if (a === b) return true;
    if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= (TOL[key] || 0);
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => same(a[k], b[k], k));
  }

  const LISTS = ["th", "dl"]; // entity lists, diffed per id

  // What must change in `base` (already predicted) to match `next`. null if nothing.
  function diff(base, next) {
    const out = {};
    for (const k of Object.keys(next)) {
      if (LISTS.includes(k)) {
        const old = new Map(base[k].map(e => [e.id, e])), upd = [];
        for (const e of next[k]) {
          const prev = old.get(e.id);
          old.delete(e.id);
          if (!prev) { upd.push(e); continue; }
          const patch = { id: e.id };
          for (const f in e) if (!same(prev[f], e[f], f)) patch[f] = e[f];
          if (Object.keys(patch).length > 1) upd.push(patch);
        }
        if (upd.length) out[k] = upd;
        if (old.size) out[k + "x"] = [...old.keys()];
      } else if (!same(base[k], next[k], k)) out[k] = next[k];
    }
    return Object.keys(out).length ? out : null;
  }

  function apply(base, delta) {
    const o = { ...base };
    for (const [k, v] of Object.entries(delta || {})) if (!/^(th|dl)x?$/.test(k)) o[k] = v;
    for (const k of LISTS) {
      if (!delta || (!delta[k] && !delta[k + "x"])) continue;
      const map = new Map(o[k].map(e => [e.id, e]));
      for (const id of delta[k + "x"] || []) map.delete(id);
      for (const e of delta[k] || []) map.set(e.id, { ...map.get(e.id), ...e });
      o[k] = [...map.values()];
    }
    return o;
  }

  const api = { predict, diff, apply };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.GameSync = api;
})(this);

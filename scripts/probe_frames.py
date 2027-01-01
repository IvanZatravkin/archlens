"""Extended geometry checks for `svg.frame-pic` pictures."""

from probe_geometry import FRAME_SEGMENT_PARSER_JS

# Extended geometry checks for `svg.frame-pic`, which the picture probe skips.
FRAME_OVERFLOW_JS = (
    r"""() => {
  const bad = [];
  const fail = (code, detail) => bad.push({ code, detail: String(detail) });
  const EPS = 0.5;
  const inside = (o, r) =>
    r.x >= o.x - EPS && r.y >= o.y - EPS &&
    r.x + r.width <= o.x + o.width + EPS && r.y + r.height <= o.y + o.height + EPS;
  const hit = (a, b) =>
    a.x < b.x + b.width - EPS && b.x < a.x + a.width - EPS &&
    a.y < b.y + b.height - EPS && b.y < a.y + a.height - EPS;
  const crosses = (r, p, q) => {
    if (Math.abs(p.y - q.y) <= EPS) {
      return p.y > r.y + EPS && p.y < r.y + r.height - EPS &&
        Math.min(p.x, q.x) < r.x + r.width - EPS && Math.max(p.x, q.x) > r.x + EPS;
    }
    if (Math.abs(p.x - q.x) <= EPS) {
      return p.x > r.x + EPS && p.x < r.x + r.width - EPS &&
        Math.min(p.y, q.y) < r.y + r.height - EPS && Math.max(p.y, q.y) > r.y + EPS;
    }
    const rx0 = r.x + EPS, rx1 = r.x + r.width - EPS;
    const ry0 = r.y + EPS, ry1 = r.y + r.height - EPS;
    if (rx0 >= rx1 || ry0 >= ry1) return false;
    const dx = q.x - p.x, dy = q.y - p.y;
    let t0 = 0, t1 = 1;
    for (const [edge, qv] of [[-dx, p.x - rx0], [dx, rx1 - p.x], [-dy, p.y - ry0], [dy, ry1 - p.y]]) {
      if (edge === 0) {
        if (qv <= 0) return false;
      } else {
        const t = qv / edge;
        if (edge < 0) {
          if (t > t1) return false;
          if (t > t0) t0 = t;
        } else {
          if (t < t0) return false;
          if (t < t1) t1 = t;
        }
      }
    }
    return t0 < t1;
  };
"""
    + FRAME_SEGMENT_PARSER_JS
    + r"""
  for (const svg of document.querySelectorAll('svg.frame-pic')) {
    if (svg.closest('details:not([open]), [hidden]')) continue;
    const view = svg.viewBox.baseVal;
    if (!view || view.width <= 0 || view.height <= 0) continue;
    const rows = [...svg.querySelectorAll('g.frame-row')];
    const groups = rows.length ? rows : [svg];
    for (const row of groups) {
      const frames = [...row.querySelectorAll('g.fstep > rect.frame, g.fres > rect.frame')].map(f => ({
        el: f,
        box: f.getBBox(),
      }));
      const texts = [...row.querySelectorAll('text')].filter(t => (t.textContent || '').trim() !== '');
      for (let i = 0; i < texts.length; i++) {
        const t = texts[i];
        const r = t.getBBox();
        const owner = t.closest('g.fstep, g.fres')?.querySelector('rect.frame');
        if (owner && !t.classList.contains('pill-t') && !inside(owner.getBBox(), r)) {
          fail('frame-text-outside-box', 'frame-pic outside its box: ' + (t.textContent || '').trim());
        }
        for (let j = i + 1; j < texts.length; j++) {
          if (hit(r, texts[j].getBBox())) {
            fail('frame-text-overlap', 'frame-pic overlapping text: ' + (t.textContent || '').trim() + ' / ' + (texts[j].textContent || '').trim());
          }
        }
      }
      for (const edge of row.querySelectorAll('g.fedge')) {
        const segs = [...edge.querySelectorAll('path.w')].flatMap(p => parsePathSegments(p.getAttribute('d')));
        for (const [p, q] of segs) {
          for (const f of frames) {
            if (crosses(f.box, p, q)) fail('frame-wire-crosses-box', 'frame-pic wire crosses box');
          }
          for (const t of texts) {
            // An edge's own centered `.flabel` sits on top of its opaque `.flabel-bg` plate.
            if (edge.contains(t)) continue;
            if (crosses(t.getBBox(), p, q)) {
              fail('frame-wire-crosses-text', 'frame-pic wire crosses text: ' + (t.textContent || '').trim());
            }
          }
        }
      }
    }
  }
  return bad;
}"""
)

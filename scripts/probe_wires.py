"""Typed geometry checks for every rendered picture (`svg.pic`)."""

from probe_geometry import WIRE_SEGMENT_PARSER_JS

# Typed geometry violations for every rendered picture (`svg.pic`).
OVERFLOW_JS = (
    r"""() => {
  const bad = [];
  const fail = (code, detail, severity) => bad.push(severity ? { code, detail: String(detail), severity } : { code, detail: String(detail) });
  const EPS = 0.5;
  const inside = (o, r) => r.x >= o.x - EPS && r.y >= o.y - EPS && r.x + r.width <= o.x + o.width + EPS && r.y + r.height <= o.y + o.height + EPS;
  const hit = (a, b) => a.x < b.x + b.width - EPS && b.x < a.x + a.width - EPS && a.y < b.y + b.height - EPS && b.y < a.y + a.height - EPS;
  const crosses = (r, p, q) => {
    if (Math.abs(p.y - q.y) <= EPS) {
      return p.y > r.y + EPS && p.y < r.y + r.height - EPS && Math.min(p.x, q.x) < r.x + r.width - EPS && Math.max(p.x, q.x) > r.x + EPS;
    }
    if (Math.abs(p.x - q.x) <= EPS) {
      return p.x > r.x + EPS && p.x < r.x + r.width - EPS && Math.min(p.y, q.y) < r.y + r.height - EPS && Math.max(p.y, q.y) > r.y + EPS;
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
    + WIRE_SEGMENT_PARSER_JS
    + r"""
  for (const svg of document.querySelectorAll('svg.pic')) {
    const view = svg.viewBox.baseVal;
    if (view.width > 2 * view.height + 0.5) {
      fail('aspect-wider-2to1', 'wider than 2:1: ' + view.width + 'x' + view.height);
    }
    const frames = [...svg.querySelectorAll('g.bx > rect.frame')].map(f => f.getBBox());
    for (const row of svg.querySelectorAll('g.port-row')) {
      const boxFrame = row.closest('g.bx')?.querySelector('rect.frame');
      const rowBg = row.querySelector('rect.port-row-bg');
      if (boxFrame && rowBg && !inside(boxFrame.getBBox(), rowBg.getBBox())) {
        fail('port-row-outside-box', 'port row outside box: ' + row.getAttribute('data-open'));
      }
    }
    const bars = [...svg.querySelectorAll('g.tbar > rect.tbar-r')];
    for (let i = 0; i < bars.length; i++) {
      const a = bars[i].getBBox();
      for (let j = i + 1; j < bars.length; j++) {
        if (hit(a, bars[j].getBBox())) fail('timing-bars-overlap', 'overlapping timing bars');
      }
    }
    const texts = [...svg.querySelectorAll('text')];
    for (let i = 0; i < texts.length; i++) {
      const t = texts[i];
      const r = t.getBBox();
      const owner = t.closest('g.bx')?.querySelector('rect.frame')
        ?? t.closest('g.lh')?.querySelector('rect.hd')
        ?? t.closest('g.tlh')?.querySelector('rect.hd');
      if (!t.classList.contains('pill-t') && owner && !inside(owner.getBBox(), r)) fail('text-outside-box', 'outside its box: ' + t.textContent);
      if (!inside(view, r)) fail('text-outside-picture', 'outside the picture: ' + t.textContent);
      if (t.closest('g.wire') && frames.some(f => hit(r, f)))
        fail('label-over-box', 'label over a box: ' + t.textContent);
      const ownBar = t.closest('g.tbar')?.querySelector('rect.tbar-r');
      if (ownBar) {
        const br = ownBar.getBBox();
        if (!inside(br, r) && hit(r, br)) fail('time-text-straddles-bar', 'time text straddles own bar: ' + t.textContent);
      }
      for (const b of bars) {
        const br = b.getBBox();
        if (b !== ownBar && hit(r, br)) fail('time-text-overlaps-bar', 'time text overlaps bar: ' + t.textContent);
      }
      for (let j = i + 1; j < texts.length; j++) {
        if (hit(r, texts[j].getBBox())) fail('text-overlap', 'overlapping text: ' + t.textContent + ' / ' + texts[j].textContent);
      }
    }
    const laneBorders = [...svg.querySelectorAll('rect.lane')].flatMap(l => {
      const f = l.getBBox();
      return [
        [{ x: f.x, y: f.y }, { x: f.x + f.width, y: f.y }],
        [{ x: f.x + f.width, y: f.y }, { x: f.x + f.width, y: f.y + f.height }],
        [{ x: f.x + f.width, y: f.y + f.height }, { x: f.x, y: f.y + f.height }],
        [{ x: f.x, y: f.y + f.height }, { x: f.x, y: f.y }],
      ];
    });
    const pointToSegDist = (px, py, a, b) => {
      const dx = b.x - a.x, dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      if (lenSq <= 1e-9) return Math.hypot(px - a.x, py - a.y);
      const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq));
      return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
    };
    const pointToRectDist = (px, py, r) =>
      Math.hypot(Math.max(r.x - px, 0, px - (r.x + r.width)), Math.max(r.y - py, 0, py - (r.y + r.height)));
    const rectDistToSegs = (r, segs) => {
      let best = Infinity;
      for (const [a, b] of segs) {
        if (crosses(r, a, b)) return 0;
        const d = Math.min(
          pointToRectDist(a.x, a.y, r),
          pointToRectDist(b.x, b.y, r),
          pointToSegDist(r.x, r.y, a, b),
          pointToSegDist(r.x + r.width, r.y, a, b),
          pointToSegDist(r.x, r.y + r.height, a, b),
          pointToSegDist(r.x + r.width, r.y + r.height, a, b),
        );
        if (d < best) best = d;
      }
      return best;
    };
    const wireLabelUnions = [];
    for (const wire of svg.querySelectorAll('g.wire')) {
      const labelItems = [...wire.querySelectorAll('text, rect.pill-r')].map(el => ({
        text: el.textContent || el.getAttribute('class') || 'pill',
        box: el.getBBox(),
      }));
      if (!labelItems.length) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const item of labelItems) {
        minX = Math.min(minX, item.box.x);
        minY = Math.min(minY, item.box.y);
        maxX = Math.max(maxX, item.box.x + item.box.width);
        maxY = Math.max(maxY, item.box.y + item.box.height);
        for (const [p, q] of laneBorders) {
          if (crosses(item.box, p, q)) fail('label-crosses-lane-border', 'wire label crosses lane border: ' + item.text);
        }
      }
      const union = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      const desc = labelItems.map(i => i.text).join(' ');
      wireLabelUnions.push({ desc, box: union, wire });
      for (const [p, q] of laneBorders) {
        if (crosses(union, p, q)) fail('label-block-crosses-lane-border', 'wire label block crosses lane border: ' + desc);
      }
      if (frames.some(f => hit(union, f))) fail('label-block-over-box', 'wire label block over a box: ' + desc);
      const ownSegs = [...wire.querySelectorAll('path.w, path.bundle-wire, path.bundle-rail')]
        .flatMap(p => parsePathSegments(p.getAttribute('d')));
      if (ownSegs.length) {
        const dist = rectDistToSegs(union, ownSegs);
        if (dist > 40 + EPS) {
          fail('label-far-from-route', 'wire label too far from route (' + dist.toFixed(1) + 'px): ' + desc);
        }
      }
    }
    for (let i = 0; i < wireLabelUnions.length; i++) {
      for (let j = i + 1; j < wireLabelUnions.length; j++) {
        if (hit(wireLabelUnions[i].box, wireLabelUnions[j].box)) {
          fail('label-blocks-overlap', 'overlapping wire label blocks: ' + wireLabelUnions[i].desc + ' / ' + wireLabelUnions[j].desc);
        }
      }
    }
    const findPortPin = (panelId, dir) => {
      for (const row of svg.querySelectorAll('g.port-row')) {
        if (row.getAttribute('data-open') !== panelId) continue;
        const pin = row.querySelector('circle.port-pin.' + dir);
        if (pin) return { x: parseFloat(pin.getAttribute('cx')), y: parseFloat(pin.getAttribute('cy')) };
      }
      return null;
    };
    for (const wire of svg.querySelectorAll('g.wire[data-from-port], g.wire[data-to-port]')) {
      const wirePath = wire.querySelector('path.w');
      const segs = parsePathSegments(wirePath?.getAttribute('d'));
      if (!segs.length) {
        fail('port-wire-no-path', 'port-wired path has no segments: ' + wire.getAttribute('data-open'));
        continue;
      }
      const first = segs[0][0];
      const last = segs[segs.length - 1][1];
      const fromPort = wire.getAttribute('data-from-port');
      if (fromPort) {
        const pin = findPortPin(fromPort, 'output');
        if (!pin) {
          fail('port-pin-missing', 'wire missing output port pin: ' + wire.getAttribute('data-open') + ' -> ' + fromPort);
        } else if (Math.abs(first.x - pin.x) > EPS || Math.abs(first.y - pin.y) > EPS) {
          fail('port-pin-mismatch', 'wire start off port pin (' + wire.getAttribute('data-open') + ' -> ' + fromPort + '): (' + first.x + ',' + first.y + ') vs (' + pin.x + ',' + pin.y + ')');
        }
      }
      const toPort = wire.getAttribute('data-to-port');
      if (toPort) {
        const pin = findPortPin(toPort, 'input');
        if (!pin) {
          fail('port-pin-missing', 'wire missing input port pin: ' + wire.getAttribute('data-open') + ' -> ' + toPort);
        } else if (Math.abs(last.x - pin.x) > EPS || Math.abs(last.y - pin.y) > EPS) {
          fail('port-pin-mismatch', 'wire end off port pin (' + wire.getAttribute('data-open') + ' -> ' + toPort + '): (' + last.x + ',' + last.y + ') vs (' + pin.x + ',' + pin.y + ')');
        }
      }
    }
    const allFrames = [...svg.querySelectorAll('rect.frame')].map(f => f.getBBox());
    const pills = [...svg.querySelectorAll('rect.pill-r')].map(p => p.getBBox());
    const textBoxes = texts.map(t => ({ text: t.textContent, box: t.getBBox() }));
    const strokedRoutes = (selector) => [...svg.querySelectorAll(selector)]
      .map(path => ({ segs: parsePathSegments(path.getAttribute('d')), half: (parseFloat(getComputedStyle(path).strokeWidth) || 0) / 2 }))
      .filter(route => route.segs.length);
    const regularRoutes = strokedRoutes('path.w:not(.bundle-wire), path.bundle-rail');
    const bundleRoutes = strokedRoutes('path.bundle-wire');
    // Ink is covered when the painted stroke reaches it, so each box is widened by the wire's half stroke before testing the centreline.
    const grown = (box, by) => ({ x: box.x - by, y: box.y - by, width: box.width + 2 * by, height: box.height + 2 * by });
    for (const { segs, half } of [...regularRoutes, ...bundleRoutes]) {
      for (const [p, q] of segs) {
        if (!inside(view, { x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), width: Math.abs(p.x - q.x), height: Math.abs(p.y - q.y) })) {
          fail('wire-leaves-viewbox', 'wire leaves viewBox: (' + p.x + ',' + p.y + ') -> (' + q.x + ',' + q.y + ')');
        }
        for (const lb of wireLabelUnions) {
          if (crosses(grown(lb.box, half), p, q)) fail('wire-crosses-label', 'wire crosses label block: ' + lb.desc);
        }
        for (const tb of textBoxes) {
          if (crosses(grown(tb.box, half), p, q)) fail('wire-crosses-text', 'wire crosses text: ' + tb.text);
        }
        for (const pill of pills) {
          if (crosses(grown(pill, half), p, q)) fail('wire-crosses-pill', 'wire crosses pill');
        }
        // Crossing a block leaves its text, pills and ports to the checks above, so on its own it is only a routing suggestion.
        for (const f of allFrames) {
          if (crosses(f, p, q)) fail('wire-crosses-box', 'wire crosses box', 'suggestion');
        }
      }
    }
    // Two different wires crossing each other leave both readable, so it is only a routing suggestion.
    const properCross = ([a, b], [c, d]) => {
      const side = (o, p, q) => (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
      return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
    };
    const wireRoutes = [...svg.querySelectorAll('g.wire')]
      .map(g => [...g.querySelectorAll('path.w, path.bundle-wire')].flatMap(p => parsePathSegments(p.getAttribute('d'))))
      .filter(segs => segs.length);
    wireCrossing:
    for (let i = 0; i < wireRoutes.length; i++) {
      for (let j = i + 1; j < wireRoutes.length; j++) {
        if (wireRoutes[i].some(s => wireRoutes[j].some(t => properCross(s, t)))) {
          fail('wires-cross', 'two wires cross', 'suggestion');
          break wireCrossing;
        }
      }
    }
    // Two different wires drawn along the same line cannot be told apart, so a reader cannot trace either one.
    // Wires that leave or enter the same port share its stem by design: the overlap must start at that port and
    // both wires must carry on separately where it ends, so no route stops inside the other.
    // Two wires between the same pair of ports are one connection drawn twice: both ends stay visible, so they are excused.
    const overlapSpan = ([a, b], [c, d]) => {
      const horizontal = Math.abs(a.y - b.y) <= EPS && Math.abs(c.y - d.y) <= EPS && Math.abs(a.y - c.y) <= EPS;
      const vertical = Math.abs(a.x - b.x) <= EPS && Math.abs(c.x - d.x) <= EPS && Math.abs(a.x - c.x) <= EPS;
      if (!horizontal && !vertical) return null;
      const k = horizontal ? 'x' : 'y';
      const lo = Math.max(Math.min(a[k], b[k]), Math.min(c[k], d[k]));
      const hi = Math.min(Math.max(a[k], b[k]), Math.max(c[k], d[k]));
      if (hi - lo <= 2) return null;
      return horizontal ? [{ x: lo, y: a.y }, { x: hi, y: a.y }] : [{ x: a.x, y: lo }, { x: a.x, y: hi }];
    };
    const endpointsOf = (segs) => [segs[0][0], segs[segs.length - 1][1]];
    const near = (u, v) => Math.hypot(u.x - v.x, u.y - v.y) <= 1;
    const hiddenOverlap = (r1, r2, s, t) => {
      const span = overlapSpan(s, t);
      if (!span) return false;
      const ends = [...endpointsOf(r1), ...endpointsOf(r2)];
      const stem = span.find(pt => ends.filter(e => near(e, pt)).length >= 2);
      if (!stem) return true;
      const far = span.find(pt => pt !== stem);
      return ends.filter(e => near(e, far)).length < 2 && ends.some(e => near(e, far));
    };
    coincidentWires:
    for (let i = 0; i < wireRoutes.length; i++) {
      for (let j = i + 1; j < wireRoutes.length; j++) {
        if (wireRoutes[i].some(s => wireRoutes[j].some(t => hiddenOverlap(wireRoutes[i], wireRoutes[j], s, t)))) {
          fail('wires-coincide', 'two wires run along the same line');
          break coincidentWires;
        }
      }
    }
    // A port pin sits on its own wires' endpoints; any other wire whose painted stroke reaches it hides where that port connects.
    const pins = [...svg.querySelectorAll('circle.port-pin')].map(c => ({
      box: c.getBBox(),
      pad: (parseFloat(getComputedStyle(c).strokeWidth) || 0) / 2,
      x: parseFloat(c.getAttribute('cx')),
      y: parseFloat(c.getAttribute('cy')),
    }));
    for (const path of svg.querySelectorAll('g.wire path.w, g.wire path.bundle-wire')) {
      const segs = parsePathSegments(path.getAttribute('d'));
      if (!segs.length) continue;
      const half = (parseFloat(getComputedStyle(path).strokeWidth) || 0) / 2;
      const ends = [segs[0][0], segs[segs.length - 1][1]];
      for (const pin of pins) {
        if (ends.some(e => Math.hypot(e.x - pin.x, e.y - pin.y) <= 1)) continue;
        const reach = pin.pad + half;
        const painted = { x: pin.box.x - reach, y: pin.box.y - reach, width: pin.box.width + 2 * reach, height: pin.box.height + 2 * reach };
        if (segs.some(([p, q]) => crosses(painted, p, q))) fail('wire-covers-port', 'wire drawn over a port pin at (' + pin.x + ',' + pin.y + ')');
      }
    }
    // Clearance is measured against every wire, the label's own included. A wire closer than the rule is reported;
    // it is only a suggestion when that wire's own painted edge (centreline minus half its stroke width) stays clear of the label.
    const VISIBLE_GAP = 0.5;
    const closestPaintedGap = (routes, box, limit) => {
      let worst = null;
      for (const { segs, half } of routes) {
        const d = rectDistToSegs(box, segs);
        if ((d < limit - EPS || d - half < VISIBLE_GAP) && (!worst || d - half < worst.gap)) worst = { d, gap: d - half };
      }
      return worst;
    };
    for (const lb of wireLabelUnions) {
      const near = closestPaintedGap(regularRoutes, lb.box, 4.5);
      if (near) fail('wire-near-label', 'wire too close (' + near.d.toFixed(1) + 'px) to label block: ' + lb.desc, near.gap >= VISIBLE_GAP ? 'suggestion' : undefined);
      const nearBundle = closestPaintedGap(bundleRoutes, lb.box, 5.5);
      if (nearBundle) fail('bundle-wire-near-label', 'bundle wire too close (' + nearBundle.d.toFixed(1) + 'px) to label block: ' + lb.desc, nearBundle.gap >= VISIBLE_GAP ? 'suggestion' : undefined);
    }
    const minRowH = frames.length ? Math.min(...frames.map(f => f.height)) : 0;
    const headerBoxes = [...svg.querySelectorAll('g.lh > rect.hd')].map(h => h.getBBox());
    const wireById = new Map([...svg.querySelectorAll('g.wire[data-wire-id]')].map(g => [g.getAttribute('data-wire-id'), g]));
    // A route taller than the viewport cannot be seen whole. Empty lane space only hinders following the flow when
    // such a route runs through it, so each void is judged against the routes that cross its band.
    const scale = svg.getBoundingClientRect().width / view.width;
    const tallRoutes = [...svg.querySelectorAll('g.wire path.w:not(.bundle-rail), g.wire path.bundle-wire')]
      .map(p => parsePathSegments(p.getAttribute('d')))
      .filter(segs => segs.length)
      .filter(segs => {
        const ys = segs.flatMap(([a, b]) => [a.y, b.y]);
        return (Math.max(...ys) - Math.min(...ys)) * scale > window.innerHeight;
      });
    const crossesBand = (lf, y0, y1) => tallRoutes.some(segs => segs.some(([a, b]) =>
      [a, b].every(pt => pt.x >= lf.x - EPS && pt.x <= lf.x + lf.width + EPS) &&
      Math.min(a.y, b.y) < y1 - EPS && Math.max(a.y, b.y) > y0 + EPS));
    const MAX_LANE_VOID = 220;
    for (const laneEl of svg.querySelectorAll('rect.lane')) {
      const lf = laneEl.getBBox();
      const hd = headerBoxes.find(h => h.x >= lf.x - EPS && h.x + h.width <= lf.x + lf.width + EPS);
      const laneFrames = frames.filter(f => f.x >= lf.x - EPS && f.x + f.width <= lf.x + lf.width + EPS);
      const headerBottom = hd ? hd.y + hd.height : lf.y;
      const laneBottom = lf.y + lf.height;
      const firstY = laneFrames.length ? Math.min(...laneFrames.map(f => f.y)) : laneBottom;
      const lastBottom = laneFrames.length ? Math.max(...laneFrames.map(f => f.y + f.height)) : headerBottom;
      const severityOf = (y0, y1) => (!laneFrames.length || crossesBand(lf, y0, y1) ? undefined : 'suggestion');
      const bands = laneFrames.length ? [[headerBottom, firstY], [lastBottom, laneBottom]] : [[headerBottom, laneBottom]];
      for (const [y0, y1] of bands) {
        if (y1 - y0 > MAX_LANE_VOID + EPS) {
          fail('lane-empty-void', 'lane empty vertical void ' + (y1 - y0).toFixed(1) + 'px exceeds ' + MAX_LANE_VOID + 'px', severityOf(y0, y1));
        }
      }
      const topGap = firstY - headerBottom;
      if (!laneFrames.length || !hd || topGap <= minRowH + EPS) continue;
      const cId = laneEl.getAttribute('data-wire-constraint');
      const wireEl = cId ? wireById.get(cId) : null;
      const cSegs = wireEl
        ? [...wireEl.querySelectorAll('path.w, path.bundle-wire, path.bundle-rail')].flatMap(p => parsePathSegments(p.getAttribute('d')))
        : [];
      const explained = cSegs.some(([p, q]) =>
        Math.abs(p.y - q.y) <= EPS &&
        p.y > headerBottom + EPS &&
        p.y < firstY - EPS &&
        Math.min(p.x, q.x) < lf.x + lf.width - EPS &&
        Math.max(p.x, q.x) > lf.x + EPS
      );
      if (!explained) {
        fail('lane-top-gap', 'lane top gap ' + topGap.toFixed(1) + 'px exceeds row height ' + minRowH.toFixed(1) + 'px without wire constraint', severityOf(headerBottom, firstY));
      }
    }
  }
  return bad;
}"""
)

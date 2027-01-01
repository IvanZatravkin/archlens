"""Geometry snippets shared by the rendered SVG probes."""

def _segment_parser_js(state_declarations):
    return (
        r"""  const parsePathSegments = (d) => {
    const segs = [];
    const tokens = (d || '').match(/[MLHVZmlhvz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) || [];
"""
        + state_declarations
        + r"""
    const num = () => parseFloat(tokens[i++]);
    while (i < tokens.length) {
      if (/^[A-Za-z]$/.test(tokens[i])) {
        cmd = tokens[i++];
        if (cmd === 'Z' || cmd === 'z') {
          if (cur && start && (cur.x !== start.x || cur.y !== start.y)) {
            segs.push([cur, start]);
            cur = { ...start };
          }
          continue;
        }
      }
      if (cmd === 'M' || cmd === 'm') {
        const x = num(), y = num();
        if (Number.isNaN(x) || Number.isNaN(y)) break;
        cur = cmd === 'm' && cur ? { x: cur.x + x, y: cur.y + y } : { x, y };
        start = { ...cur };
        cmd = cmd === 'm' ? 'l' : 'L';
      } else if (cmd === 'L' || cmd === 'l') {
        const x = num(), y = num();
        if (Number.isNaN(x) || Number.isNaN(y)) break;
        const next = cmd === 'l' && cur ? { x: cur.x + x, y: cur.y + y } : { x, y };
        if (cur) segs.push([cur, next]);
        cur = next;
      } else if (cmd === 'H' || cmd === 'h') {
        const x = num();
        if (Number.isNaN(x)) break;
        const next = { x: cmd === 'h' && cur ? cur.x + x : x, y: cur ? cur.y : 0 };
        if (cur) segs.push([cur, next]);
        cur = next;
      } else if (cmd === 'V' || cmd === 'v') {
        const y = num();
        if (Number.isNaN(y)) break;
        const next = { x: cur ? cur.x : 0, y: cmd === 'v' && cur ? cur.y + y : y };
        if (cur) segs.push([cur, next]);
        cur = next;
      } else {
        i++;
      }
    }
    return segs;
  };"""
    )

WIRE_SEGMENT_PARSER_JS = _segment_parser_js("    let i = 0;\n    let cmd = '';\n    let cur = null;\n    let start = null;")
FRAME_SEGMENT_PARSER_JS = _segment_parser_js("    let i = 0, cmd = '', cur = null, start = null;")

# Smallest on-screen font size of any picture text, after the SVG is scaled to its column.
SMALLEST_TEXT_JS = """(sel) => Math.min(...[...document.querySelectorAll(sel)].flatMap(svg => {
  const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
  return [...svg.querySelectorAll('text')].map(t => parseFloat(getComputedStyle(t).fontSize) * scale);
}))"""

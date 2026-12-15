"""Consumer-boundary browser checks for busy-module grids: default rule, folding, summary columns, hover text."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import json, os, subprocess

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'evidence/v08/grid-browser'
OUT.mkdir(parents=True, exist_ok=True)
FIXTURE = ROOT / 'out/grid-browser/review.html'
CHECKS = []
ERRORS = []
REQUESTS = []

BUILD_FIXTURE_JS = """
const fs = require('fs');
const path = require('path');
const { buildViews, snapshotFromText } = require('./dist/review/build');
const { renderReviewViews } = require('./dist/review/report');
const before = {
    'src/alphaCaller/one.ts': 'import { svc } from "../busy/svc"; export function c1() { return svc(); }',
    'src/alphaCaller/util.ts': 'export function callerHelper() { return 7; }',
    'src/betaCaller/two.ts': 'import { svc } from "../busy/svc"; export function c2() { return svc(); }',
    'src/alphaTarget/depA.ts': 'export function depA() { return 1; }',
    'src/betaTarget/depB.ts': 'export function depB() { return 2; }',
    'src/busy/hub.ts': 'export function keep() { return 1; } export function oldFn() { return 2; }',
    'src/busy/leafA.ts': 'import { keep } from "./hub"; import { depA } from "../alphaTarget/depA"; export function leafA() { return keep() + depA(); }',
    'src/busy/leafB.ts': 'import { keep } from "./hub"; import { depA } from "../alphaTarget/depA"; export function leafB() { return keep() + keep() + depA(); }',
    'src/busy/mixed.ts': 'import { keep, oldFn } from "./hub"; export function mix() { return keep() + oldFn(); }',
    'src/busy/dropped.ts': 'import { oldFn } from "./hub"; export function drop() { return oldFn(); }',
    'src/busy/svc.ts': 'import { keep } from "./hub"; import { mix } from "./mixed"; import { leafA } from "./leafA"; import { leafB } from "./leafB"; import { depB } from "../betaTarget/depB"; import { callerHelper } from "../alphaCaller/util"; export function svc() { return keep() + mix() + leafA() + leafB() + depB() + callerHelper(); }',
    'src/sparse/p1.ts': 'import { p2 } from "./p2"; export function p1() { return p2(); }',
    'src/sparse/p2.ts': 'import { p3 } from "./p3"; export function p2() { return p3(); }',
    'src/sparse/p3.ts': 'import { p4 } from "./p4"; export function p3() { return p4(); }',
    'src/sparse/p4.ts': 'export function p4() { return 1; }',
};
const after = {
    ...before,
    'src/busy/hub.ts': 'export function keep() { return 1; } export function newFn() { return 3; }',
    'src/busy/mixed.ts': 'import { keep, newFn } from "./hub"; export function mix() { return keep() + newFn(); }',
    'src/busy/dropped.ts': 'export function drop() { return 0; }',
    'src/busy/fresh.ts': 'import { newFn } from "./hub"; import { mix } from "./mixed"; export function fresh() { return newFn() + mix(); }',
};
const data = buildViews(snapshotFromText(before, 'Before'), snapshotFromText(after, 'After'));
fs.mkdirSync(path.dirname(process.argv[1]), { recursive: true });
fs.writeFileSync(process.argv[1], renderReviewViews(data, { modelDigest: 'fixture' }));
"""


def check(name, ok, detail=None):
    CHECKS.append({'name': name, 'pass': bool(ok), 'details': detail})
    print(('PASS ' if ok else 'FAIL ') + name, flush=True)
    if not ok:
        raise AssertionError(name + ': ' + str(detail))


def expand_box(p, entity_id):
    p.locator(f'.ws-node[data-entity="{entity_id}"] .ws-expand').click()


try:
    subprocess.run(['node', '-e', BUILD_FIXTURE_JS, str(FIXTURE)], cwd=ROOT, check=True)
    html = FIXTURE.read_text()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            executable_path=os.environ.get('CHROMIUM', '/usr/bin/chromium'),
            headless=True,
            args=['--no-sandbox'],
        )
        for width, height in [(1440, 1000), (412, 780)]:
            tag = f'{width}x{height} '
            ctx = browser.new_context(viewport={'width': width, 'height': height})
            ctx.route('**/*', lambda r: (REQUESTS.append(r.request.url), r.abort()))
            p = ctx.new_page()
            p.on('pageerror', lambda e: ERRORS.append(str(e)))
            p.set_content(html, wait_until='load')

            p.get_by_role('button', name='Map', exact=True).click()
            p.locator('.ws-map-scroll[data-ready=true]').wait_for()

            # Sparse module opens as graph (Map), not grid.
            expand_box(p, '@ws/directory/src/sparse')
            p.locator('.ws-node[data-entity="src/sparse/p1.ts#file"]').wait_for()
            check(
                tag + 'sparse module stays in Map when expanded',
                p.evaluate('archlensWorkspaceDiagnostics().state.view') == 'map'
                and p.locator('.ws-node[data-entity="src/sparse/p1.ts#file"]').count() == 1,
            )

            # Busy module defaults to grid when expanded.
            expand_box(p, '@ws/directory/src/busy')
            p.locator('.ws-matrix-scroll[data-ready=true]').wait_for()
            bar_text = p.locator('.ws-matrix-bar').inner_text()
            corner_text = p.locator('.ws-matrix-corner').inner_text()
            check(
                tag + 'busy module opens as grid by default with uses/used-by headings and counts',
                p.evaluate('archlensWorkspaceDiagnostics().state.view') == 'matrix'
                and 'src/busy' in bar_text
                and '2 folded' in bar_text
                and 'uses' in corner_text
                and 'used by' in corner_text,
                {'bar': bar_text, 'corner': corner_text},
            )
            check(
                tag + 'cells show retained, added, removed, and modified revision states',
                p.locator('.ws-matrix-cell.unchanged').count() > 0
                and p.locator('.ws-matrix-cell.added').count() > 0
                and p.locator('.ws-matrix-cell.removed').count() > 0
                and p.locator('.ws-matrix-cell.modified').count() > 0,
            )

            # Hover shows exact text (names, count, +a -r, sites) without clicking.
            hover_cell = p.locator('.ws-matrix-cell.modified').first
            hover_cell.hover()
            tip = p.locator('.ws-matrix-tooltip')
            tip.wait_for(state='visible')
            tip_text = tip.inner_text()
            check(
                tag + 'hovering a cell reveals names, count, +a -r, and relationship sites without click',
                'mixed.ts' in tip_text
                and 'hub.ts' in tip_text
                and '+' in tip_text
                and '−' in tip_text
                and 'src/busy/mixed.ts:' in tip_text
                and p.evaluate('archlensWorkspaceDiagnostics().state.selected') is None,
                tip_text,
            )

            # Keyboard focus also reveals text without click.
            p.mouse.move(0, 0)
            first_row_name = p.locator('.ws-matrix-row-name').first
            first_row_name.focus()
            tip.wait_for(state='visible')
            row_tip = tip.inner_text()
            check(
                tag + 'focusing a row reveals exact hover text without click',
                ('uses' in row_tip and 'used by' in row_tip and '+' in row_tip and '−' in row_tip),
                row_tip,
            )

            # Clicking a cell still opens relationships and sites in the detail inspector.
            hover_cell.click()
            p.wait_for_function("()=>archlensWorkspaceDiagnostics().state.selected?.kind==='bundle'")
            check(
                tag + 'clicking a cell still opens relationships and sites in detail',
                p.locator('.ws-detail .ws-interaction').count() > 0,
            )

            # Summary columns on left and right open in place and collapse back.
            left_hdr = p.locator('[data-matrix-group=left]')
            right_hdr = p.locator('[data-matrix-group=right]')
            check(
                tag + 'outside callers and outside targets start as collapsed summary groups',
                left_hdr.get_attribute('aria-expanded') == 'false'
                and right_hdr.get_attribute('aria-expanded') == 'false'
                and p.locator('.ws-matrix-column[data-matrix-col="@grid/outside-callers"]').count() == 1
                and p.locator('.ws-matrix-column[data-matrix-col="@grid/outside-targets"]').count() == 1,
            )
            left_hdr.click()
            check(
                tag + 'left outside callers group opens in place',
                p.locator('[data-matrix-group=left]').get_attribute('aria-expanded') == 'true'
                and p.locator('.ws-matrix-column', has_text='alphaCaller').count() == 1
                and p.locator('.ws-matrix-column', has_text='betaCaller').count() == 1,
            )
            p.locator('[data-matrix-group=left]').click()
            check(
                tag + 'left outside callers group collapses back in place',
                p.locator('.ws-matrix-column[data-matrix-col="@grid/outside-callers"]').count() == 1,
            )
            right_hdr.click()
            check(
                tag + 'right outside targets group opens in place',
                p.locator('[data-matrix-group=right]').get_attribute('aria-expanded') == 'true'
                and p.locator('.ws-matrix-column', has_text='alphaTarget').count() == 1
                and p.locator('.ws-matrix-column', has_text='betaTarget').count() == 1,
            )

            # Expanding both groups keeps overlapping caller/target columns and cells distinct.
            p.evaluate('document.querySelector(".ws-matrix-scroll").scrollLeft = 0')
            p.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
            p.locator('[data-matrix-group=left]').click()
            p.evaluate('document.querySelector(".ws-matrix-scroll").scrollLeft = 0')
            p.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
            left_peer_col = p.locator('.ws-matrix-column[data-matrix-col^="@grid/left/"]', has_text='alphaCaller')
            check(
                tag + 'overlapping left caller column opens with @grid/left/ id while right stays open',
                left_peer_col.count() == 1,
            )
            left_col_id = left_peer_col.get_attribute('data-matrix-col')
            left_peer_col.hover()
            tip.wait_for(state='visible')
            left_col_tip = tip.inner_text()
            left_peer_cell = p.locator(f'.ws-matrix-cell[data-matrix-col="{left_col_id}"]:not(.empty)').first
            left_peer_cell.hover()
            tip.wait_for(state='visible')
            left_cell_tip = tip.inner_text()

            p.evaluate('document.querySelector(".ws-matrix-scroll").scrollLeft = document.querySelector(".ws-matrix-scroll").scrollWidth')
            p.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
            right_peer_col = p.locator('.ws-matrix-column[data-matrix-col^="@grid/right/"]', has_text='alphaCaller')
            check(
                tag + 'overlapping outside caller and target keep distinct left/right column IDs when both open',
                right_peer_col.count() == 1 and left_col_id != right_peer_col.get_attribute('data-matrix-col'),
            )
            right_col_id = right_peer_col.get_attribute('data-matrix-col')
            right_peer_col.hover()
            tip.wait_for(state='visible')
            right_col_tip = tip.inner_text()
            right_peer_cell = p.locator(f'.ws-matrix-cell[data-matrix-col="{right_col_id}"]:not(.empty)').first
            right_peer_cell.hover()
            tip.wait_for(state='visible')
            right_cell_tip = tip.inner_text()
            p.evaluate('document.querySelector(".ws-matrix-scroll").scrollLeft = 0')
            p.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
            check(
                tag + 'overlapping caller/target cells and columns keep opposite directions on hover',
                'used by' in left_col_tip
                and 'uses ·' in right_col_tip
                and 'used by' in left_cell_tip
                and 'uses ·' in right_cell_tip
                and 'src/alphaCaller/one.ts:' in left_cell_tip
                and 'src/busy/svc.ts:' in right_cell_tip,
                {
                    'left_col': left_col_tip,
                    'right_col': right_col_tip,
                    'left_cell': left_cell_tip,
                    'right_cell': right_cell_tip,
                },
            )

            # Folded row unfolds and refolds in place.
            p.locator('[data-matrix-unfold]').first.click()
            check(
                tag + 'folded row unfolds into individual units in place',
                p.locator('.ws-matrix-row-label', has_text='leafA.ts').count() == 1
                and p.locator('.ws-matrix-row-label', has_text='leafB.ts').count() == 1,
            )
            p.get_by_role('button', name='Refold unchanged', exact=True).click()
            check(
                tag + 'Refold unchanged collapses identical rows back',
                p.locator('.ws-matrix-row-label.folded').count() == 1,
            )

            # Reader can always switch back to the graph.
            p.get_by_role('button', name='Map', exact=True).click()
            p.locator('.ws-map-scroll[data-ready=true]').wait_for()
            check(
                tag + 'reader can switch back from grid to graph without horizontal overflow',
                p.evaluate('archlensWorkspaceDiagnostics().state.view') == 'map'
                and p.evaluate('document.documentElement.scrollWidth<=innerWidth'),
            )
            p.screenshot(path=str(OUT / f'grid-return-{width}.png'))
            ctx.close()
        browser.close()
    check('No uncaught browser errors', not ERRORS, ERRORS)
    check('No outbound network requests', not REQUESTS, REQUESTS)
finally:
    (OUT / 'results.json').write_text(json.dumps({'checks': CHECKS, 'errors': ERRORS, 'requests': REQUESTS}, indent=2))

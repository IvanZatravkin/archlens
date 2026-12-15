"""Open archlens-report panels by click and by keyboard in a real browser; optionally capture screenshots."""
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from browser_probes import OVERFLOW_JS as OVERFLOW, SMALLEST_TEXT_JS as SMALLEST_TEXT, blocking  # noqa: E402

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PAGE = Path(os.environ.get('ARCHLENS_REPORT_PAGE', ROOT / 'out/report/report.html'))
FAULT_PAGE = PAGE.parent / 'fault-preview.html'
WIDE_PAGE = PAGE.parent / 'wide-contracts.html'
REQUIRE_FULL_REPORT = 'ARCHLENS_REPORT_PAGE' not in os.environ
SHOTS = os.environ.get('ARCHLENS_REPORT_SHOTS')


# Every SVG text line, measured by the browser, must stay inside its box frame or lane header and the picture,
# with zero text-to-text overlaps, zero outside-label-to-bar overlaps on time pictures, and no blocking wire finding
# (wires over text, pills, ports, or unrelated wires sharing a line for over 2 SVG units; wires sharing a port stem are excused); wires merely crossing a block or each other are suggestions.
def check(page):
    assert blocking(page.evaluate(OVERFLOW)) == [], page.evaluate(OVERFLOW)
    assert page.evaluate(SMALLEST_TEXT, 'svg.pic') >= 9, (
        f"picture text shrinks to {page.evaluate(SMALLEST_TEXT, 'svg.pic')} px"
    )
    min_two_lane = page.evaluate("""() => {
      const twoLane = [...document.querySelectorAll('svg.pic')].filter(s => s.querySelectorAll('rect.lane').length <= 2);
      if (!twoLane.length) return Infinity;
      return Math.min(...twoLane.flatMap(svg => {
        const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
        return [...svg.querySelectorAll('text')].map(t => parseFloat(getComputedStyle(t).fontSize) * scale);
      }));
    }""")
    assert min_two_lane >= 10, f"2-lane picture text shrinks to {min_two_lane} px"
    time_pics = page.locator('svg.time-pic')
    time_bars = page.locator('svg.time-pic g.tbar[data-open]')
    outcomes = page.locator('table.outcomes-table')
    if REQUIRE_FULL_REPORT:
        assert time_pics.count() > 0, 'default report is missing its timing picture'
        assert time_bars.count() > 0, 'default report is missing its timing bars'
        assert outcomes.count() > 0, 'default report is missing its outcomes table'
    if time_pics.count() > 0:
        assert page.evaluate(SMALLEST_TEXT, 'svg.time-pic') >= 11, (
            f"time picture text shrinks to {page.evaluate(SMALLEST_TEXT, 'svg.time-pic')} px"
        )
    first = page.locator('g.bx.added[data-open], g.bx.modified[data-open]').first
    panel_id = first.get_attribute('data-open')
    first.click()
    panel = page.locator(f'#p-{panel_id}')
    expect(panel).to_be_visible()
    expect(panel.locator('table.diff tr.add, table.diff tr.del').first).to_be_visible()
    assert page.evaluate(SMALLEST_TEXT, 'svg.pic') >= 11, (
        f"picture text shrinks to {page.evaluate(SMALLEST_TEXT, 'svg.pic')} px with a panel open"
    )
    page.keyboard.press('Escape')
    expect(panel).to_be_hidden()
    lane = page.locator('g.lh[data-open]').first
    lane.focus()
    page.keyboard.press('Enter')
    expect(page.locator(f"#p-{lane.get_attribute('data-open')}")).to_be_visible()
    expect(panel).to_be_hidden()
    wire = page.locator('g.wire[data-open]').first
    wire.focus()
    page.keyboard.press('Enter')
    expect(page.locator(f"#p-{wire.get_attribute('data-open')}")).to_be_visible()
    page.keyboard.press('Escape')
    if time_bars.count() > 0:
        tbar = time_bars.first
        tbar_id = tbar.get_attribute('data-open')
        tbar.click()
        tpanel = page.locator(f'#p-{tbar_id}')
        expect(tpanel).to_be_visible()
        expect(tpanel).to_contain_text('Source file')
        expect(tpanel).to_contain_text('Revision status')
        expect(tpanel).to_contain_text('Resolution')
        assert page.evaluate(SMALLEST_TEXT, 'svg.pic') >= 11, (
            f"time picture text shrinks to {page.evaluate(SMALLEST_TEXT, 'svg.pic')} px with a panel open"
        )
        page.keyboard.press('Escape')
        expect(tpanel).to_be_hidden()
    if outcomes.count() > 0:
        expect(outcomes.first).to_be_visible()
        headers = outcomes.first.locator('thead th').all_inner_texts()
        assert headers == ['Check', 'Before', 'After', 'Change', 'Source'], headers
        assert outcomes.first.locator('.outcome-change.fault', has_text='regressed').count() > 0
        assert outcomes.first.locator('.outcome-state.caution', has_text='! not measured').count() > 0

    if REQUIRE_FULL_REPORT:
        port_rows = page.locator('svg.pic g.port-row[data-open]')
        type_links = page.locator('svg.pic g.port-type-link[data-open]')
        bundles = page.locator('svg.pic g.wire.bundle[data-open]')
        port_wires = page.locator('svg.pic g.wire[data-from-port]')
        assert port_rows.count() > 0, 'default report is missing typed port rows'
        assert type_links.count() > 0, 'default report is missing port typeRef links'
        assert bundles.count() > 0, 'default report is missing bundled wires'
        assert port_wires.count() > 0, 'default report is missing port-addressed wires'

        # Click typeRef link opens typeDef panel showing both definition and authoredDefinition.
        type_link = type_links.first
        type_id = type_link.get_attribute('data-open')
        type_link.click()
        type_panel = page.locator(f'#p-{type_id}')
        expect(type_panel).to_be_visible()
        expect(type_panel).to_contain_text('Definition')
        expect(type_panel).to_contain_text('Authored definition')
        page.keyboard.press('Escape')
        expect(type_panel).to_be_hidden()

        # Click port row opens port panel showing both authoredType and derivedType when they differ.
        diverged_port = page.locator('svg.pic g.port-row[data-open="port-dsp-pcm"]').first
        diverged_port.click()
        port_panel = page.locator('#p-port-dsp-pcm')
        expect(port_panel).to_be_visible()
        expect(port_panel).to_contain_text('Authored type')
        expect(port_panel).to_contain_text('Derived type')
        expect(port_panel).to_contain_text('Float32Array')
        page.keyboard.press('Escape')
        expect(port_panel).to_be_hidden()

        # Click port row with resolvedDefinitions shows inline type definition body without squeezing <dd>.
        cfg_port = page.locator('svg.pic g.port-row[data-open="port-host-cfg"]').first
        cfg_port.locator('text.t-port-name').click()
        cfg_panel = page.locator('#p-port-host-cfg')
        expect(cfg_panel).to_be_visible()
        expect(cfg_panel).to_contain_text('FrameConfig')
        expect(cfg_panel).to_contain_text('sampleRate: number')
        cfg_widths = cfg_panel.evaluate("""el => ({
          dts: [...el.querySelectorAll('.timing-meta dt')].map(d => d.getBoundingClientRect().width),
          dds: [...el.querySelectorAll('.timing-meta dd')].map(d => d.getBoundingClientRect().width),
        })""")
        assert cfg_widths['dts'] and max(cfg_widths['dts']) <= 200, cfg_widths
        assert cfg_widths['dds'] and min(cfg_widths['dds']) >= 220, cfg_widths
        page.keyboard.press('Escape')
        expect(cfg_panel).to_be_hidden()

        # Click bundled wire opens bundle panel.
        bundle = bundles.first
        bundle_id = bundle.get_attribute('data-open')
        bundle.locator('text').first.click()
        bundle_panel = page.locator(f'#p-{bundle_id}')
        expect(bundle_panel).to_be_visible()
        expect(bundle_panel).to_contain_text('bundled')
        expect(bundle_panel).to_contain_text('FrameCfg → FrameCfg')
        expect(bundle_panel).to_contain_text('type:')
        expect(bundle_panel).to_contain_text('flow:')
        page.keyboard.press('Escape')
        expect(bundle_panel).to_be_hidden()

        # Click arrow with arrowProof opens panel showing endpoint, mapping, and flow proof details.
        proof_wire = page.locator('svg.pic g.wire[data-open="contracts-detail-call"]').first
        proof_wire.click()
        proof_panel = page.locator('#p-contracts-detail-call')
        expect(proof_panel).to_be_visible()
        expect(proof_panel).to_contain_text('Arrow proof')
        expect(proof_panel).to_contain_text('Producer port')
        expect(proof_panel).to_contain_text('Consumer port')
        expect(proof_panel).to_contain_text('Type mapping')
        expect(proof_panel).to_contain_text('Flow proof')
        expect(proof_panel).to_contain_text('Matched sites')
        page.keyboard.press('Escape')
        expect(proof_panel).to_be_hidden()

        # Overview <-> detail zoom navigation works without opening the parent box panel.
        zoom_link = page.locator('svg.pic a.zoom-link').first
        zoom_target = zoom_link.get_attribute('href')
        zoom_link.click()
        assert zoom_target and page.url.endswith(zoom_target), f'expected URL to end with {zoom_target}, got {page.url}'
        assert not page.locator('body').evaluate('el => el.classList.contains("open")')
        back_link = page.locator('#pic-contracts-detail .pic-nav a').first
        back_target = back_link.get_attribute('href')
        back_link.click()
        assert back_target and page.url.endswith(back_target), f'expected URL to end with {back_target}, got {page.url}'

        # Omitted links, .au chips, and exact footer proof counts.
        omitted = page.locator('#pic-contracts-overview .pic-omitted')
        expect(omitted).to_be_visible()
        expect(omitted).to_contain_text('Not drawn between drawn boxes')
        assert page.locator('span.au').count() > 0, 'missing .au authored badge chips'
        footer = page.locator('footer.report-footer')
        expect(footer).to_be_visible()
        footer_text = footer.inner_text()
        assert 'arrows' in footer_text and 'ports' in footer_text and 'omitted links' in footer_text, footer_text
        assert 'every lane, element and marker' not in footer_text, footer_text

    return panel_id


def check_fault_preview(page):
    assert blocking(page.evaluate(OVERFLOW)) == [], page.evaluate(OVERFLOW)
    assert page.evaluate(SMALLEST_TEXT, 'svg.pic') >= 9, (
        f"fault preview text shrinks to {page.evaluate(SMALLEST_TEXT, 'svg.pic')} px"
    )
    banner = page.locator('.preview-fault-banner')
    expect(banner).to_be_visible()
    expect(banner).to_contain_text('diagnostic preview')
    colors = page.evaluate("""() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--al-fault)';
      document.body.appendChild(probe);
      const faultRgb = getComputedStyle(probe).color;
      probe.remove();
      const banner = document.querySelector('.preview-fault-banner');
      const wirePath = document.querySelector('svg.pic g.wire.proof-fault path.w');
      const portPin = document.querySelector('svg.pic circle.port-pin.proof-fault');
      return {
        faultRgb,
        bannerColor: banner ? getComputedStyle(banner).color : null,
        bannerBorder: banner ? getComputedStyle(banner).borderTopColor : null,
        wireStroke: wirePath ? getComputedStyle(wirePath).stroke : null,
        pinFill: portPin ? getComputedStyle(portPin).fill : null,
      };
    }""")
    assert colors['bannerColor'] == colors['faultRgb'], colors
    assert colors['bannerBorder'] == colors['faultRgb'], colors
    assert colors['wireStroke'] == colors['faultRgb'], colors
    assert colors['pinFill'] == colors['faultRgb'], colors
    footer_text = page.locator('footer.report-footer').inner_text()
    assert 'fault' in footer_text and 'check passed' not in footer_text, footer_text


def check_wide_contracts(page):
    assert blocking(page.evaluate(OVERFLOW)) == [], page.evaluate(OVERFLOW)
    assert page.locator('svg.pic g.wire.bundle').count() > 0, 'wide fixture missing bundled ports'
    smallest = page.evaluate(SMALLEST_TEXT, 'svg.pic')
    assert smallest >= 9, f'wide 3-lane picture text shrinks to {smallest:.2f} px'
    max_width = page.evaluate("() => Math.max(...[...document.querySelectorAll('svg.pic')].map(s => s.viewBox.baseVal.width))")
    assert max_width <= 1380, f'wide 3-lane SVG width {max_width} px exceeds 1380 px'
    wide_port = page.locator('svg.pic g.port-row[data-open="wide-p-opts"]').first
    wide_port.locator('text.t-port-name').click()
    wide_panel = page.locator('#p-wide-p-opts')
    expect(wide_panel).to_be_visible()
    expect(wide_panel).to_contain_text('ReportCheckOptions')
    widths = wide_panel.evaluate("""el => ({
      dts: [...el.querySelectorAll('.timing-meta dt')].map(d => d.getBoundingClientRect().width),
      dds: [...el.querySelectorAll('.timing-meta dd')].map(d => d.getBoundingClientRect().width),
    })""")
    assert widths['dts'] and max(widths['dts']) <= 200, widths
    assert widths['dds'] and min(widths['dds']) >= 300, widths
    page.keyboard.press('Escape')
    expect(wide_panel).to_be_hidden()


def run_page_audit(html_path, *, allow_faults=False, facts_required=False):
    # Fixture pages carry a sidecar of per-picture facts; a custom report page may not, and the audit runs without it.
    report_facts = html_path.with_suffix('.audit.json')
    if facts_required:
        assert report_facts.exists(), f'missing audit facts for the page audit at {report_facts}'
    cmd = ['node', str(ROOT / 'scripts/audit-pages/run.cjs'), '--html', str(html_path), '--scheme', 'both']
    if report_facts.exists():
        cmd += ['--report', str(report_facts)]
    if allow_faults:
        cmd.append('--allow-faults')
    env = os.environ.copy()
    env.setdefault('ARCHLENS_BROWSER_PYTHON', sys.executable)
    result = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True, timeout=180, check=False)
    assert result.returncode == 0, (
        f'audit-pages failed for {html_path} (exit {result.returncode}):\n{result.stdout}\n{result.stderr}'
    )


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM') or None)
        for scheme in ('light', 'dark'):
            page = browser.new_page(viewport={'width': 1440, 'height': 1000}, color_scheme=scheme)
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.goto(PAGE.as_uri())
            marked = check(page)
            assert not errors, errors
            if SHOTS:
                Path(SHOTS).mkdir(parents=True, exist_ok=True)
                page.keyboard.press('Escape')
                page.screenshot(path=f'{SHOTS}/page-{scheme}.png', full_page=True)
                time_sec = page.locator('section.time-section')
                if time_sec.count() > 0:
                    time_sec.first.screenshot(path=f'{SHOTS}/time-{scheme}.png')
                outcomes_sec = page.locator('section.outcomes')
                if outcomes_sec.count() > 0:
                    outcomes_sec.first.screenshot(path=f'{SHOTS}/outcomes-{scheme}.png')
                page.locator(f'[data-open="{marked}"]').first.click()
                page.screenshot(path=f'{SHOTS}/panel-{scheme}.png')
            page.close()
            if REQUIRE_FULL_REPORT:
                assert FAULT_PAGE.exists(), f'missing diagnostic fault preview fixture at {FAULT_PAGE}'
                fpage = browser.new_page(viewport={'width': 1440, 'height': 1000}, color_scheme=scheme)
                ferrors = []
                fpage.on('pageerror', lambda e: ferrors.append(str(e)))
                fpage.goto(FAULT_PAGE.as_uri())
                check_fault_preview(fpage)
                assert not ferrors, ferrors
                fpage.close()
                assert WIDE_PAGE.exists(), f'missing wide 3-lane fixture at {WIDE_PAGE}'
                wpage = browser.new_page(viewport={'width': 1440, 'height': 1000}, color_scheme=scheme)
                werrors = []
                wpage.on('pageerror', lambda e: werrors.append(str(e)))
                wpage.goto(WIDE_PAGE.as_uri())
                check_wide_contracts(wpage)
                assert not werrors, werrors
                wpage.close()
        browser.close()
    # Deterministic pixel/DOM audit only (never --blind in staging browser tests).
    run_page_audit(PAGE, facts_required=REQUIRE_FULL_REPORT)
    if REQUIRE_FULL_REPORT:
        run_page_audit(FAULT_PAGE, allow_faults=True, facts_required=True)
        run_page_audit(WIDE_PAGE, facts_required=True)
    print(f'report browser checks passed for {PAGE}')


if __name__ == '__main__':
    main()

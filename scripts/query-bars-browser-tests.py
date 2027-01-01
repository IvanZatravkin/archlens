#!/usr/bin/env python3
"""Verify query-bars report pages in light, dark and phone (390 px) viewports."""

import json
import os
import re
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = Path(os.environ.get('ARCHLENS_QUERY_BARS_OUT', ROOT / 'out/query-bars'))
PAGE = Path(os.environ.get('ARCHLENS_QUERY_BARS_PAGE', OUT_DIR / 'report.html'))
EXPECTED = PAGE.parent / 'expected.json'
SHOTS = os.environ.get('ARCHLENS_QUERY_BARS_SHOTS')

INSPECT_JS = """() => {
  const section = document.querySelector('section.picture.query-bars');
  const board = section?.querySelector('.qb-board');
  if (!section || !board) return { missing: true };
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height };
  };
  let minFont = Infinity;
  let minFontSample = '';
  for (const el of document.querySelectorAll('main *')) {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') continue;
    if (el.closest('details:not([open])') && el.tagName !== 'SUMMARY') continue;
    const hasDirectText = [...el.childNodes].some(
      (n) => n.nodeType === Node.TEXT_NODE && n.textContent && n.textContent.trim().length > 0
    );
    if (!hasDirectText) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const fs = parseFloat(st.fontSize || '0');
    if (fs > 0 && fs < minFont) {
      minFont = fs;
      minFontSample = `${el.tagName}.${el.className}:${el.textContent.trim().slice(0, 30)}`;
    }
  }
  const head = board.querySelector('.qb-head');
  const headVisible = head ? getComputedStyle(head).display !== 'none' : false;
  const rows = [...board.querySelectorAll('.qb-row')].map((row) => {
    const link = row.querySelector('a.qb-link');
    const nameEl = row.querySelector('.qb-name');
    const locEl = row.querySelector('.qb-loc');
    const tagEl = row.querySelector('.qb-tag');
    const metrics = [...row.querySelectorAll('.qb-metric')];
    const primary = metrics[0];
    const compare = metrics[1] || null;
    const pBar = primary?.querySelector('.qb-bar-primary');
    const pTrack = primary?.querySelector('.qb-track');
    const pVal = primary?.querySelector('.qb-val');
    const pLbl = primary?.querySelector('.qb-m-lbl');
    let cmp = null;
    if (compare) {
      const covTrack = compare.querySelector('.qb-cov-track');
      const covRan = compare.querySelector('.qb-cov-ran');
      const covRest = compare.querySelector('.qb-cov-rest');
      const missingTrack = compare.querySelector('.qb-missing');
      const missingVal = compare.querySelector('.qb-val.qb-missing');
      const pctEl = compare.querySelector('.qb-cov-pct');
      const subEl = compare.querySelector('.qb-cov-sub');
      const numBar = compare.querySelector('.qb-bar-compare');
      const cLbl = compare.querySelector('.qb-m-lbl');
      let covInnerW = 0;
      if (covTrack) {
        const cs = getComputedStyle(covTrack);
        covInnerW = covTrack.getBoundingClientRect().width
          - parseFloat(cs.borderLeftWidth || '0')
          - parseFloat(cs.borderRightWidth || '0');
      }
      cmp = {
        rect: rect(compare),
        labelVisible: cLbl ? getComputedStyle(cLbl).display !== 'none' : false,
        missing: Boolean(missingTrack && missingVal),
        missingText: missingVal ? missingVal.textContent.trim() : '',
        pctText: pctEl ? pctEl.textContent.trim() : '',
        subText: subEl ? subEl.textContent.trim() : '',
        covTrackInnerW: covInnerW,
        covRanW: covRan ? covRan.getBoundingClientRect().width : 0,
        covRanBg: covRan ? getComputedStyle(covRan).backgroundColor : '',
        hasRest: Boolean(covRest),
        covRestW: covRest ? covRest.getBoundingClientRect().width : 0,
        numBarW: numBar ? numBar.getBoundingClientRect().width : 0,
      };
    }
    return {
      highlighted: row.classList.contains('qb-highlight'),
      href: link ? link.getAttribute('href') || '' : '',
      name: nameEl ? nameEl.textContent.trim() : '',
      loc: locEl ? locEl.textContent.trim() : '',
      tag: tagEl ? tagEl.textContent.trim() : '',
      idRect: rect(row.querySelector('.qb-id-cell')),
      primaryRect: rect(primary),
      primaryLabelVisible: pLbl ? getComputedStyle(pLbl).display !== 'none' : false,
      primaryText: pVal ? pVal.textContent.trim() : '',
      primaryBarW: pBar ? pBar.getBoundingClientRect().width : 0,
      primaryTrackW: pTrack ? pTrack.getBoundingClientRect().width : 0,
      primaryBarBg: pBar ? getComputedStyle(pBar).backgroundColor : '',
      compare: cmp,
    };
  });
  const noteEl = section.querySelector('.qb-coverage-note');
  const note = noteEl ? (() => {
    const st = getComputedStyle(noteEl);
    const r = noteEl.getBoundingClientRect();
    return {
      text: noteEl.textContent.trim(),
      fontSize: parseFloat(st.fontSize || '0'),
      visible: r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden',
      outsideDetails: !noteEl.closest('details'),
      overflows: noteEl.scrollWidth > noteEl.clientWidth + 1 || r.right > window.innerWidth + 1,
    };
  })() : null;
  const headings = [...section.querySelectorAll('.qb-details > summary, .qb-details h3')]
    .map((el) => el.textContent.trim());
  return {
    missing: false,
    paired: board.classList.contains('qb-paired'),
    bodyBg: getComputedStyle(document.body).backgroundColor,
    docScrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
    boardRect: rect(board),
    headVisible,
    minFont,
    minFontSample,
    rows,
    note,
    headings,
    hasDetails: section.querySelectorAll('details').length,
  };
}"""


def ensure_fixture():
    if 'ARCHLENS_QUERY_BARS_PAGE' not in os.environ and (not PAGE.is_file() or not EXPECTED.is_file()):
        subprocess.run(['node', str(ROOT / 'scripts/build-query-bars-fixture.cjs'), str(OUT_DIR)], check=True)
    assert PAGE.is_file(), f'Missing query-bars page: {PAGE}'


def parse_pct(text):
    m = re.match(r'^(\d+(?:\.\d+)?)\s*%$', text)
    assert m, f'Unexpected percentage text: {text!r}'
    return float(m.group(1)) / 100.0


def check_footer_note(data, mode):
    assert data['hasDetails'] >= 1, f'{mode}: missing query details disclosure'
    assert 'How this was found' in data['headings'], f"{mode}: missing 'How this was found' heading"
    for heading in data['headings']:
        assert 'Unmeasured by family' not in heading, f'{mode}: old heading leaked: {heading!r}'
        for fam in ('cpu-profile-by-function', 'istanbul-by-function', 'istanbul-by-file', 'git-history-by-file'):
            assert fam not in heading, f'{mode}: internal family name leaked in heading: {heading!r}'
    note = data['note']
    assert note is not None and note['visible'] and note['outsideDetails'], (
        f'{mode}: visible footer sentence missing or hidden inside disclosure: {note}'
    )
    assert note['fontSize'] >= 12.0, f"{mode}: footer sentence font {note['fontSize']} px < 12 px"
    assert not note['overflows'], f"{mode}: footer sentence overflows: {note}"
    assert re.search(r'\d[\d,]* of \d[\d,]*', note['text']), (
        f"{mode}: footer sentence missing measured-of-total counts: {note['text']!r}"
    )
    if data['paired']:
        assert 'lines of the source that ran at least once' in note['text'], (
            f"{mode}: paired share footer sentence missing share description: {note['text']!r}"
        )


def check_viewport(page, expected, mode, width, theme):
    page.set_viewport_size({'width': width, 'height': 900})
    page.emulate_media(color_scheme=theme)
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.goto(PAGE.as_uri())
    data = page.evaluate(INSPECT_JS)
    assert not errors, f'{mode}: page errors {errors}'
    assert not data.get('missing'), f'{mode}: missing section.picture.query-bars .qb-board'

    rows = data['rows']
    assert len(rows) >= 3, f'{mode}: expected at least 3 rows, got {len(rows)}'
    assert data['docScrollW'] <= data['innerW'], (
        f"{mode}: page overflows viewport ({data['docScrollW']} > {data['innerW']})"
    )
    assert data['minFont'] >= 12.0, (
        f"{mode}: smallest text {data['minFont']} px < 12 px ({data['minFontSample']})"
    )

    is_phone = width <= 860
    assert data['headVisible'] == (not is_phone), f'{mode}: head visibility mismatch'

    for i, row in enumerate(rows):
        assert row['name'], f'{mode} row {i}: missing row name'
        assert '[typescript:' not in row['name'] and '[typescript:' not in row['loc'], (
            f'{mode} row {i}: internal code leaked into {row["name"]!r} / {row["loc"]!r}'
        )
        assert row['href'].startswith('diffs.html#'), f"{mode} row {i}: bad href {row['href']!r}"
        assert row['primaryTrackW'] > 0, f'{mode} row {i}: invisible primary track'
        if not row['primaryText'].startswith('0'):
            assert row['primaryBarW'] > 0, f'{mode} row {i}: invisible primary bar'
            assert row['primaryBarBg'] not in ('', 'none', 'rgba(0, 0, 0, 0)'), f'{mode} row {i}: transparent bar'
        if is_phone:
            assert row['primaryLabelVisible'], f'{mode} row {i}: phone primary label hidden'
            assert row['idRect']['bottom'] <= row['primaryRect']['top'] + 1.5, (
                f'{mode} row {i}: phone row not stacked vertically'
            )
            if row['compare']:
                assert row['compare']['labelVisible'], f'{mode} row {i}: phone compare label hidden'
                assert row['primaryRect']['bottom'] <= row['compare']['rect']['top'] + 1.5, (
                    f'{mode} row {i}: phone compare metric not stacked below primary'
                )
        else:
            assert row['idRect']['right'] <= row['primaryRect']['left'] + 1.5, (
                f'{mode} row {i}: desktop identity overlaps primary'
            )
            if row['compare']:
                assert row['primaryRect']['right'] <= row['compare']['rect']['left'] + 1.5, (
                    f'{mode} row {i}: desktop primary overlaps compare'
                )

        if row['compare'] and not row['compare']['missing'] and row['compare']['pctText']:
            cmp = row['compare']
            assert cmp['covTrackInnerW'] > 0, f'{mode} row {i}: zero coverage track'
            ratio = cmp['covRanW'] / cmp['covTrackInnerW']
            shown = parse_pct(cmp['pctText'])
            assert abs(ratio - shown) <= 0.025, (
                f"{mode} row {i} ({row['name']}): bar ratio {ratio:.3f} != shown {shown:.3f}"
            )

    if expected is not None:
        exp_rows = expected['rows']
        assert len(rows) == len(exp_rows), f'{mode}: expected {len(exp_rows)} rows, got {len(rows)}'
        saw_not_measured = False
        for i, (row, exp) in enumerate(zip(rows, exp_rows)):
            assert row['name'] == exp['name'], f"{mode} row {i}: {row['name']!r} != {exp['name']!r}"
            assert row['loc'] == f"{exp['file']}:{exp['line']}", (
                f"{mode} row {i}: {row['loc']!r} != {exp['file']}:{exp['line']}"
            )
            assert row['primaryText'] == f"{exp['valueMs']:.1f} ms", (
                f"{mode} row {i}: primary {row['primaryText']!r} != {exp['valueMs']:.1f} ms"
            )
            cmp = row['compare']
            assert cmp is not None, f'{mode} row {i}: missing compare cell'
            if exp['covered'] is None:
                saw_not_measured = True
                assert cmp['missing'] and cmp['missingText'] == 'not measured', (
                    f'{mode} row {i}: expected not measured, got {cmp}'
                )
            else:
                share = exp['covered'] / exp['total']
                ratio = cmp['covRanW'] / cmp['covTrackInnerW']
                assert abs(ratio - share) <= 0.025, (
                    f"{mode} row {i} ({row['name']}): bar ratio {ratio:.3f} != share {share:.3f}"
                )
                if exp['covered'] < exp['total']:
                    assert cmp['hasRest'] and cmp['covRestW'] > 0, (
                        f"{mode} row {i}: missing hatched remainder"
                    )
                else:
                    assert not cmp['hasRest'], f"{mode} row {i}: unexpected hatched remainder at 100%"
            if exp.get('highlight'):
                assert row['highlighted'] and row['tag'] == exp['highlight'], (
                    f"{mode} row {i}: expected highlight {exp['highlight']!r}, got {row['tag']!r}"
                )
            else:
                assert not row['highlighted'] and not row['tag'], f"{mode} row {i}: unexpected highlight"
        assert saw_not_measured, f'{mode}: fixture must include a "not measured" row'

    check_footer_note(data, mode)
    for summary in page.locator('section.picture.query-bars details > summary').all():
        summary.click()
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), (
        f'{mode}: expanded disclosures overflow'
    )
    expanded = page.evaluate(INSPECT_JS)
    assert expanded['minFont'] >= 12.0, (
        f"{mode}: expanded disclosure text {expanded['minFont']} px < 12 px ({expanded['minFontSample']})"
    )
    for summary in page.locator('section.picture.query-bars details > summary').all():
        summary.click()

    if SHOTS:
        Path(SHOTS).mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(Path(SHOTS) / f'{mode}.png'), full_page=True)
    return data['bodyBg']


def main():
    ensure_fixture()
    expected = json.loads(EXPECTED.read_text(encoding='utf-8')) if EXPECTED.is_file() else None
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM') or None)
        backgrounds = {}
        for mode, width, theme in (('light', 1400, 'light'), ('dark', 1400, 'dark'), ('phone', 390, 'light')):
            page = browser.new_page()
            backgrounds[mode] = check_viewport(page, expected, mode, width, theme)
            page.close()
        browser.close()
    assert backgrounds['light'] != backgrounds['dark'], f'light and dark backgrounds did not change: {backgrounds}'
    print(f'query-bars browser checks passed for {PAGE} (light, dark, phone 390 px)')


if __name__ == '__main__':
    main()

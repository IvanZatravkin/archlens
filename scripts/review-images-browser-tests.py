"""Exercise native image capture, visible framing and same-environment reproducibility."""
if not __debug__:
    raise SystemExit('Run this browser test without Python optimization; its checks use assert statements.')

from pathlib import Path
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import fitz
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('capture_review_images', ROOT / 'scripts/capture-review-images.py')
exporter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exporter)
out = Path(os.environ.get('ARCHLENS_BROWSER_OUT', ROOT / 'evidence/review-images'))
out.mkdir(parents=True, exist_ok=True)
for name in ['first', 'repeat']:
    shutil.rmtree(out / name, ignore_errors=True)
first = exporter.capture(ROOT / 'out/workspace-history', out / 'first', budget=2)
repeat = exporter.capture(ROOT / 'out/workspace-history', out / 'repeat', budget=2)
assert first['plan'] == repeat['plan']
assert first['identity'] == repeat['identity']
assert first['modelDigest'] == first['identity']['model']
assert len(first['sheets']) == 3
assert [(i['id'], i['factsSha256'], i['geometry'], i['accounting']) for i in first['sheets']] == [
    (i['id'], i['factsSha256'], i['geometry'], i['accounting']) for i in repeat['sheets']]
assert [(i['id'], i['page'], i['factsSha256'], i['geometry']) for i in first['images']] == [
    (i['id'], i['page'], i['factsSha256'], i['geometry']) for i in repeat['images']]

tokens = json.loads(subprocess.run(['node', '-e', "const t=require('./dist/visual-language/tokens.js');console.log(JSON.stringify({light:t.light,dark:t.dark}))"], cwd=ROOT, capture_output=True, text=True, check=True).stdout)


def reader_pages(manifest, directory):
    assert len(manifest['images']) == sum(s['pages'] for s in manifest['sheets'])
    for image in manifest['images']:
        pixels = fitz.Pixmap(directory / image['file'])
        assert (pixels.width, pixels.height) == (image['geometry']['width'], image['geometry']['height'])
        assert max(image['geometry'].values()) <= 2000, image['file']
        assert image['minimumTextPixels'] >= 12, image['file']
        assert 'Architecture policy:' in image['facts'], image['file']
        assert 'not policy violations' in image['facts'], image['file']
        assert 'Consumer → dependency' in image['facts'], image['file']
        assert manifest['identity']['renderer'][:12] in image['facts'], image['file']
        assert f"topology partitions (limit {manifest['capacity']['maxPartitionsPerSheet']})" in image['facts']
        assert len(image['coverage']['wholeConnectedNodeIds']) + len(image['coverage']['connectedNodeIdsElsewhere']) == len(next(s for s in manifest['sheets'] if s['id'] == image['id'])['topology']['nodes'])
        sheet = next(s for s in manifest['sheets'] if s['id'] == image['id'])
        with fitz.open(directory / sheet['pdf']) as document:
            pdf_page = document[image['page'] - 1]
            spans = [span for block in pdf_page.get_text('dict')['blocks'] if 'lines' in block
                     for line in block['lines'] for span in line['spans'] if span['text'].strip()]
            assert min(s['size'] for s in spans) * pixels.width / pdf_page.rect.width >= 12
            policy = next(s for s in spans if 'Architecture policy:' in s['text'])
            assert policy['color'] == int(tokens['light']['ink'][1:], 16), hex(policy['color'])
        assert '#%02x%02x%02x' % tuple(pixels.pixel(1, 1)[:3]) == tokens['light']['canvas'], image['file']
        if 'Compiler printed / may infer:' in image['facts']:
            compact = ''.join(image['facts'].split())
            assert 'compilerprintingmayinfertypes' in compact, image['file']
            assert 'Unavailablesignaturesretaindeclaredsourceonly' in compact, image['file']
            assert 'Resolutiongapscanyieldany/unknown' in compact, image['file']
    for sheet in manifest['sheets']:
        topology = sheet['topology']
        partition_text = {}
        with fitz.open(directory / sheet['pdf']) as document:
            for tile in topology['partitions']:
                marker = f'Topology partition {tile["number"]}/{len(topology["partitions"])}'
                partition_text[tile['number']] = []
                for number in tile['pages']:
                    pdf_page = document[number - 1]
                    spans = [span for block in pdf_page.get_text('dict')['blocks'] if 'lines' in block
                             for line in block['lines'] for span in line['spans']]
                    heading = next(s for s in spans if s['text'].startswith(marker))
                    ends = [s['bbox'][1] for s in spans if s['bbox'][1] > heading['bbox'][1] + 1 and
                            s['text'].startswith(('Topology partition', 'Topology endpoint / route index'))]
                    bounds = fitz.Rect(0, heading['bbox'][1], pdf_page.rect.width, min(ends, default=pdf_page.rect.height))
                    partition_text[tile['number']].append(pdf_page.get_text(clip=bounds))
        for tile in topology['partitions']:
            assert tile['pages'], tile
            for number in tile['pages']:
                text = next(i['facts'] for i in manifest['images'] if i['id'] == sheet['id'] and i['page'] == number)
                assert f'Topology partition {tile["number"]}/{len(topology["partitions"])}' in text
        for item in topology['nodes'] + topology['labels']:
            assert item['partitions'], item
            for partition in item['partitions']:
                tile = topology['partitions'][partition - 1]
                texts = partition_text[partition]
                assert any(''.join(item.get('label', item.get('text')).split()) in ''.join(t.split()) for t in texts), item
        assert sheet['rows'], sheet['id']
        for row in sheet['rows']:
            image = next(i for i in manifest['images'] if i['id'] == sheet['id'] and i['page'] == row['page'])
            assert ''.join(''.join(row['cells']).split()) in ''.join(image['facts'].split())

reader_pages(first, out / 'first')

subprocess.run(['node', '-e', r'''
const fs = require('node:fs');
const {buildViews, snapshotFromText} = require('./dist/review/build');
const {renderReviewViews} = require('./dist/review/report');
const {writeReviewReport} = require('./dist/review/stored');
const save = (name, data) => writeReviewReport(process.argv[1] + '/' + name, data, {replace: true});
const source = 'export function list(items: (string | number)[]) { return items.filter((item): item is string => typeof item === "string"); }';
const before = {'src/old/catalog.ts': source};
const after = {'src/new/catalog.ts': source + '\n' + Array.from({length: 9}, (_,i) => `export const extra${i} = (items: string[]) => ({ items: items.map(item => item) });`).join('\n')};
const data = buildViews(snapshotFromText(before, 'base'), snapshotFromText(after, 'head'),
    {rules: [{name: 'fixture boundary', from: 'src/new/**', to: 'src/old/**'}]});
fs.writeFileSync(process.argv[1] + '/fidelity.json', JSON.stringify(data));
save('fidelity-model', data);
data.review.policy = {rules: []};
fs.writeFileSync(process.argv[1] + '/absent.html', renderReviewViews(data, {modelDigest: 'fixture'}));
delete data.review.policy;
fs.writeFileSync(process.argv[1] + '/unrecorded.html', renderReviewViews(data, {modelDigest: 'fixture'}));
const prefix = Array.from({length: 24}, (_,i) => `parameter${i}: string`).join(', ');
const packageFile = '{"dependencies":{"fresh-library":"1.0.0"}}';
const base = {
    'package.json': packageFile,
    'src/area/local.ts': 'export function retired(){return 1}',
    'src/area/use.ts': 'import {retired} from "./local"; export const result=retired();',
    'src/signature/long.ts': `export function long(${prefix}): "before" {return "before"}`,
};
const head = {
    'package.json': packageFile,
    'src/area/use.ts': base['src/area/use.ts'],
    'src/area/new.ts': 'import "fresh-library"; import "unknown-library"; ' + Array.from({length: 10}, (_,i) => `import "./missing${i}";`).join(' ') + 'export const added=1;',
    'src/signature/long.ts': `export function long(${prefix}): "after" {return "after"}`,
};
save('consequences-model', buildViews(snapshotFromText(base, 'base'), snapshotFromText(head, 'head')));
const unresolved = {
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/local/package.json': '{"name":"@fixture/local","main":"src/absent.ts"}',
    'src/persistent/use.ts': 'import "@fixture/local"; export const n=1;',
};
const wideBase = {}, wideHead = {};
for (let i = 0; i < 14; i++) {
    const area = `area${String(i).padStart(2, '0')}`;
    const file = `src/${area}/entry.ts`;
    wideBase[file] = 'export const value = 1;';
    wideHead[file] = (i < 13 ? `import {value as next} from '../area${String(i+1).padStart(2, '0')}/entry';\n` : '') +
        `export const value = ${i < 13 ? 'next + ' : ''}2;`;
}
save('wide-model', buildViews(snapshotFromText(wideBase, 'base'), snapshotFromText(wideHead, 'head')));
save('unresolved-model', buildViews(snapshotFromText(unresolved, 'base'), snapshotFromText({...unresolved, 'src/persistent/use.ts': 'import "@fixture/local"; export const n=2;'}, 'head')));
''', str(out.resolve())], cwd=ROOT, check=True, timeout=120)

# The Engine's signature renderer is only reached through the compiler-printing path, which
# arch-engine's ts-morph prints cleanly for `readonly []`. This injector makes the head
# revision's `tuple` take the same fail-closed path the CLI test forces (tests/git-cli.test.cjs),
# so the declared-source-only contract is produced by the real fallback, not by a fixture edit.
SIGNATURE_FAULT = r'''const path = require('node:path');
const entry = require.resolve('arch-engine/querying', { paths: [process.cwd()] });
const renderer = require(path.join(path.dirname(entry), 'signature-evidence.js'));
const render = renderer.renderSignature;
renderer.renderSignature = (node, checker, file, print) => {
    if (file !== 'src/signature/native.ts' || node.name?.text !== 'tuple' || !node.getSourceFile().text.includes('if(x.value.length)')) {
        return render(node, checker, file, print);
    }
    return render(
        node,
        {
            ...checker,
            typeToString: () => {
                throw new RangeError('injected at Engine evidence producer');
            },
            signatureToString: () => {
                throw new RangeError('injected at Engine evidence producer');
            },
        },
        file,
        () => '',
    );
};
'''
NATIVE_SIGNATURE = r'''
const {buildViews, snapshotFromText} = require('./dist/review/build');
const {writeReviewReport} = require('./dist/review/stored');
const save = (name, data) => writeReviewReport(process.argv[1] + '/' + name, data, {replace: true});
const native = buildViews(
    snapshotFromText({'src/signature/native.ts': 'export function tuple(x:{value:readonly []}):readonly [] {return x.value;} export const kept=7;'}, 'base'),
    snapshotFromText({'src/signature/native.ts': 'export function tuple(x:{value:readonly []}) {if(x.value.length)return x.value;return x.value;} export const kept=7;'}, 'head'));
native.initialFunction = 'src/signature/native.ts#function:tuple';
save('unavailable-model', native);
'''
with tempfile.TemporaryDirectory() as scratch:
    injector = Path(scratch) / 'signature-fault.cjs'
    injector.write_text(SIGNATURE_FAULT, encoding='utf-8')
    subprocess.run(['node', '--require', str(injector), '-e', NATIVE_SIGNATURE, str(out.resolve())], cwd=ROOT, check=True, timeout=120)
shutil.rmtree(out / 'fidelity', ignore_errors=True)
fidelity = exporter.capture(out / 'fidelity-model', out / 'fidelity', budget=2)
reader_pages(fidelity, out / 'fidelity')
bounded = next(s for s in fidelity['sheets'] if s['scope'] == 'src/new/catalog.ts')
assert len(bounded['diagramOmittedNodeIds']) == 7
assert '4/11 changed top-level owners shown' in bounded['facts']
assert 'outside diagram / unchanged-only omitted' in bounded['facts']
shutil.rmtree(out / 'consequences', ignore_errors=True)
consequences = exporter.capture(out / 'consequences-model', out / 'consequences', budget=4)
reader_pages(consequences, out / 'consequences')
overview = consequences['sheets'][0]
assert any('Greedy coverage: each uncovered signal class' in i['facts'] for i in consequences['images'] if i['id'] == 'overview')
dependency_rows = [r['cells'] for r in overview['rows'] if 'local-missing' in r['cells'][0]]
assert len(dependency_rows) == 8
assert any('0 → 1 / +1' == cells[1] and 'After src/area/use.ts:1' in cells[2] for cells in dependency_rows)
assert any('fresh-library · external' == r['cells'][0] and 'After src/area/new.ts:1' in r['cells'][2] for r in overview['rows'])
assert any('unknown-library · unclassified' == r['cells'][0] for r in overview['rows'])
area = next(a for a in consequences['plan']['areas'] if a['name'] == 'src/area')
assert len([d for d in area['dependencies'] if d['category'] == 'local-missing']) == 11
assert 'After 12/13 unresolved import relationships (11 local-missing, 1 unclassified)' in overview['facts']
assert 'unresolved targets leave dependencies between source owners unknown' in overview['facts']
removed = next(s for s in consequences['sheets'] if s['scope'] == 'src/area/local.ts')
assert any('removed function retired' in r['cells'][0] and 'src/area/use.ts' in r['cells'][1] and '1 → 0' in r['cells'][1] for r in removed['rows'])
long_sheet = next(s for s in consequences['sheets'] if s['scope'] == 'src/signature/long.ts')
long_contract = next(r['cells'][0] for r in long_sheet['rows'] if 'modified function long' in r['cells'][0] and 'Compiler printed / may infer:' in r['cells'][0])
assert '…' in long_contract and '"before"' in long_contract and '"after"' in long_contract
before_excerpt = long_contract.split('Before: ')[1].split('\nAfter: ')[0].split('Compiler printed / may infer: ')[1].split(' · src/')[0]
after_excerpt = long_contract.split('\nAfter: ')[1].split('Compiler printed / may infer: ')[1].split(' · src/')[0]
assert before_excerpt != after_excerpt, long_contract
shutil.rmtree(out / 'unavailable', ignore_errors=True)
unavailable = exporter.capture(out / 'unavailable-model', out / 'unavailable', budget=1)
reader_pages(unavailable, out / 'unavailable')
native_sheet = next(s for s in unavailable['sheets'] if s['scope'] == 'src/signature/native.ts')
native_contract = next(r['cells'][0] for r in native_sheet['rows'] if 'modified function tuple' in r['cells'][0] and 'Signature unavailable; declared source only' in r['cells'][0])
assert 'Before: exported · Compiler printed / may infer:' in native_contract
assert 'After: exported · Signature unavailable; declared source only:' in native_contract
assert 'export function tuple(x:{value:readonly []})' in native_contract
shutil.rmtree(out / 'unresolved', ignore_errors=True)
unresolved = exporter.capture(out / 'unresolved-model', out / 'unresolved', budget=0)
reader_pages(unresolved, out / 'unresolved')
assert 'After: 0 drawn model links between owners (placeholders included)' in unresolved['sheets'][0]['facts']
assert 'src/persistent: Before 1/1 unresolved import relationships (1 local-missing, 0 unclassified) → After 1/1' in unresolved['sheets'][0]['facts']
assert 'unresolved targets leave dependencies between source owners unknown' in unresolved['sheets'][0]['facts']
shutil.rmtree(out / 'wide', ignore_errors=True)
wide = exporter.capture(out / 'wide-model', out / 'wide', budget=0)
reader_pages(wide, out / 'wide')
topology = wide['sheets'][0]['topology']
assert topology['canvas']['width'] > 5000
assert len(topology['nodes']) == 14 and len(topology['routes']) == 13
assert len(topology['partitions']) > 1
assert any(len(route['partitions']) > 1 for route in topology['routes'])
assert set().union(*(set(t['nodeIds']) for t in topology['partitions'])) == {n['id'] for n in topology['nodes']}
assert set().union(*(set(r['after']) for r in topology['routes'])) == set(wide['sheets'][0]['accounting'][1]['drawn'])
assert any('Topology endpoint / route index' in i['facts'] for i in wide['images'])
for constant, value, error in [('MAX_PARTITIONS', 1, 'Topology partition limit 1 exceeded'), ('MAX_PAGES', 1, 'page limit 1 exceeded')]:
    original = getattr(exporter, constant)
    setattr(exporter, constant, value)
    destination = out / f'refused-{constant}'
    shutil.rmtree(destination, ignore_errors=True)
    try:
        exporter.capture(out / 'wide-model', destination, budget=0)
        raise AssertionError(f'{constant} must refuse incomplete output')
    except Exception as failure:
        assert error in str(failure), failure
        assert not (destination / 'manifest.json').exists()
    finally:
        setattr(exporter, constant, original)
assert any(s['pages'] > 1 for s in fidelity['sheets']), 'The fixture must exercise pagination'
try:
    exporter.capture(ROOT / 'out/workspace-history', out / 'first')
    raise AssertionError('Existing image sets must not be overwritten')
except FileExistsError:
    pass
with sync_playwright() as pw:
    launch = {'headless': True, 'args': ['--no-sandbox']}
    if os.environ.get('CHROMIUM'):
        launch['executable_path'] = os.environ['CHROMIUM']
    browser = pw.chromium.launch(**launch)
    try:
        page = browser.new_page(viewport={'width': 1800, 'height': 1200})
        for html, error in [
            ('<div class="ws-area-topology-canvas" style="width:100000px;height:1000px"></div>', 'Topology partition limit 64 exceeded'),
            ('<div class="ws-area-topology-canvas" style="position:relative;width:2000px;height:1100px"><div data-topology-node="large" data-topology-entities="{}" style="width:1800px;height:1100px"><span class="ws-area-topology-name">large</span></div></div>', 'Topology tile capacity 1720×1000px'),
        ]:
            page.set_content(f'<article class="ws-review-image">{html}</article>')
            try:
                exporter.partition_graph(page.locator('.ws-review-image'))
                raise AssertionError('Declared topology capacity must refuse')
            except Exception as failure:
                assert error in str(failure), failure
        for scheme, pinned, expected in [('light', None, 'light'), ('dark', None, 'dark'), ('dark', 'light', 'light'), ('light', 'dark', 'dark')]:
            themed = browser.new_page(viewport={'width': 1800, 'height': 1200}, color_scheme=scheme)
            try:
                themed.goto((out / 'first/review.html').resolve().as_uri(), wait_until='load')
                themed.wait_for_function('()=>!!window.archlensReviewImages')
                themed.evaluate('id=>archlensReviewImages.render(id,2)', first['sheets'][0]['id'])
                themed.locator('.ws-review-image .ws-structure-map[data-ready=true]').wait_for()
                if pinned:
                    themed.evaluate('t=>document.documentElement.setAttribute("data-theme",t)', pinned)
                rgb = themed.evaluate('()=>[getComputedStyle(document.body).backgroundColor,getComputedStyle(document.querySelector(".ws-review-image")).backgroundColor]')
                got = ['#%02x%02x%02x' % tuple(int(x) for x in v[v.index('(') + 1:v.index(')')].split(',')[:3]) for v in rgb]
                assert got == [tokens[expected]['canvas']] * 2, (scheme, pinned, got)
                themed.locator('.ws-review-image').screenshot(path=str(out / f'theme-{scheme}-system{"-pinned-" + pinned if pinned else ""}-image.png'))
            finally:
                themed.close()
        page.goto((out / 'first/review.html').resolve().as_uri(), wait_until='load')
        page.wait_for_function('()=>!!window.archlensReviewImages')
        for image in first['sheets']:
            page.evaluate('id=>archlensReviewImages.render(id,2)', image['id'])
            page.locator('.ws-review-image .ws-structure-map[data-ready=true]').wait_for()
            sheet = page.locator('.ws-review-image')
            for selector in ['.ws-image-scope', '.ws-image-identity', '.ws-image-recipe', '.ws-image-limits', '.ws-diff-legend']:
                assert sheet.locator(selector).first.is_visible(), selector
                assert sheet.locator(selector).first.inner_text().strip(), selector
            text = sheet.inner_text()
            assert 'budget 2' in text and 'Consumer → dependency' in text
            assert first['identity']['renderer'][:12] in text and first['identity']['model'][:12] in text
            assert 'not certified product' in text and 'outside budget' in text.lower()
            assert sheet.locator('.ws-topology-account').count() == 2
            assert sheet.evaluate('''n=>[...n.querySelectorAll('td,th,.ws-image-recipe,.ws-image-identity')].every(e=>e.scrollWidth<=e.clientWidth+1)''')
            wires = sheet.locator('.ws-area-topology-canvas g')
            for wire in wires.all():
                labels = wire.locator('.ws-route-label').all_text_contents()
                assert len(labels) == 3 and labels[0] == labels[1] and '+' in labels[2] and '−' in labels[2]
            occluded = sheet.evaluate('''n=>{
                const labels=[...n.querySelectorAll('.ws-route-label')], cards=[...n.querySelectorAll('[data-topology-node]')];
                const rect=e=>{const r=e.getBoundingClientRect();return {left:r.left-2,top:r.top-2,right:r.right+2,bottom:r.bottom+2}};
                const intersects=(a,b)=>Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1;
                return labels.flatMap((label,i)=>{
                    const r=rect(label), canvas=label.closest('.ws-area-topology-canvas').getBoundingClientRect();
                    const blockedBy=cards.filter(card=>intersects(r,card.getBoundingClientRect())).map(card=>card.dataset.topologyNode);
                    const otherLabels=labels.slice(i+1).filter(other=>intersects(r,rect(other))).map(other=>other.textContent);
                    const clipped=r.left<canvas.left||r.top<canvas.top||r.right>canvas.right||r.bottom>canvas.bottom;
                    return blockedBy.length||otherLabels.length||clipped?[{label:label.textContent,blockedBy,otherLabels,clipped}]:[];
                });
            }''')
            assert not occluded, occluded
            for account in image['accounting']:
                groups = [account[k] for k in ['drawn', 'internal', 'context', 'omitted', 'unmapped']]
                flat = [item for group in groups for item in group]
                assert len(flat) == len(set(flat)) and set(flat) == set(account['eligible'])
        page.evaluate('archlensReviewImages.close()')
        page.get_by_role('button', name='Map', exact=True).click()
        page.locator('.ws-map-scroll[data-ready=true]').wait_for()
        page.get_by_role('button', name='Matrix', exact=True).click()
        page.locator('.ws-matrix-scroll[data-ready=true]').wait_for()
        page.get_by_role('button', name='All files', exact=True).click()
        assert page.locator('#file-list').is_visible()

        page.goto((out / 'fidelity/review.html').resolve().as_uri(), wait_until='load')
        page.wait_for_function('()=>!!window.archlensReviewImages')
        model = json.loads((out / 'fidelity.json').read_text())
        declaration = next(n for n in model['review']['nodes'] if n['id'] == 'src/new/catalog.ts#function:list')
        assert 'string[]' in declaration['after']['signature']
        assert '(string | number)[]' in declaration['after']['signature']
        assert 'return items.filter' not in declaration['after']['signature']
        # The inferred return narrows the input union; it is absent from the captured declaration.
        source = model['review']['sources']['head']['src/new/catalog.ts']
        assert ') { return items.filter' in source and '): string[]' not in source
        for owner in fidelity['plan']['selected']:
            page.evaluate('id=>archlensReviewImages.render(id,2)', owner['id'])
            page.locator('.ws-review-image .ws-structure-map[data-ready=true]').wait_for()
            rows = page.locator('.ws-image-table tbody tr').all()
            witnesses = [cell.inner_text() for row in rows for cell in row.locator('td').all()
                         if '=> ' in cell.inner_text() or '=>\n' in cell.inner_text()]
            assert witnesses, owner['id']
            for text in witnesses:
                assert 'Compiler printed / may infer:' in text, text
                assert 'catalog.ts:1' in text or 'catalog.ts:' in text, text
            for table in page.locator('.ws-image-contracts,.ws-image-candidates').all():
                heading = table.locator('thead').inner_text()
                assert 'compiler printing may infer types' in heading, heading
                assert 'Unavailable signatures retain declared source only' in heading, heading
                assert 'Resolution gaps can yield any/unknown' in heading, heading
        page.goto((out / 'unavailable/review.html').resolve().as_uri(), wait_until='load')
        page.locator('#workspace .delta-flow[data-ready=true]').wait_for()
        signature = page.locator('#workspace .signature-delta')
        assert 'Signature comparison unavailable; declared inputs shown' in signature.inner_text()
        assert 'AFTER: Signature unavailable; declared source only' in signature.inner_text()
        assert 'x.value.length' in page.locator('#workspace .delta-flow').inner_text()
        assert 'export function tuple(x:{value:readonly []})' in signature.locator('.signature-full code').nth(1).text_content()
        for filename, state in [('fidelity/review.html', 'recorded'), ('absent.html', 'absent'), ('unrecorded.html', 'not recorded')]:
            page.goto((out / filename).resolve().as_uri(), wait_until='load')
            page.wait_for_function('()=>!!window.archlensReviewImages')
            page.evaluate('archlensReviewImages.render("overview",2)')
            policy = page.locator('.ws-image-policy').inner_text()
            assert f'Architecture policy: {state} ·' in policy, policy
            assert 'not policy violations' in policy, policy
    finally:
        browser.close()
(out / 'result.json').write_text(json.dumps({'passed': True, 'samePlatformPixelsEqual': [i['sha256'] for i in first['images']] == [i['sha256'] for i in repeat['images']]}))
print('PASS: native image-set capture, framing, accounting, reproducible facts and independent review return')

"""Capture private, reproducible review sheets from an existing immutable model."""
from pathlib import Path
import argparse
import hashlib
from html import escape
import json
import os
import platform
import shutil
import subprocess
import fitz
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
READER_LONG_EDGE = 2000
PAGE_SIZE = 1800
TILE_WIDTH = 1720
TILE_HEIGHT = 1000
TILE_OVERLAP = 320
MAX_PARTITIONS = 64
MAX_PAGES = 128


def partition_graph(sheet):
    return sheet.evaluate(r'''(sheet, limits) => {
        const canvas = sheet.querySelector('.ws-area-topology-canvas');
        const width = canvas.offsetWidth, height = canvas.offsetHeight;
        const starts = (length, size) => {
            const result = [0];
            while (result.at(-1) + size < length) {
                result.push(Math.min(length - size, result.at(-1) + size - limits.overlap));
                if (result.length > limits.maxPartitions) throw Error(`Topology partition limit ${limits.maxPartitions} exceeded`);
            }
            return result;
        };
        const xs = starts(width, limits.width), ys = starts(height, limits.height);
        if (xs.length * ys.length > limits.maxPartitions)
            throw Error(`Topology partition limit ${limits.maxPartitions} exceeded (${xs.length} columns × ${ys.length} rows)`);
        const tiles = ys.flatMap(y => xs.map(x => ({number: 0, x, y,
            width: Math.min(width, limits.width), height: Math.min(height, limits.height)})));
        tiles.forEach((t, i) => t.number = i + 1);
        const origin = canvas.getBoundingClientRect();
        const rect = e => { const r = e.getBoundingClientRect(); return {
            x: r.x - origin.x, y: r.y - origin.y, width: r.width, height: r.height}; };
        const contains = (t, r) => r.x >= t.x - .5 && r.y >= t.y - .5 &&
            r.x + r.width <= t.x + t.width + .5 && r.y + r.height <= t.y + t.height + .5;
        const nodes = [...canvas.querySelectorAll('[data-topology-node]')].map(e => ({
            id: e.dataset.topologyNode, label: e.querySelector('.ws-area-topology-name').textContent,
            bounds: rect(e), ...JSON.parse(e.dataset.topologyEntities),
        }));
        const labels = [...canvas.querySelectorAll('.ws-route-label')].map(e => ({text: e.textContent, bounds: rect(e)}));
        for (const item of [...nodes, ...labels]) {
            item.partitions = tiles.filter(t => contains(t, item.bounds)).map(t => t.number);
            if (!item.partitions.length) throw Error(`Topology tile capacity ${limits.width}×${limits.height}px with ${limits.overlap}px overlap cannot contain ${item.id ?? item.text}`);
        }
        const routes = [...canvas.querySelectorAll('g')].map((g, i) => {
            const hit = g.querySelector('[data-topology-source]');
            const points = JSON.parse(g.querySelector('[data-route]').dataset.route);
            const intersects = t => points.some((p, j) => {
                const q = points[Math.max(0, j-1)];
                return Math.max(p.x,q.x) >= t.x && Math.min(p.x,q.x) <= t.x+t.width &&
                    Math.max(p.y,q.y) >= t.y && Math.min(p.y,q.y) <= t.y+t.height;
            });
            return {id: `R${i+1}`, source: hit.dataset.topologySource, target: hit.dataset.topologyTarget,
                before: JSON.parse(hit.dataset.beforeEdges), after: JSON.parse(hit.dataset.afterEdges),
                partitions: tiles.filter(intersects).map(t => t.number)};
        });
        for (const t of tiles) {
            t.nodeIds = nodes.filter(n => n.partitions.includes(t.number)).map(n => n.id);
            t.routes = routes.filter(r => r.partitions.includes(t.number)).map(r => r.id);
        }
        if (tiles.length > 1) {
            const sections = document.createElement('div');
            sections.className = 'ws-image-partitions';
            for (const t of tiles) {
                const section = document.createElement('section');
                section.style.cssText = 'break-inside:avoid';
                const title = document.createElement('h3');
                title.textContent = `Topology partition ${t.number}/${tiles.length} · column ${xs.indexOf(t.x)+1}/${xs.length}, row ${ys.indexOf(t.y)+1}/${ys.length}`;
                const note = document.createElement('p');
                note.textContent = `${t.nodeIds.length}/${nodes.length} whole connected owners; ${t.routes.length}/${routes.length} route fragments. Cropped routes continue in adjacent partitions; endpoint/route index follows partition ${tiles.length}. Other facts continue after the index.`;
                const viewport = document.createElement('div');
                viewport.style.cssText = `position:relative;overflow:hidden;width:${t.width}px;height:${t.height}px`;
                const copy = canvas.cloneNode(true);
                copy.style.width = `${t.width}px`; copy.style.height = `${t.height}px`;
                const svg = copy.querySelector('svg');
                svg.setAttribute('width', String(t.width)); svg.setAttribute('height', String(t.height));
                svg.setAttribute('viewBox', `${t.x} ${t.y} ${t.width} ${t.height}`);
                for (const e of copy.querySelectorAll('[data-topology-node]')) {
                    const n = nodes.find(n => n.id === e.dataset.topologyNode);
                    if (!n.partitions.includes(t.number)) e.remove();
                    else { e.style.left = `${n.bounds.x-t.x}px`; e.style.top = `${n.bounds.y-t.y}px`; }
                }
                [...copy.querySelectorAll('.ws-route-label')].forEach((e, i) => {
                    if (!labels[i].partitions.includes(t.number)) e.remove();
                });
                viewport.append(copy); section.append(title, note, viewport); sections.append(section);
            }
            const title = document.createElement('h3');
            title.textContent = 'Topology endpoint / route index';
            title.style.breakAfter = 'avoid';
            const table = document.createElement('table'); table.className = 'ws-image-table';
            const head = table.createTHead().insertRow();
            for (const text of ['Route / canonical owners', 'Endpoint partitions / continuing route partitions']) {
                const cell = document.createElement('th'); cell.textContent = text; head.append(cell);
            }
            const body = table.createTBody();
            for (const r of routes) {
                const from = nodes.find(n => n.id === r.source), to = nodes.find(n => n.id === r.target);
                const row = body.insertRow();
                row.insertCell().textContent = `${r.id}: ${from.label} → ${to.label}`;
                row.insertCell().textContent = `Consumer P${from.partitions.join(', P')}; dependency P${to.partitions.join(', P')}; route P${r.partitions.join(', P')}`;
            }
            sections.append(title, table);
            canvas.parentElement.replaceWith(sections);
        }
        else {
            const title = document.createElement('p');
            title.textContent = 'Topology partition 1/1 · complete canvas; other facts continue across pages.';
            title.style.breakAfter = 'avoid';
            canvas.parentElement.before(title);
        }
        return {canvas: {width, height}, partitions: tiles, nodes, labels, routes};
    }''', {'width': TILE_WIDTH, 'height': TILE_HEIGHT, 'overlap': TILE_OVERLAP,
          'maxPartitions': MAX_PARTITIONS})


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def capture(model, destination, budget=4, chromium=None):
    if not 0 <= budget <= 20:
        raise ValueError('Image drill budget must be from 0 to 20.')
    model = Path(model).resolve()
    destination = Path(destination).resolve()
    if not (model / 'report').is_dir():
        raise ValueError('An existing review report directory (the --out of archlens-review) is required.')
    destination.mkdir(parents=True, exist_ok=False)
    shutil.copytree(model / 'report', destination / 'report')
    if (model / 'history.json').is_file():
        shutil.copyfile(model / 'history.json', destination / 'history.json')
    model_digest = subprocess.run(['node', '-e', """
const {readReviewReport,writeReviewHtml}=require('./dist/review/stored');
const review=readReviewReport(process.argv[1]);
if(review.data.workspace?.lazy) throw new Error('Review images require a standalone captured model.');
const refused=writeReviewHtml(process.argv[1],review);
if(refused) throw new Error(refused);
process.stdout.write(review.digest);
""", str(destination)], cwd=ROOT, check=True, timeout=120, capture_output=True, text=True).stdout
    # Header and footer templates render outside the page and cannot read its CSS variables.
    ink = subprocess.run(['node', '-p', "require('./dist/visual-language/tokens').light.ink"],
                         cwd=ROOT, check=True, timeout=60, capture_output=True, text=True).stdout.strip()
    manifest = {
        'schemaVersion': 3,
        'modelDigest': model_digest,
        'htmlSha256': digest(destination / 'review.html'),
        'source': {}, 'assets': {}, 'sheets': [], 'images': [],
        'capacity': {'pageSize': PAGE_SIZE, 'tileWidth': TILE_WIDTH, 'tileHeight': TILE_HEIGHT,
                     'tileOverlap': TILE_OVERLAP, 'maxPartitionsPerSheet': MAX_PARTITIONS,
                     'maxPagesPerSheet': MAX_PAGES},
        'reader': {'maxLongEdge': READER_LONG_EDGE, 'minimumTextPixels': 12,
                   'description': 'Square PNGs fit the observed Claude Code Read delivery: images taller than 2000px were scaled to 2000px high with aspect ratio retained. These exports require no further resize. Width-only overflow, other providers and further vision processing are unqualified.'},
        'platform': {'system': platform.platform(), 'python': platform.python_version(),
                     'rasterizer': fitz.VersionBind},
        'reproducibility': 'Canonical selection, accounting and rendered facts must match. Pixel equality is qualified only for the recorded platform/browser/fonts.',
    }
    for folder in ['src', 'scripts']:
        for path in sorted((ROOT / folder).rglob('*')):
            if path.is_file() and path.suffix in ['.ts', '.js', '.cjs', '.py', '.css', '.html']:
                manifest['source'][str(path.relative_to(ROOT))] = digest(path)
    for name in ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'requirements-browser.txt']:
        manifest['source'][name] = digest(ROOT / name)
    for name in ['bundle.js', 'style.css', 'shell.html']:
        manifest['assets'][name] = digest(ROOT / 'dist/review-viewer' / name)
    errors = []
    requests = []
    with sync_playwright() as pw:
        launch = {'headless': True, 'args': ['--no-sandbox']}
        if chromium or os.environ.get('CHROMIUM'):
            launch['executable_path'] = chromium or os.environ['CHROMIUM']
        browser = pw.chromium.launch(**launch)
        try:
            manifest['platform']['browser'] = browser.version
            context = browser.new_context(viewport={'width': 1800, 'height': 1200}, color_scheme='light',
                                          reduced_motion='reduce', device_scale_factor=1)
            page = context.new_page()
            page.set_default_timeout(45000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            uri = (destination / 'review.html').as_uri()
            context.route('**/*', lambda route: route.continue_() if route.request.url == uri else
                          (requests.append(route.request.url), route.abort()))
            page.goto(uri, wait_until='load', timeout=120000)
            page.wait_for_function('()=>!!window.archlensReviewImages', timeout=120000)
            manifest['identity'] = json.loads(page.locator('#report-identity').text_content())
            manifest['plan'] = page.evaluate('(budget)=>archlensReviewImages.plan(budget)', budget)
            manifest['endpoints'] = page.evaluate('''()=>{const d=JSON.parse(document.getElementById('review-data').textContent).review;return {base:d.base,head:d.head,policy:d.policy??null,limitations:d.limitations}}''')
            for rank, owner in enumerate([None] + manifest['plan']['selected']):
                image_id = 'overview' if owner is None else owner['id']
                page.evaluate('([id,budget])=>archlensReviewImages.render(id,budget)', [image_id, budget])
                page.locator('.ws-review-image .ws-structure-map[data-ready=true]').wait_for()
                if page.locator('.ws-review-image [role=alert]').count():
                    raise RuntimeError(page.locator('.ws-review-image [role=alert]').all_text_contents())
                sheet = page.locator('.ws-review-image')
                sheet.evaluate("n=>{n.dataset.capture='true';n.style.width='1800px'}")
                page.mouse.move(0, 0)
                stem = f'{rank:02d}-' + ('overview' if owner is None else 'drill')
                facts = sheet.inner_text()
                geometry = sheet.evaluate('''n=>({width:n.offsetWidth,height:n.offsetHeight,routes:[...n.querySelectorAll('[data-route]')].map(p=>p.dataset.route)})''')
                rows = sheet.locator('tbody tr').evaluate_all('(rows)=>rows.map(row=>[...row.cells].map(cell=>cell.innerText))')
                topology = partition_graph(sheet)
                partitions = len(topology['partitions'])
                scope = owner['path'] if owner else 'entire interval'
                policy = sheet.locator('.ws-image-policy').inner_text()
                header = f'''<div style="font:22px/1.25 sans-serif;color:{ink};width:100%;padding:0 40px;overflow-wrap:anywhere">
<b>{escape(scope)}</b> · Recipe v{manifest['plan']['recipeVersion']} · budget {budget} drills<br>
{escape(sheet.locator('.ws-image-identity').first.inner_text())}<br>
SHA256 model {manifest['identity']['model'][:12]} · renderer {manifest['identity']['renderer'][:12]}<br>
<b>{escape(policy)}</b><br>
Consumer → dependency · + added · − removed · Δ retained/members changed · T test-tagged · U untagged, not certified product · ? unknown
</div>'''
                footer = f'''<div style="font:20px/1.25 sans-serif;color:{ink};width:100%;padding:0 40px;overflow-wrap:anywhere">
{partitions} topology partitions (limit {MAX_PARTITIONS}); pages limit {MAX_PAGES}. {len(manifest['plan']['omitted'])} eligible owners outside budget; omissions in manifest / HTML.<br>
{len(topology['nodes'])} connected owners / {len(topology['routes'])} routes across these partitions; endpoint index when partitioned. Other members/rows in manifest / HTML.
Page <span class="pageNumber"></span>/<span class="totalPages"></span> · Claude Read observed height cap 2000px; square export ≤ {READER_LONG_EDGE}px
</div>'''
                pdf_path = destination / (stem + '.pdf')
                page.pdf(path=str(pdf_path), width=f'{PAGE_SIZE}px', height=f'{PAGE_SIZE}px',
                         margin={'top': '240px', 'bottom': '80px'}, print_background=True,
                         display_header_footer=True, header_template=header, footer_template=footer)
                sheet_record = {
                    'id': image_id, 'scope': scope, 'pdf': pdf_path.name, 'pdfSha256': digest(pdf_path),
                    'facts': facts, 'factsSha256': hashlib.sha256(facts.encode()).hexdigest(),
                    'geometry': geometry, 'topology': topology,
                    'diagramOmittedNodeIds': json.loads(sheet.locator('.ws-structure-map').get_attribute('data-image-node-omissions') or '[]'),
                    'accounting': sheet.locator('.ws-topology-account').evaluate_all('(nodes)=>nodes.map(n=>({side:n.dataset.topologySide,...JSON.parse(n.dataset.topologyMembership)}))'),
                }
                output_rows = sheet.locator('tbody tr').evaluate_all('(rows)=>rows.map(row=>[...row.cells].map(cell=>cell.innerText))')
                page_texts = []
                with fitz.open(pdf_path) as document:
                    sheet_record['pages'] = len(document)
                    if len(document) > MAX_PAGES:
                        raise RuntimeError(f'{stem}: page limit {MAX_PAGES} exceeded ({len(document)} pages)')
                    for number, pdf_page in enumerate(document, 1):
                        scale = min(96 / 72, (READER_LONG_EDGE - .01) / max(pdf_page.rect.width, pdf_page.rect.height))
                        spans = [span for block in pdf_page.get_text('dict')['blocks'] if 'lines' in block
                                 for line in block['lines'] for span in line['spans'] if span['text'].strip()]
                        minimum = min(span['size'] * scale for span in spans)
                        if minimum < manifest['reader']['minimumTextPixels']:
                            raise RuntimeError(f'{stem} page {number}: text shrinks to {minimum:.1f}px at reader scale')
                        filename = f'{stem}-{number:02d}.png'
                        pixels = pdf_page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
                        pixels.save(destination / filename)
                        text = pdf_page.get_text()
                        page_texts.append(''.join(text.split()))
                        manifest['images'].append({
                            'file': filename, 'id': image_id, 'scope': scope, 'page': number, 'pages': len(document),
                            'sha256': digest(destination / filename), 'facts': text,
                            'factsSha256': hashlib.sha256(text.encode()).hexdigest(),
                            'geometry': {'width': pixels.width, 'height': pixels.height},
                            'minimumTextPixels': minimum,
                        })
                for tile in topology['partitions']:
                    marker = ''.join(f"Topology partition {tile['number']}/{partitions}".split())
                    tile['pages'] = [n for n, text in enumerate(page_texts, 1) if marker in text]
                    if not tile['pages']:
                        raise RuntimeError(f'{stem}: missing topology partition {tile["number"]}')
                for image in (i for i in manifest['images'] if i['id'] == image_id):
                    tiles = [t for t in topology['partitions'] if image['page'] in t['pages']]
                    node_ids = sorted({n for t in tiles for n in t['nodeIds']})
                    route_ids = sorted({r for t in tiles for r in t['routes']})
                    image['coverage'] = {
                        'partitions': [t['number'] for t in tiles],
                        'wholeConnectedNodeIds': node_ids, 'routeFragments': route_ids,
                        'connectedNodeIdsElsewhere': [n['id'] for n in topology['nodes'] if n['id'] not in node_ids],
                        'routesElsewhere': [r['id'] for r in topology['routes'] if r['id'] not in route_ids],
                        'canonicalAccounting': 'sheets[].accounting; plan retains the complete eligible population',
                    }
                sheet_record['rows'] = []
                for cells in output_rows:
                    row_text = ''.join(''.join(cells).split())
                    matching = [number for number, text in enumerate(page_texts, 1) if row_text in text]
                    if not matching:
                        raise RuntimeError(f'{stem}: a detail row was clipped or split across pages: {cells[0]}')
                    if cells in rows:
                        sheet_record['rows'].append({'cells': cells, 'page': matching[0]})
                manifest['sheets'].append(sheet_record)
            context.close()
        finally:
            browser.close()
    if errors or requests:
        raise RuntimeError({'pageErrors': errors, 'unexpectedRequests': requests})
    (destination / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(f"Captured {len(manifest['images'])} images at {destination}")
    for area in manifest['plan']['areas']:
        print(f"{area['name']}: {len(area['drilled'])} drilled, {len(area['omitted'])} eligible owners outside budget")
    return manifest


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('model')
    parser.add_argument('destination', help='New private output directory; existing directories are refused')
    parser.add_argument('--budget', type=int, default=4)
    parser.add_argument('--chromium')
    args = parser.parse_args()
    capture(args.model, args.destination, args.budget, args.chromium)

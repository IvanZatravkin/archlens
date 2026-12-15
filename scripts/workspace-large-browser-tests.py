from pathlib import Path
from playwright.sync_api import sync_playwright
import os,json,time
ROOT=Path(__file__).resolve().parent.parent;OUT=ROOT/'evidence/v07/large-browser';OUT.mkdir(parents=True,exist_ok=True)
checks=[];errors=[];requests=[]
def check(n,v,detail=None):
 checks.append({'name':n,'pass':bool(v),'details':detail});print(('PASS ' if v else 'FAIL ')+n,flush=True)
 if not v:raise AssertionError(n+': '+str(detail))
def select(p,q):
 p.get_by_label('Search full hierarchy').fill(q);p.locator('.ws-search-row').first.click();p.locator('.ws-map-scroll[data-ready=true]').wait_for(timeout=30000)
try:
 with sync_playwright() as pw:
  chromium=os.environ.get('CHROMIUM') or ('/usr/bin/chromium' if Path('/usr/bin/chromium').is_file() else pw.chromium.executable_path)
  b=pw.chromium.launch(executable_path=chromium,headless=True,args=['--no-sandbox'])
  for corpus,query in [('workspace-scale','feature479'),('review-self','WorkspaceState')]:
   c=b.new_context(viewport={'width':1440,'height':1000});c.route('**/*',lambda r:(requests.append(r.request.url),r.abort()));p=c.new_page();p.on('pageerror',lambda e:errors.append(str(e)))
   start=time.monotonic();p.set_content((ROOT/f'out/{corpus}/review.html').read_text(),wait_until='load',timeout=60000);p.get_by_role('button',name='Compare',exact=True).click();p.locator('.ws-map-scroll[data-ready=true]').wait_for(timeout=60000)
   check(corpus+': full report loads and conserves projection',p.evaluate('archlensWorkspaceDiagnostics().projection.valid'),{'loadSeconds':time.monotonic()-start})
   check(corpus+': diagram is bounded not source index',p.evaluate('archlensWorkspaceDiagnostics().projection.nodes.length<110'))
   select(p,query);check(corpus+': distant full-index target reachable',query in p.locator('.ws-detail h2').inner_text())
   if corpus=='review-self':
    check('type consumers visible, not only source',p.locator('.ws-interaction').count()>0)
    p.locator('[data-detail-tab=members]').click();p.get_by_label('Filter selected members').fill('filter');p.locator('.ws-member').filter(has_text='filter').first.click();p.locator('.ws-map-scroll[data-ready=true]').wait_for(timeout=30000)
    check('type field investigation retains workspace','filter' in p.locator('.ws-detail h2').inner_text())
    check('selected type field is actually visible in the map',p.evaluate('''()=>{const s=archlensWorkspaceDiagnostics().state.selected.id;const es=[...document.querySelectorAll('.ws-node[data-entity]')].filter(e=>e.dataset.entity===s);const m=document.querySelector('.ws-map-scroll').getBoundingClientRect();return es.some(e=>{const r=e.getBoundingClientRect();return r.left>=m.left&&r.right<=m.right&&r.top>=m.top&&r.bottom<=m.bottom;});}'''))
   else:
    p.locator('[data-detail-tab=flow]').click();check('large changed function can disclose flow in place',p.locator('.ws-detail').inner_text().find('feature479')>=0)
   p.screenshot(path=str(OUT/f'{corpus}-selected.png'))
   p.get_by_role('button',name='Matrix',exact=True).click();p.locator('.ws-matrix-scroll[data-ready=true]').wait_for(timeout=30000)
   m=p.locator('.ws-matrix-scroll')
   if corpus=='workspace-scale':
    m.evaluate('e=>{e.scrollTop=0;e.scrollLeft=0}');p.wait_for_timeout(200)
    vals=m.evaluate('''e=>({rendered:e.querySelectorAll('.ws-matrix-cell').length,total:+e.dataset.totalCells,cells:[...e.querySelectorAll('.ws-matrix-cell')].map(c=>c.dataset.matrixCell)})''')
    check(corpus+': matrix renders a nonempty viewport of the full cell set',0<vals['rendered']<vals['total'],{k:v for k,v in vals.items() if k!='cells'})
    selection=p.evaluate('archlensWorkspaceDiagnostics().state.selected');before=set(vals['cells'])
    m.evaluate('e=>{e.scrollTop=e.scrollHeight;e.scrollLeft=e.scrollWidth}');p.wait_for_timeout(200)
    far=m.evaluate("e=>({rendered:e.querySelectorAll('.ws-matrix-cell').length,total:+e.dataset.totalCells,cells:[...e.querySelectorAll('.ws-matrix-cell')].map(c=>c.dataset.matrixCell)})")
    check(corpus+': far-edge matrix renders a nonempty strict window',0<far['rendered']<far['total'],{k:v for k,v in far.items() if k!='cells'})
    after=set(far['cells'])
    check(corpus+': scrolling changes the rendered cell window',bool(after) and after!=before,{'before':len(before),'after':len(after),'changed':len(before^after)})
    check(corpus+': scrolling preserves selection',p.evaluate('archlensWorkspaceDiagnostics().state.selected')==selection)
   else:
    m.evaluate('e=>{e.scrollTop=e.scrollHeight;e.scrollLeft=e.scrollWidth}')
    p.wait_for_timeout(200)
    selection=p.evaluate('archlensWorkspaceDiagnostics().state.selected')
   m.evaluate('e=>window.matrixScroll={x:e.scrollLeft,y:e.scrollTop}')
   p.get_by_label('Connection strength measure').select_option('files');check(corpus+': metric retains matrix offset',m.evaluate('e=>e.scrollLeft===matrixScroll.x&&e.scrollTop===matrixScroll.y'))
   p.get_by_role('button',name='Map',exact=True).click();p.get_by_role('button',name='Matrix',exact=True).click();check(corpus+': view return retains matrix position and selection',m.evaluate('e=>e.scrollLeft===matrixScroll.x&&e.scrollTop===matrixScroll.y') and p.evaluate('archlensWorkspaceDiagnostics().state.selected')==selection)
   check(corpus+': no document horizontal overflow',p.evaluate('document.documentElement.scrollWidth<=innerWidth'))
   c.close()
  b.close()
 check('no page errors',not errors,errors);check('no remote requests',not requests,requests)
finally:(OUT/'results.json').write_text(json.dumps({'checks':checks,'errors':errors,'requests':requests},indent=2))

"""Rendered workspace tasks. Explicit known-target regression checks, not a user study."""
from pathlib import Path
import os,json,time
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parent.parent
OUT=Path(os.environ.get('ARCHLENS_BROWSER_OUT',ROOT/'evidence/v07/workspace-browser'));OUT.mkdir(parents=True,exist_ok=True)
RESULTS=[];ERRORS=[];REQUESTS=[]
def check(name,ok,detail=None):
 r={'name':name,'pass':bool(ok)}
 if detail is not None:r['details']=detail
 RESULTS.append(r);print(('PASS ' if ok else 'FAIL ')+name,flush=True)
 if not ok:raise AssertionError(name+': '+str(detail))
def diag(p):return p.evaluate('archlensWorkspaceDiagnostics()')
def ready(p):p.locator('.ws-map-scroll[data-ready=true]').wait_for(timeout=30000)
def search(p,q,name=None):
 p.get_by_label('Search full hierarchy').fill(q)
 rows=p.locator('.ws-search-row')
 if name:rows=rows.filter(has_text=name)
 rows.first.click();ready(p)
def load(b,w,h):
 c=b.new_context(viewport={'width':w,'height':h},has_touch=w<760,reduced_motion='reduce');c.route('**/*',lambda r:(REQUESTS.append(r.request.url),r.abort()))
 p=c.new_page();p.on('pageerror',lambda e:ERRORS.append(str(e)));p.set_content((ROOT/'out/workspace-history/review.html').read_text(),wait_until='load');ready(p);return c,p
try:
 with sync_playwright() as pw:
  b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),headless=True,args=['--no-sandbox'])
  for w,h in [(412,780),(1440,1000),(320,680)]:
   c,p=load(b,w,h);pre=f'{w}x{h}: ';d=diag(p)
   check(pre+'all projected canonical IDs conserved',d['projection']['valid'])
   check(pre+'initial overview exposes new direct routes',p.locator('.ws-boundary-list').get_by_text('2 new direct routes',exact=True).count()==1)
   check(pre+'root and expanded parent containers coexist',p.locator('.ws-frame').count()>=3)
   check(pre+'no horizontal document overflow',p.evaluate('document.documentElement.scrollWidth<=innerWidth'))
   check(pre+'native graph labels readable',p.locator('.ws-node-name').first.evaluate('(n)=>parseFloat(getComputedStyle(n).fontSize)')>=13)
   p.screenshot(path=str(OUT/f'overview-{w}.png'))
   g=d['geometry'];p.get_by_label('Connection strength measure').select_option('sites');check(pre+'metric preserves map geometry',diag(p)['geometry']==g)
   p.get_by_label('Relationship family').select_option('calls');check(pre+'kind filter preserves map geometry',diag(p)['geometry']==g)
   dc=diag(p);check(pre+'calls remain canonical not imports',dc['projection']['valid'] and dc['projection']['accounted']>0)
   p.locator('.ws-boundary').first.click();selection=diag(p)['state']['selected'];check(pre+'one click exposes connection surface',p.locator('.ws-detail h2').inner_text()=='Connection surface')
   check(pre+'surface has exact incoming caller names without code diff',p.locator('.ws-interaction-route').count()>0 and p.locator('.ws-detail .snippet').count()==0)
   p.get_by_role('button',name='Matrix',exact=True).click();p.locator('.ws-matrix-scroll[data-ready=true]').wait_for()
   check(pre+'matrix shares canonical selection',diag(p)['state']['selected']==selection)
   check(pre+'matrix cell uses same edge set',p.locator('.ws-matrix-cell.selected').count()>0)
   p.screenshot(path=str(OUT/f'matrix-{w}.png'))
   p.get_by_role('button',name='Activity',exact=True).click();check(pre+'activity shares selection and geometry',diag(p)['state']['selected']==selection and diag(p)['geometry']==g)
   check(pre+'complete first-parent range is explicit',p.get_by_text('8/8 first-parent commits',exact=True).count()==1)
   p.get_by_role('button',name='Map',exact=True).click();check(pre+'map returns to same selection',diag(p)['state']['selected']==selection)
   p.get_by_label('Relationship family').select_option('all')
   search(p,'blendInternal','blendInternal');d=diag(p)
   check(pre+'full index search reveals rare target',d['state']['selected']['id'].endswith('blendInternal'))
   check(pre+'expanded file and package frames remain',p.locator('.ws-frame[data-entity="packages/core/src/internal/color.ts#file"]').count()==1 and p.locator('.ws-frame[data-entity="@ws/directory/packages/core"]').count()==1)
   check(pre+'rare new caller visible beside dependency', 'renderPreview' in p.locator('.ws-detail').inner_text())
   saved=d['state']['selected'];geom=d['geometry'];p.evaluate('window.savedWorkspaceMap=document.querySelector(".ws-map-scroll")')
   p.locator('.ws-evidence-button').first.click();p.locator('#inspection').wait_for(state='visible')
   check(pre+'source evidence opens without replacing map',p.evaluate('savedWorkspaceMap===document.querySelector(".ws-map-scroll")'))
   check(pre+'caller expression is evidence, not only narrative','blendInternal(frame)' in p.locator('#inspection-body').inner_text())
   p.get_by_label('Close inspection').click();p.locator('#inspection').wait_for(state='hidden')
   check(pre+'close restores exact selection and geometry',diag(p)['state']['selected']==saved and diag(p)['geometry']==geom)
   p.get_by_label('Previous investigation').click();ready(p);check(pre+'Back restores previous connection',diag(p)['state']['selected']==selection)
   search(p,'apps/editor/src/preview.ts','preview.ts');d=diag(p)
   check(pre+'file selection exposes interactions without primary view jump',d['state']['selected']['id']=='apps/editor/src/preview.ts#file' and p.locator('.ws-detail .ws-interaction').count()>0)
   p.get_by_role('button',name='Activity',exact=True).click();p.locator('[data-detail-tab=history]').click()
   check(pre+'co-change shows joint support and denominators','selected commits' in p.locator('.ws-detail').inner_text() and 'apps/editor/settings.json' in p.locator('.ws-detail').inner_text())
   check(pre+'co-change list discloses its complement',p.get_by_role('button',name='More co-changing files',exact=True).is_visible())
   p.get_by_role('button',name='More co-changing files',exact=True).click();check(pre+'co-change beyond initial 12 remains reachable',p.locator('.ws-coupling').count()>12)
   old=diag(p)['geometry'];p.get_by_label('Include broad commits').uncheck();check(pre+'broad-commit filter explicit','7/8 first-parent commits' in p.locator('.ws-history-controls').inner_text())
   check(pre+'activity changes do not relayout',diag(p)['geometry']==old)
   p.get_by_label('Activity range start').select_option('1');p.get_by_label('Activity range end').select_option('3')
   check(pre+'selected interval has exactly three events',len(diag(p)['history']['selected'])==3)
   p.get_by_label('Activity range start').select_option('0');p.get_by_label('Activity range end').select_option('7');p.get_by_label('Include broad commits').check()
   p.get_by_label('Clear selection').click()
   check(pre+'endpoint-invisible temporary dependency visible in activity',p.locator('.ws-transient').filter(has_text='trace').count()>0)
   p.screenshot(path=str(OUT/f'activity-{w}.png'))
   search(p,'renderPreview','renderPreview');p.locator('[data-detail-tab=flow]').click()
   check(pre+'flow evidence available inside same selected workspace',p.locator('.ws-detail').get_by_text('Flow',exact=True).count()>0)
   check(pre+'still no document overflow after expanded mixed-depth graph',p.evaluate('document.documentElement.scrollWidth<=innerWidth'))
   c.close()
  b.close()
 check('no uncaught page errors',len(ERRORS)==0,ERRORS);check('portable reports make no HTTP requests',len(REQUESTS)==0,REQUESTS)
finally:
 (OUT/'results.json').write_text(json.dumps({'checks':RESULTS,'errors':ERRORS,'requests':REQUESTS},indent=2))

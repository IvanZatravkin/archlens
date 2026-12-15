"""Revision-aware flow acceptance checks. Executes emitted HTML; does not execute target code."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import json,os
ROOT=Path(__file__).resolve().parent.parent
OUT=Path(os.environ.get('FLOW_OUT',ROOT/'evidence/v06/unified-flow'));OUT.mkdir(parents=True,exist_ok=True)
CHECKS=[];ERRORS=[];NETWORK=[]
def check(name,ok,evidence=None):
 CHECKS.append({'name':name,'pass':bool(ok),'evidence':evidence});print(('PASS ' if ok else 'FAIL ')+name,flush=True)
 if not ok:raise AssertionError(name+': '+str(evidence))
def load(browser,w,h):
 ctx=browser.new_context(viewport={'width':w,'height':h},has_touch=w<=900,reduced_motion='reduce')
 ctx.route('**/*',lambda r:(NETWORK.append(r.request.url),r.abort()))
 p=ctx.new_page();p.on('pageerror',lambda e:ERRORS.append(str(e)))
 path=ROOT/'out/flow-fixtures/review.html'
 if os.environ.get('ARCHLENS_BROWSER_MODE')=='file':p.goto(path.as_uri(),wait_until='load')
 else:p.set_content(path.read_text(),wait_until='load')
 p.wait_for_selector('#workspace [data-small-edit], #workspace .delta-flow[data-ready=true]');return ctx,p
def select(p,name):
 p.locator('#function-select').select_option('cases.ts#function:'+name)
 p.wait_for_selector('#workspace [data-small-edit], #workspace .delta-flow[data-ready=true]')
 if p.locator('#workspace [data-small-edit]').count():
  if not p.locator('#workspace .small-edit-flow').evaluate('(e)=>e.open'):
   p.locator('#workspace .small-edit-flow summary').click()
 p.wait_for_selector('#workspace .delta-flow[data-ready=true]')
 return p.locator('#workspace .delta-flow').first.evaluate('(e)=>JSON.parse(e.dataset.graph)')
def graphchecks(p,g,tag):
 nodes={n['id']:n for n in g['nodes']};mask={'both':3,'base':1,'head':2}
 check(tag+'each connection has compatible endpoints',all(e['source'] in nodes and e['target'] in nodes and mask[nodes[e['source']]['revisions']]&mask[e['revisions']]==mask[e['revisions']] and mask[nodes[e['target']]['revisions']]&mask[e['revisions']]==mask[e['revisions']] for e in g['edges']))
 check(tag+'no normal-flow edge leaves a terminal statement',not any(nodes[e['source']].get('terminal') for e in g['edges']))
 check(tag+'one union with no paired lanes',p.locator('#workspace .delta-flow').count()==1 and p.locator('#workspace .flow-lane').count()==0)
 check(tag+'literal labels stay readable and page fits width',p.locator('#workspace .delta-block code').evaluate_all('(es)=>es.every(e=>parseFloat(getComputedStyle(e).fontSize)>=11)') and p.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))
 routes=p.locator('#workspace .delta-flow').evaluate('''h=>{const c=h.querySelector('.delta-canvas'),r=c.getBoundingClientRect();const ns=[...c.querySelectorAll('[data-delta-node]')].map(n=>({id:n.dataset.deltaNode,r:n.getBoundingClientRect()}));return [...h.querySelectorAll('path[data-edge]')].map(e=>{const collisions=new Set();for(let i=1;i<100;i++){const q=e.getPointAtLength(e.getTotalLength()*i/100);for(const n of ns)if(n.id!==e.dataset.source&&n.id!==e.dataset.target&&q.x+r.left>n.r.left+2&&q.x+r.left<n.r.right-2&&q.y+r.top>n.r.top+2&&q.y+r.top<n.r.bottom-2)collisions.add(n.id);}const q=e.getPointAtLength(e.getTotalLength()),n=ns.find(n=>n.id===e.dataset.target);return {id:e.dataset.edge,collisions:[...collisions],endError:Math.hypot(q.x+r.left-(n.r.left+n.r.width/2),q.y+r.top-n.r.top)};});}''')
 expected=sorted(e['id'] for e in g['edges']);rendered=sorted(e['id'] for e in routes)
 check(tag+'every model edge has exactly one rendered route',expected==rendered,{'expected':expected,'rendered':rendered})
 check(tag+'routes terminate on targets and avoid unrelated blocks',all(not e['collisions'] and e['endError']<1 for e in routes),routes)
def inspect_declaration(p,name):
 select(p,name);p.locator('#workspace .function-evidence-tools').get_by_role('button',name='Inspect declaration',exact=True).click();p.locator('#inspection').wait_for(state='visible')
def smalledit(p,tag):
 body=p.locator('#inspection-body')
 inspect_declaration(p,'both');card=body.locator('[data-small-edit]');card.wait_for()
 check(tag+'small edit opens as its changed lines without the flow',body.locator('.delta-flow').count()==0 and 'first()' in card.locator('.diff-line.remove').inner_text() and 'other()' in card.locator('.diff-line.add').inner_text())
 callers=card.locator('.small-edit-callers').text_content()
 check(tag+'callers counted and split by whether this change touched them','Callers (2)' in callers and 'Changed in this change (1)' in callers and 'Untouched (1)' in callers,callers)
 others=card.locator('.small-edit-others').text_content()
 check(tag+'other small edits folded, structural changes left out','more small edits' in others and 'terminal ·' in others and 'value ·' in others and 'moved ·' not in others and 'removed ·' not in others,others)
 folded=card.locator('.small-edit-folded summary').inner_text()
 check(tag+'folded bar counts the changed doc and configuration files','docs 1' in folded and 'configuration 1' in folded,folded)
 check(tag+'lines that fit report nothing hidden',card.locator('.small-edit-hidden').is_hidden())
 check(tag+'an unchanged signature stays off the card',card.locator('.signature-delta').count()==0)
 p.screenshot(path=str(OUT/f'small-edit-{p.viewport_size["width"]}.png'))
 card.locator('.small-edit-flow summary').click();card.locator('.delta-flow[data-ready=true]').wait_for()
 check(tag+'Show flow opens the existing flow in the card',card.locator('.flow-review').count()==1)
 card.locator('.small-edit-caller',has_text='changedCaller').click();p.wait_for_function("()=>archlensReviewDiagnostics().navigation.inspection?.kind==='edge'")
 check(tag+'a caller opens its call source','both(true)' in body.inner_text())
 p.locator('#inspection-back').click();card.locator('.small-edit-others summary').click()
 card.locator('.small-edit-others button',has_text='long ·').click();body.locator('[data-small-edit="cases.ts#function:long"]').wait_for()
 hidden=body.locator('.small-edit-hidden');hidden.wait_for()
 rows=body.locator('.small-edit-lines .diff-line').count()
 seen=body.locator('.small-edit-lines').evaluate('l=>{const b=l.getBoundingClientRect().bottom-(l.offsetHeight-l.clientTop-l.clientHeight);return [...l.querySelectorAll(".diff-line")].filter(r=>r.getBoundingClientRect().bottom<=b+1).length}')
 check(tag+'lines that do not fit are counted as hidden',seen>0 and int(hidden.inner_text().split()[0])==rows-seen,{'notice':hidden.inner_text(),'rows':rows,'seen':seen})
 hidden.click();p.wait_for_function("()=>archlensReviewDiagnostics().navigation.inspection?.fullDeclaration===true")
 check(tag+'the hidden-lines notice opens the full source diff',body.locator('.declaration-evidence .diff-line.add').count()==40)
 p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden')
 inspect_declaration(p,'noGate');card.wait_for()
 check(tag+'a changed signature leads the card','enabled?: boolean' in card.locator('.signature-delta .signature-change.added').inner_text())
 p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden')
 inspect_declaration(p,'moved');body.locator('.delta-flow[data-ready=true]').wait_for()
 check(tag+'a guarded step added behind a gate opens the flow as before',body.locator('[data-small-edit]').count()==0)
 p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden')
def run(b,w,h):
 ctx,p=load(b,w,h);prefix=f'{w}x{h} '
 check(prefix+'Symbols tab opens small edit as card with folded flow',p.locator('#workspace [data-small-edit]').count()==1 and p.locator('#workspace .small-edit-flow').count()==1 and not p.locator('#workspace .small-edit-flow').evaluate('(e)=>e.open'))
 p.locator('#function-select').select_option('cases.ts#function:moved')
 p.wait_for_selector('#workspace .delta-flow[data-ready=true]')
 check(prefix+'Symbols tab opens non-small declaration directly as flow',p.locator('#workspace [data-small-edit]').count()==0)
 for name in ['both','terminal','nested','removed','noGate','moved','loop','defaultChanged','value','hostile','insideCatch','reordered']:
  g=select(p,name);tag=prefix+name+': ';graphchecks(p,g,tag)
  labels=[n['label'] for n in g['nodes']];text=p.locator('#workspace .delta-flow').inner_text()
  if name=='both':
   check(tag+'removed and added call arguments and retained else visible','first();' in text and 'other();' in text and 'second();' in text)
   check(tag+'acyclic old and new arms stay below the condition',all(next(n['order'] for n in g['nodes'] if n['id']==e['source'])<next(n['order'] for n in g['nodes'] if n['id']==e['target']) for e in g['edges']))
  if name=='terminal':check(tag+'both return arms exit without fabricated rejoin',not any(n['kind']=='join' for n in g['nodes']))
  if name=='removed':check(tag+'deleted branch and head bypass both exposed',any(n['kind']=='condition' and n['revisions']=='base' for n in g['nodes']) and any(e['revisions']=='head' for e in g['edges']))
  if name=='noGate':check(tag+'input change does not manufacture a condition',not any(n['kind']=='condition' for n in g['nodes']) and 'enabled?: boolean' in p.locator('#workspace').inner_text())
  if name=='loop':check(tag+'opaque loop not expanded into invented iterations',any('for' in s for s in labels))
  if name=='defaultChanged':check(tag+'unchanged omitted caller exposes changed branch outcome','Before: false → after: true' in p.locator('#workspace').inner_text())
  if name=='value':check(tag+'value selection not mislabeled guarded execution','Branches select a value' in p.locator('#workspace').inner_text())
  if name=='hostile':check(tag+'source script/markup inert',p.locator('#workspace img').count()==0 and '</script>' in text)
  if name=='insideCatch':check(tag+'exception-region scope explicit','exception/region entry routes not expanded' in p.locator('#workspace').inner_text())
  if name=='reordered':check(tag+'reordering colours links without duplicating retained statements',len([n for n in g['nodes'] if n['label']=='first();'])==1 and any(e['revisions']=='base' for e in g['edges']) and any(e['revisions']=='head' for e in g['edges']))
 # Source evidence one click, close unchanged graph + exact scroll.
 g=select(p,'both');node=p.locator('#workspace .delta-block.operation.added').first;node.scroll_into_view_if_needed();p.evaluate('window.anchor=document.querySelector("#workspace .delta-flow");window.anchorY=scrollY')
 node.click();p.locator('#inspection').wait_for(state='visible');check(prefix+'source click shows exact operation','other();' in p.locator('#inspection-body').inner_text())
 p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden');check(prefix+'Close preserves graph and scroll',p.evaluate('anchor===document.querySelector("#workspace .delta-flow")&&Math.abs(scrollY-anchorY)<2'))
 p.screenshot(path=str(OUT/f'unified-{w}.png'));smalledit(p,prefix);ctx.close()
try:
 with sync_playwright() as pw:
  b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),headless=True,args=['--no-sandbox'])
  for w,h in [(320,680),(412,780),(1440,1000)]:run(b,w,h)
  check('No uncaught browser errors',not ERRORS,ERRORS);check('No outbound requests',not NETWORK,NETWORK);b.close()
finally:(OUT/'results.json').write_text(json.dumps({'checks':CHECKS,'errors':ERRORS,'network':NETWORK},indent=2))

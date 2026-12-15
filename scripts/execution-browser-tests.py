"""Task/geometry/evidence gates for execution-aware review. Not a human comprehension study."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import json,os,time
ROOT=Path(__file__).resolve().parent.parent
OUT=Path(os.environ.get('EXECUTION_OUT',ROOT/'evidence/v05/browser-tests'));OUT.mkdir(parents=True,exist_ok=True)
CHECKS=[];ERRORS=[];NETWORK=[];MEASURES=[];NAV={}
def check(name,value,evidence=None):
 rec={'name':name,'pass':bool(value)}
 if evidence is not None:rec['evidence']=evidence
 CHECKS.append(rec);print(('PASS ' if value else 'FAIL ')+name,flush=True)
 if not value:raise AssertionError(str(rec))
def load(browser,name,w=412,h=780):
 ctx=browser.new_context(viewport={'width':w,'height':h},has_touch=w<700,is_mobile=w<700,reduced_motion='reduce')
 def route(r):
  if r.request.url.startswith(('http:','https:')):NETWORK.append(r.request.url);r.abort()
  else:r.continue_()
 ctx.route('**/*',route)
 page=ctx.new_page();page.on('pageerror',lambda e:ERRORS.append(str(e)))
 file=ROOT/f'out/{name}/review.html'
 if os.environ.get('ARCHLENS_BROWSER_MODE')=='file':page.goto(file.as_uri(),wait_until='load')
 else:page.set_content(file.read_text(),wait_until='load')
 page.wait_for_selector('#execution-context',timeout=30000);page.wait_for_timeout(100)
 return ctx,page

def rect(page,selector):
 return page.locator(selector).first.evaluate('e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,bottom:r.bottom,right:r.right,width:r.width,height:r.height,inside:r.y>=0&&r.bottom<=innerHeight&&r.x>=0&&r.right<=innerWidth,font:getComputedStyle(e).fontSize,text:e.textContent}}')
def close(page):
 page.locator('#inspection-close').click();page.locator('#inspection').wait_for(state='hidden');page.wait_for_timeout(50)
def overflow(page):return page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')

with sync_playwright() as p:
 b=p.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),headless=True,args=['--no-sandbox'])
 # Try actual file navigation once without bypassing any policy.
 navctx=b.new_context();navpage=navctx.new_page()
 try:
  navpage.goto((ROOT/'out/execution-browser/review.html').as_uri(),wait_until='load',timeout=20000)
  NAV={'ordinaryFileNavigation':'success'}
 except Exception as e:NAV={'ordinaryFileNavigation':'blocked-or-failed','error':str(e).splitlines()[0]}
 navctx.close()
 for w,h in [(320,680),(360,780),(412,780),(900,900),(1440,1000)]:
  ctx,page=load(b,'execution-browser',w,h);tag=f'{w}x{h}: '
  page.evaluate("window.actions=0;document.addEventListener('click',()=>actions++,true)")
  context=rect(page,'#execution-context');sig=rect(page,'.signature-change.added');gate=rect(page,'.delta-block.condition');op=rect(page,'.delta-block.operation.added')
  check(tag+'execution and parameter delta visible initially',context['inside'] and sig['inside'],{'context':context,'signature':sig})
  check(tag+'Main and renderer contexts both disclosed','Main' in context['text'] and 'renderer.ts' in context['text'])
  check(tag+'branch and first effect visible without action',gate['inside'] and op['y'] < h and op['right'] <= w,{'gate':gate,'operation':op})
  check(tag+'zero clicks to see context and branch',page.evaluate('actions===0 && scrollY===0'))
  check(tag+'no document overflow',overflow(page))
  check(tag+'control-flow labels never shrunk below 12px',page.locator('.delta-block.condition code,.delta-block.operation code').evaluate_all('(es)=>es.every(e=>parseFloat(getComputedStyle(e).fontSize)>=12)'))
  page.screenshot(path=str(OUT/f'initial-{w}.png'))
  MEASURES.append({'viewport':[w,h],'context':context,'signature':sig,'predicate':gate,'operation':op,'initialClicks':0})
  page.evaluate("window.anchorFlow=document.querySelector('.flow-comparison');window.anchorY=scrollY;window.anchorId=archlensReviewDiagnostics().selectedFunction")
  page.locator('#execution-context .runtime-context-button').first.click();page.locator('#inspection').wait_for(state='visible')
  check(tag+'one click opens execution without navigation away',page.evaluate('actions===1 && anchorFlow===document.querySelector(".flow-comparison") && anchorId===archlensReviewDiagnostics().selectedFunction'))
  check(tag+'context pane distinguishes callback trigger from ordinary call','message handler' in page.locator('#inspection-body').inner_text() and 'constructor call' in page.locator('#inspection-body').inner_text())
  check(tag+'two context-specific evidence paths',page.locator('.runtime-membership').count()==2)
  page.screenshot(path=str(OUT/f'context-{w}.png'))
  # Both contexts must retain actual local argument expressions, not guessed ownership.
  for summary in page.locator('.runtime-membership summary').all():summary.click()
  pane=page.locator('#inspection-body').inner_text()
  check(tag+'local provenance distinguishes preview from received data','previewState' in pane and 'receivedFrame' in pane and 'ownership proofs' in pane)
  check(tag+'context/source inspection does not move main graph',page.evaluate('anchorFlow===document.querySelector(".flow-comparison")'))
  # Follow a source then Back, retaining disclosure state in the temporary pane.
  page.locator('.runtime-step .text-button').first.click()
  check(tag+'source evidence opens at exact file','src/main.ts' in page.locator('#inspection-body').inner_text())
  page.locator('#inspection-back').click()
  check(tag+'Back restores runtime disclosure state',page.locator('.runtime-membership details[open]').count()==2)
  page.get_by_role('button',name='Inspect all execution contexts and routes',exact=True).click()
  routes=page.locator('.runtime-route[data-kind=message]')
  directRows=routes.filter(has_text='decoder.ts').filter(has_text='renderer.ts')
  check(tag+'handler change retains one route instead of false topology replacement',directRows.count()==1 and 'Retained route' in directRows.inner_text() and 'handler source changed' in directRows.inner_text())
  direct=directRows.first
  check(tag+'direct worker-to-worker route shown',direct.count()==1)
  check(tag+'direct route not rerouted through coordinator','coordinator.ts' not in direct.inner_text())
  check(tag+'transport separated from synchronous local call','asynchronous, not a local call' in direct.inner_text())
  direct.scroll_into_view_if_needed();page.screenshot(path=str(OUT/f'direct-route-{w}.png'))
  direct.get_by_role('button',name='Send + receiving handler',exact=True).click()
  evidence=page.locator('#inspection-body').inner_text()
  check(tag+'one route action shows both endpoint sources','port.postMessage' in evidence and 'port.onmessage' in evidence and 'Receiving handler registration' in evidence)
  check(tag+'transfer evidence remains a request not a delivery claim','Transfer requested' in evidence and 'not observed' in evidence)
  check(tag+'route evidence retains both revisions',page.locator('.runtime-revision').count()==2)
  check(tag+'route source pane has no horizontal document overflow',overflow(page))
  close(page)
  check(tag+'Close returns to same function, graph and scroll',page.evaluate('anchorFlow===document.querySelector(".flow-comparison") && anchorId===archlensReviewDiagnostics().selectedFunction && Math.abs(scrollY-anchorY)<2'))
  # Existing review facilities remain directly accessible after execution inspection.
  page.locator('[data-view=files]').click();page.locator('#file-category').select_option('json')
  check(tag+'JSON inventory survives runtime investigation','src/settings.json' in page.locator('#workspace').inner_text())
  page.locator('#file-category').select_option('markdown')
  check(tag+'Markdown inventory survives runtime investigation','README.md' in page.locator('#workspace').inner_text())
  page.locator('[data-view=function]').click()
  check(tag+'view return retains selected callable',page.evaluate('archlensReviewDiagnostics().selectedFunction===anchorId'))
  ctx.close()
 for w in [412,1440]:
  ctx,page=load(b,'execution-node',w,900);tag=f'Node {w}: '
  check(tag+'unchanged code shows removed Main and added worker',all(x in page.locator('#execution-context').inner_text() for x in ['− Node main','+ Node worker']))
  page.locator('#execution-context .runtime-context-button').first.click()
  check(tag+'placement removed and added, not mislabeled as body modification',page.locator('.runtime-membership.removed').count()==1 and page.locator('.runtime-membership.added').count()==1)
  check(tag+'configured contract badge stays in the evidence column',page.locator('.runtime-step > .badge').evaluate_all('(es)=>es.length>0 && es.every(e=>getComputedStyle(e).gridColumnStart==="2" && e.scrollWidth<=e.clientWidth+1 && e.getBoundingClientRect().right<=innerWidth)'))
  check(tag+'removed context has Before path, added context has After path',page.locator('.runtime-membership.removed .runtime-path[data-revision=base] .runtime-step').count()>0 and page.locator('.runtime-membership.added .runtime-path[data-revision=head] .runtime-step').count()>0)
  check(tag+'no phantom pre-change worker path',page.locator('.runtime-membership.added .runtime-path[data-revision=base] .runtime-step').count()==0)
  page.screenshot(path=str(OUT/f'node-relocation-{w}.png'))
  close(page);ctx.close()
 ctx,page=load(b,'execution-shared')
 page.locator('#execution-context .runtime-context-button').first.click()
 check('SharedWorker: connect registration and message trigger separate','shared-worker connect event' in page.locator('#inspection-body').inner_text() and 'message handler' in page.locator('#inspection-body').inner_text())
 check('SharedWorker: UI readable without sideways document scrolling',overflow(page));ctx.close()
 check('No uncaught JavaScript errors',not ERRORS,ERRORS)
 check('No outbound HTTP requests',not NETWORK,NETWORK)
 b.close()
 (OUT/'results.json').write_text(json.dumps({'checks':CHECKS,'measurements':MEASURES,'navigation':NAV,'errors':ERRORS,'outboundRequests':NETWORK},indent=2))
 print(f'{len(CHECKS)} checks passed; navigation: {NAV}',flush=True)

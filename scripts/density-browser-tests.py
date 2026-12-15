"""Exact-source and evidence-density gates. Measures layout, not human comprehension."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import os,json
ROOT=Path(__file__).resolve().parent.parent
OUT=Path(os.environ.get('DENSITY_OUT',ROOT/'evidence/v051/density-browser'));OUT.mkdir(parents=True,exist_ok=True)
RESULTS=[];MEASURES=[];ERRORS=[];NETWORK=[]
def check(name,ok,detail=None):
 row={'name':name,'pass':bool(ok),'detail':detail};RESULTS.append(row);print(('PASS ' if ok else 'FAIL ')+name,flush=True)
 if not ok:raise AssertionError(str(row))
def load(browser,file,w,h):
 ctx=browser.new_context(viewport={'width':w,'height':h},is_mobile=w<700,has_touch=w<700,reduced_motion='reduce')
 def route(r):
  if r.request.url.startswith(('http:','https:')):NETWORK.append(r.request.url);r.abort()
  else:r.continue_()
 ctx.route('**/*',route);p=ctx.new_page();p.on('pageerror',lambda e:ERRORS.append(str(e)))
 if os.environ.get('ARCHLENS_BROWSER_MODE')=='file':p.goto(file.resolve().as_uri(),wait_until='load')
 else:p.set_content(file.read_text(),wait_until='load')
 p.wait_for_selector('.flow-current .flow-condition',timeout=30000);p.wait_for_timeout(120)
 return ctx,p
def bounds(p,selector):
 return p.locator(selector).first.evaluate('(e)=>{let r=e.getBoundingClientRect();return {y:r.y,bottom:r.bottom,width:r.width,height:r.height,text:e.textContent,inside:r.y>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth}}')
def files(p):
 p.locator('.view-tabs [data-view=files]').click();p.wait_for_selector('#file-list .file-button');p.evaluate('scrollTo(0,0)');p.wait_for_timeout(60)
 first=bounds(p,'#file-list .file-button')
 visible=p.locator('#file-list .file-button').evaluate_all('(es)=>es.filter(e=>{let r=e.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight}).length')
 return {'firstFile':first,'fullyVisibleFiles':visible,'viewport':p.viewport_size}
try:
 with sync_playwright() as pw:
  b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),headless=True,args=['--no-sandbox'])
  for w,h in [(320,640),(360,680),(412,780),(900,900),(1440,1000)]:
   ctx,p=load(b,ROOT/'out/execution-browser/review.html',w,h);tag=f'{w}x{h}: '
   op=bounds(p,'.flow-lane.head .flow-operation');sig=bounds(p,'.signature-change');condition=bounds(p,'.flow-lane.head .flow-condition')
   check(tag+'added parameter, predicate and full constructor call initially visible',op['inside'] and sig['inside'] and condition['inside'],{'op':op,'sig':sig,'condition':condition})
   texts=p.locator('.flow-lane.head .flow-operation code').all_text_contents()
   check(tag+'native statements include arguments, assignment and callback',texts==['const motion = new Motion(frame)','this.motion = motion;','this.cleanup.push(() => motion.destroy());'],texts)
   check(tag+'no invented assignment notation',all('←' not in t for t in texts))
   check(tag+'empty revision occupies one compact line',bounds(p,'.flow-lane.absence-only')['height']<40)
   check(tag+'new branch uses available width',bounds(p,'.flow-lane.head')['width']>=bounds(p,'.flow-comparison')['width']-4)
   check(tag+'source labels are at least 13px',p.locator('.flow-operation code').evaluate_all('(es)=>es.every(e=>parseFloat(getComputedStyle(e).fontSize)>=13)'))
   p.screenshot(path=str(OUT/f'function-{w}.png'))
   p.locator('.flow-caller-bridge').scroll_into_view_if_needed();calls=p.locator('.caller-code code').all_text_contents()
   check(tag+'both callers shown without opening a chooser',len(calls)==2 and any("new FrameView(previewState, 'preview')" in s for s in calls) and any("new FrameView(receivedFrame, 'live', {animate:true})" in s for s in calls),calls)
   check(tag+'presence condition not invented as an animate-property test','presentation.animate' not in condition['text'])
   check(tag+'both statically selected outcomes visible',set(p.locator('.flow-binding').evaluate_all('(es)=>es.map(e=>e.dataset.outcome)'))=={'true','false'})
   check(tag+'sample denominator remains explicit','2 of 2 captured sites' in p.locator('.flow-sample-note').inner_text())
   p.screenshot(path=str(OUT/f'callers-{w}.png'))
   p.locator('.flow-lane.head .flow-operation').first.scroll_into_view_if_needed();p.evaluate('saved=scrollY; flow=document.querySelector(".flow-comparison")');p.locator('.flow-lane.head .flow-operation').first.click()
   p.locator('#inspection').wait_for(state='visible');check(tag+'constructor evidence contains exact passed argument','new Motion(frame)' in p.locator('#inspection-body').inner_text())
   p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden');check(tag+'close preserves source anchor and graph',p.evaluate('Math.abs(saved-scrollY)<2&&flow===document.querySelector(".flow-comparison")'))
   stats=files(p);MEASURES.append({'version':'0.5.1',**stats})
   if w==412:
    check(tag+'first file is in top third',stats['firstFile']['y']<h/3,stats)
    check(tag+'at least four complete file rows visible',stats['fullyVisibleFiles']>=4,stats)
   check(tag+'no instructional paragraph before inventory', 'Select a file to inspect' not in p.locator('#workspace').inner_text() and 'Complete change inventory' not in p.locator('#workspace').inner_text())
   check(tag+'no document horizontal overflow',p.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))
   p.screenshot(path=str(OUT/f'files-{w}.png'))
   p.locator('[data-file="README.md"]').click();p.locator('#inspection').wait_for(state='visible');check(tag+'Markdown still accessible','live renderer' in p.locator('#inspection-body').inner_text());p.locator('#inspection-close').click()
   p.locator('[data-file="src/settings.json"]').click();p.locator('#inspection').wait_for(state='visible');check(tag+'JSON value paths still accessible','/render/animate' in p.locator('#inspection-body').inner_text());p.locator('#inspection-close').click()
   ctx.close()
  ctx,p=load(b,ROOT/'out/density-patches/review.html',412,780)
  files(p)
  p.locator('[data-file="README.md"]').click();p.locator('#inspection').wait_for(state='visible')
  check('patch: full diff is visible despite unavailable full sources',p.locator('.patch-line.add').count()==2 and 'Diff only' in p.locator('#inspection-body').inner_text())
  check('patch: hostile markup is inert',p.locator('#inspection-body img,#inspection-body script').count()==0 and not p.evaluate('Boolean(globalThis.pwned)'))
  check('patch: embedded source and line numbering are retained','<script>globalThis.pwned=true</script>' in p.locator('.patch-evidence').inner_text() and p.locator('.patch-number').count()==6)
  p.locator('#inspection-close').click()
  for name in ['stale.md','wrong.md']:
   p.locator(f'[data-file="{name}"]').click();p.locator('#inspection').wait_for(state='visible')
   check('patch: reject mismatched identity '+name,'Patch cannot be displayed:' in p.locator('#inspection-body').inner_text() and p.locator('.patch-evidence').count()==0)
   p.locator('#inspection-close').click()
  p.locator('[data-file="large.md"]').click();p.locator('#inspection').wait_for(state='visible')
  check('patch: large diffs bound initial DOM rows',p.locator('.patch-line').count()==199)
  while p.get_by_role('button',name='Show more patch lines',exact=True).is_visible():p.get_by_role('button',name='Show more patch lines',exact=True).click()
  check('patch: every subsequent row remains accessible',p.locator('.patch-line').count()==600 and 'line 599' in p.locator('.patch-evidence').inner_text())
  ctx.close()
  old=os.environ.get('ARCHLENS_PREVIOUS_HTML')
  if old:
   ctx,p=load(b,Path(old),412,780);stats=files(p);MEASURES.append({'version':'0.5.0',**stats});p.screenshot(path=str(OUT/'files-before-412.png'));ctx.close()
  check('zero uncaught browser errors',not ERRORS,ERRORS);check('zero outbound requests',not NETWORK,NETWORK)
  b.close()
finally:
 (OUT/'results.json').write_text(json.dumps({'checks':RESULTS,'measurements':MEASURES,'errors':ERRORS,'requests':NETWORK},indent=2))
 print(f'{sum(r["pass"] for r in RESULTS)}/{len(RESULTS)} passed',flush=True)

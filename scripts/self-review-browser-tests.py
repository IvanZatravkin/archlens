"""Complete authored-source corpus acceptance. Exact report, no target code execution."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import json,os
ROOT=Path(__file__).resolve().parent.parent
OUT=Path(os.environ.get('SELF_OUT',ROOT/'evidence/v06/self-browser'));OUT.mkdir(parents=True,exist_ok=True)
CHECKS=[];ERRORS=[];NETWORK=[]
def check(n,x,detail=None):
 CHECKS.append({'name':n,'pass':bool(x),'detail':detail});print(('PASS ' if x else 'FAIL ')+n,flush=True)
 if not x:raise AssertionError(n+': '+str(detail))
try:
 with sync_playwright() as pw:
  b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),headless=True,args=['--no-sandbox'])
  for w,h in [(412,780),(1440,1000)]:
   ctx=b.new_context(viewport={'width':w,'height':h},reduced_motion='reduce');p=ctx.new_page();p.on('pageerror',lambda e:ERRORS.append(str(e)));ctx.route('**/*',lambda r:(NETWORK.append(r.request.url),r.abort()))
   print(f'Opening complete authored corpus at {w}px',flush=True)
   p.set_content((ROOT/'out/review-self/review.html').read_text(),wait_until='load',timeout=90000);p.wait_for_selector('.project-stage[data-ready=true]',timeout=60000)
   tag=f'authored corpus {w}: '
   check(tag+'project view opens with multiple real module boundaries',p.locator('[data-project-module]').count()>2)
   check(tag+'full corpus scope not presented as game analysis','authored-source' in p.locator('#report-title').inner_text())
   check(tag+'initial layout stays within page',p.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))
   p.screenshot(path=str(OUT/f'project-{w}.png'))
   p.get_by_role('searchbox',name='Search project changes').fill('DeltaFlowGraph')
   typebtn=p.locator('.project-preview [data-project-entity$="interface:DeltaFlowGraph"]');check(tag+'actual new interface searchable',typebtn.count()==1);typebtn.click();p.locator('#inspection').wait_for(state='visible')
   check(tag+'fields shown from real declaration',p.locator('[data-member$="DeltaFlowGraph.nodes"]').count()==1 and p.locator('[data-member$="DeltaFlowGraph.edges"]').count()==1)
   check(tag+'actual consumer deltaFlow linked',p.locator('.symbol-consumer-row .consumer-name').filter(has_text='deltaFlow').count()>0)
   p.screenshot(path=str(OUT/f'type-{w}.png'))
   p.locator('.symbol-consumer-row .consumer-name').filter(has_text='deltaFlow').first.click();p.wait_for_selector('#inspection .delta-flow[data-ready=true]',timeout=60000)
   check(tag+'real consuming function has source-backed flow',p.locator('#inspection .delta-block.condition').count()+p.locator('#inspection .delta-block.operation').count()>0)
   p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden')
   check(tag+'Close preserves corpus search',p.get_by_role('searchbox',name='Search project changes').input_value()=='DeltaFlowGraph')
   p.locator('.view-tabs [data-view=files]').click();p.locator('#file-category').select_option('json');check(tag+'package metadata changes retained',p.locator('#file-list [data-file="package.json"]').count()==1)
   p.locator('#file-category').select_option('markdown');check(tag+'documentation changes retained',p.locator('#file-list [data-file="README.md"]').count()==1)
   ctx.close()
  check('No uncaught browser errors',not ERRORS,ERRORS);check('No outgoing requests',not NETWORK,NETWORK);b.close()
finally:(OUT/'results.json').write_text(json.dumps({'checks':CHECKS,'errors':ERRORS,'network':NETWORK},indent=2))

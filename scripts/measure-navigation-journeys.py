"""Run fixed, known-target journeys against two exported HTML reports.
Counts actual click and select-change events, not estimated reading time. Setup
and scrolling to the initial control are excluded; routes and raw events retained.
ARCHLENS_BASELINE_REPORT is required so a missing baseline cannot be fabricated.
"""
import json, os
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parent.parent
BASE=Path(os.environ['ARCHLENS_BASELINE_REPORT'])
NEW=Path(os.environ.get('ARCHLENS_CURRENT_REPORT', ROOT/'out/review-demo/review.html'))
OUT=Path(os.environ.get('ARCHLENS_MEASUREMENT_OUT',ROOT/'evidence/navigation/measured-journeys.json'))
rows=[]
JS_INIT="""() => {
 window.taskEvents=[];
 for(const kind of ['click','change']) document.addEventListener(kind,e=>{
  const control=e.target.closest('button,select,[data-card],summary');
  if(!control || (kind==='change' && control.tagName!=='SELECT')) return;
  window.taskEvents.push({event:kind,tag:control.tagName,id:control.id,card:control.dataset.card||null,label:control.getAttribute('aria-label')||control.textContent.trim().slice(0,120),value:control.value||null});
 },true);
}"""
def load(browser,path,w,h):
 ctx=browser.new_context(viewport={'width':w,'height':h},has_touch=w<901,reduced_motion='reduce')
 p=ctx.new_page();ctx.route('**/*',lambda r:r.abort())
 p.set_content(path.read_text(),wait_until='load')
 p.wait_for_selector('#composition-graph[data-ready=true]')
 p.locator('[data-view=function]').click();p.wait_for_selector('#function-graph[data-ready=true]')
 p.evaluate(JS_INIT)
 return ctx,p

def snapshot(p):
 return p.evaluate("""() => ({view:archlensReviewDiagnostics().view, target:archlensReviewDiagnostics().selectedFunction,
  scroll:scrollY, scope:document.querySelector('#usage-module')?.value ?? null,
  graphSame:window.taskGraph===document.querySelector('#function-graph'),
  expanded:!![...document.querySelectorAll('#declaration-diff button')].find(b=>b.textContent==='Show changed regions')})""")
def finish(p,version,size,journey,states):
 events=p.evaluate('taskEvents')
 changes=sum(a['view']!=b['view'] for a,b in zip(states,states[1:]))
 targets=sum(a['target']!=b['target'] for a,b in zip(states,states[1:]))
 row={'version':version,'viewport':size,'journey':journey,'clicks':sum(e['event']=='click' for e in events),
  'select_changes':sum(e['event']=='change' for e in events),'activations':len(events),
  'primary_view_switches':changes,'primary_target_replacements':targets,
  'states':states,'events':events,'returned_original_graph':states[-1]['graphSame'],
  'returned_original_scroll_error_px':abs(states[-1]['scroll']-states[0]['scroll'])}
 rows.append(row)
 print(f"{version} {size} {journey}: {len(events)} activations, {changes} view switches, {targets} target replacements, return offset error {row['returned_original_scroll_error_px']}px",flush=True)
with sync_playwright() as pw:
 browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),headless=True,args=['--no-sandbox'])
 for version,path in [('0.3.0',BASE),('0.3.1',NEW)]:
  for w,h in [(412,915),(1440,1000)]:
   ctx,p=load(browser,path,w,h)
   p.locator('#declaration-diff').get_by_role('button',name='Show full source comparison',exact=True).click()
   p.locator('#function-graph [data-card=caller1]').scroll_into_view_if_needed()
   p.evaluate('taskEvents=[];window.taskGraph=document.querySelector("#function-graph")')
   states=[snapshot(p)]
   p.locator('#function-graph [data-card=caller1]').click()
   if version=='0.3.1':p.locator('#inspection').wait_for(state='visible')
   else:p.wait_for_timeout(80)
   states.append(snapshot(p))
   p.locator('[data-usage]').first.get_by_role('button',name='Inspect caller',exact=True).click()
   if version=='0.3.1':p.wait_for_function('archlensReviewDiagnostics().navigation.inspection?.kind==="symbol"')
   else:p.wait_for_selector('#function-graph[data-ready=true]')
   states.append(snapshot(p))
   if version=='0.3.1':
    p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden')
   else:
    p.locator('#function-select').select_option('src/state/damage.ts#function:applyDamage');p.wait_for_selector('#function-graph[data-ready=true]')
   states.append(snapshot(p));finish(p,version,[w,h],'consumer group → caller → return',states)
   ctx.close()
   ctx,p=load(browser,path,w,h)
   p.locator('#declaration-diff').get_by_role('button',name='Show full source comparison',exact=True).click()
   label='Inspect containing file' if version=='0.3.1' else 'Open containing file'
   p.get_by_role('button',name=label,exact=True).scroll_into_view_if_needed()
   p.evaluate('taskEvents=[];window.taskGraph=document.querySelector("#function-graph")')
   states=[snapshot(p)]
   p.get_by_role('button',name=label,exact=True).click()
   if version=='0.3.1':p.locator('#inspection').wait_for(state='visible')
   else:p.wait_for_timeout(80)
   states.append(snapshot(p))
   if version=='0.3.1':
    p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden')
   else:
    p.locator('[data-view=function]').click();p.wait_for_selector('#function-graph[data-ready=true]')
   states.append(snapshot(p));finish(p,version,[w,h],'function → containing file → return',states)
   ctx.close()
 browser.close()
OUT.parent.mkdir(parents=True,exist_ok=True)
OUT.write_text(json.dumps({'method':'Known-target scripted routes. Actual DOM click/select-change events. Excludes setup, reading, locating controls, scroll gestures and human errors; not a comprehension or time-saving benchmark.', 'reports':{'baseline':BASE.name,'current':NEW.name},'mode':'set_content','journeys':rows},indent=2))
assert all(r['activations']==(3 if r['journey'].startswith('consumer') else 2) for r in rows)
assert all(r['returned_original_graph'] and r['returned_original_scroll_error_px']<2 and r['primary_target_replacements']==0 and r['primary_view_switches']==0 and r['states'][-1]['expanded'] for r in rows if r['version']=='0.3.1')

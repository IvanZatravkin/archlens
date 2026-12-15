"""Exercise the new navigation against the constructed authored-source comparison."""
import os,json
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parent.parent
out=ROOT/'evidence/navigation/self-browser';out.mkdir(parents=True,exist_ok=True)
rows=[];errors=[];requests=[]
def ck(name,value):
 rows.append({'name':name,'pass':bool(value)});print(('PASS ' if value else 'FAIL ')+name,flush=True)
 assert value,name
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),headless=True,args=['--no-sandbox'])
 p=b.new_page(viewport={'width':1440,'height':1000})
 p.on('pageerror',lambda e:errors.append(str(e)))
 def route(r):requests.append(r.request.url);r.abort()
 p.route('**/*',route)
 p.set_content((ROOT/'out/review-self/review.html').read_text(),wait_until='load')
 p.wait_for_selector('#composition-graph[data-ready=true]')
 ck('self: correct version comparison', '0.3.0 → 0.3.1' in p.locator('#report-title').inner_text())
 p.locator('[data-view=function]').click();p.wait_for_selector('#function-graph[data-ready=true]')
 p.locator('#function-select').select_option('src/review-viewer/navigation.ts#method:ReviewNavigation.inspect')
 p.wait_for_selector('#function-graph[data-ready=true]')
 ck('self: real navigation method source present','this.remember()' in p.locator('#declaration-diff').inner_text())
 p.evaluate('window.rootGraph=document.querySelector("#function-graph")')
 p.get_by_role('button',name='Inspect call sites',exact=True).click();p.locator('#inspection').wait_for(state='visible')
 ck('self: call sites exist for added navigation method',p.locator('#inspection [data-usage]').count()>0)
 p.locator('#inspection [data-usage]').first.get_by_role('button',name='Inspect caller',exact=True).click()
 p.wait_for_function('archlensReviewDiagnostics().navigation.inspection?.kind==="symbol"')
 ck('self: inspecting caller retains primary navigation method',p.evaluate('archlensReviewDiagnostics().selectedFunction').endswith('ReviewNavigation.inspect'))
 p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden')
 ck('self: return preserves graph DOM',p.evaluate('rootGraph===document.querySelector("#function-graph")'))
 p.locator('[data-view=files]').click();p.locator('#file-category').select_option('markdown')
 p.get_by_role('searchbox',name='Search file paths').fill('navigation-research')
 p.locator('#file-list [data-file="docs/navigation-research.md"]').click();p.locator('#inspection').wait_for(state='visible')
 ck('self: original-note matrix included as real Markdown source','Original meeting notes' in p.locator('#inspection-body').inner_text())
 p.keyboard.press('Escape');p.locator('#inspection').wait_for(state='hidden')
 ck('self: file query survives Escape',p.get_by_role('searchbox',name='Search file paths').input_value()=='navigation-research')
 p.get_by_role('searchbox',name='Search file paths').fill('package.json');p.locator('#file-category').select_option('json')
 p.locator('#file-list [data-file="package.json"]').click();p.locator('#inspection').wait_for(state='visible')
 ck('self: package version key changed', '0.3.1' in p.locator('[data-json-path="/version"]').inner_text())
 ck('self: no document horizontal overflow',p.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))
 ck('self: no uncaught errors',not errors);ck('self: no outgoing requests',not requests)
 p.screenshot(path=str(out/'package-inspection.png'))
 b.close()
(out/'results.json').write_text(json.dumps({'checks':rows,'errors':errors,'requests':requests,'mode':'set_content'},indent=2))

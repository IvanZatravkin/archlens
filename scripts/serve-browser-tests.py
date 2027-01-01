"""archlens-serve opens a folder-tree review part by part.

One journey (Map, expanding a folder, search, source, function flow) runs on a fixture's standalone review.html and
on the same review served from its report. The served page must show the same projections, ask the server for the
review's records once at open, and fetch source and flows only when they are opened.
A citation saved on the served page reopens on a fresh served page with its cited source; one from another review
is refused.
"""
from pathlib import Path
from urllib.parse import parse_qs, urlparse
import json, os, subprocess
from playwright.sync_api import sync_playwright, expect
ROOT=Path(__file__).resolve().parent.parent
# Another program's review or server, to check it with the same journey.
REPORT=Path(os.environ.get('ARCHLENS_BROWSER_REPORT',ROOT/'out/workspace-history'))
SERVE=[os.environ['ARCHLENS_SERVE_BINARY'],'serve'] if 'ARCHLENS_SERVE_BINARY' in os.environ else ['node','dist/cli/serve.js']
OUT=Path(os.environ.get('ARCHLENS_BROWSER_OUT',ROOT/'evidence/serve-browser'))
OUT.mkdir(parents=True,exist_ok=True)
checks=[];errors=[]
def check(name,condition,details=None):
    checks.append({'name':name,'pass':bool(condition),**({} if details is None else {'details':details})})
    print(('PASS ' if condition else 'FAIL ')+name,flush=True)
    if not condition:raise AssertionError(name+': '+str(details))
def diag(p):return p.evaluate('archlensWorkspaceDiagnostics()')
def ready(p):p.locator('.ws-map-scroll[data-ready=true]').wait_for(timeout=45000)
def projection(p):
    d=diag(p);return {'selected':d['state'].get('selected'),**{k:d['projection'][k] for k in ['nodes','bundles','internal']}}
def find(p,q):
    p.get_by_label('Search full hierarchy').fill(q);p.locator('.ws-search-row').first.click();ready(p)
def journey(p,label,api):
    """What the person sees at each step; `api` lists the local API paths the page has requested so far."""
    seen={}
    p.get_by_role('button',name='Map',exact=True).click();ready(p)
    check(label+'top-level Map conserves every relationship',diag(p)['projection']['valid'])
    seen['map']=projection(p);p.screenshot(path=str(OUT/f'{label.strip()}-map.png'))
    if api is not None:check(label+'opening reads the records once and no source or flow',api==['/api/records'],api)
    find(p,'packages/core/src/internal/color.ts')
    p.get_by_role('button',name='Expand this scope',exact=True).click();ready(p)
    check(label+'expanded folder conserves every relationship',diag(p)['projection']['valid'])
    seen['expanded']=projection(p);p.screenshot(path=str(OUT/f'{label.strip()}-expanded.png'))
    find(p,'blendInternal')
    seen['search']=projection(p)
    check(label+'search reaches a rare function',seen['search']['selected']['id'].endswith('#function:blendInternal'))
    p.locator('.ws-evidence-button').first.click();p.locator('#inspection').wait_for(state='visible',timeout=20000)
    # A served page fills the source pane once the text arrives.
    expect(p.locator('#inspection-body').get_by_text('Loading local source…')).to_have_count(0,timeout=20000)
    shown=p.locator('#inspection-body').inner_text()
    check(label+'source opens with the changed expression','blendInternal(frame)' in shown,shown[:2000])
    p.screenshot(path=str(OUT/f'{label.strip()}-source.png'))
    if api is not None:
        check(label+'source loads on request',api==['/api/records','/api/source'],api)
        # Cite the whole caller file; the citation is reopened on a page that has loaded no source yet.
        p.get_by_role('button',name='Full caller file',exact=True).click()
        expect(p.locator('#inspection-body')).to_contain_text('blendInternal(frame)',timeout=20000)
        with p.expect_download() as saved:p.locator('.inspection-actions [data-cite]').click()
        saved.value.save_as(OUT/'served-citation.json')
    p.locator('#inspection-close').click();p.locator('#inspection').wait_for(state='hidden')
    p.locator('[data-view=function]').click();p.locator('.function-options summary').click()
    p.get_by_role('button',name='Include unchanged callables',exact=True).click()
    p.locator('#function-select').select_option(seen['search']['selected']['id'])
    p.locator('.flow-review').first.wait_for(timeout=20000)
    p.screenshot(path=str(OUT/f'{label.strip()}-flow.png'))
    if api is not None:check(label+'flow loads on request','/api/flow' in api,api)
    seen['flow']=p.locator('.flow-review').first.inner_text()
    return seen
try:
    with sync_playwright() as pw:
        b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),headless=True,args=['--no-sandbox'])
        c=b.new_context(viewport={'width':1440,'height':1000},reduced_motion='reduce')
        c.route('**/*',lambda r:r.abort())
        p=c.new_page();p.set_default_timeout(10000);p.on('pageerror',lambda e:errors.append(str(e)))
        p.set_content((REPORT/'review.html').read_text(),wait_until='load',timeout=120000)
        standalone=journey(p,'standalone ',None);c.close()
        server_env={**os.environ,'ARCHLENS_ENGINE':'typescript'} if 'ARCHLENS_SERVE_BINARY' not in os.environ else os.environ
        server=subprocess.Popen([*SERVE,'--report',str(REPORT)],cwd=ROOT,env=server_env,stdout=subprocess.PIPE,text=True)
        try:
            url=server.stdout.readline().split('Local workspace: ',1)[1].strip()
            c=b.new_context(viewport={'width':1440,'height':1000},reduced_motion='reduce')
            p=c.new_page();p.set_default_timeout(10000);p.on('pageerror',lambda e:errors.append(str(e)))
            api=[]
            loaded_sources=set()
            source_requests=[]
            def record_request(r):
                request_path=urlparse(r.url).path
                if request_path.startswith('/api/'):api.append(request_path)
                if request_path=='/api/source':
                    query=parse_qs(urlparse(r.url).query)
                    loaded_sources.add(query.get('file',[''])[0])
                    source_requests.append((query.get('side',[''])[0],query.get('file',[''])[0]))
            p.on('request',record_request)
            with p.expect_response(lambda r:urlparse(r.url).path=='/api/records',timeout=120000) as records_response:
                p.goto(url,wait_until='load',timeout=120000)
            records=[json.loads(line) for line in records_response.value.text().splitlines() if line.strip()]
            artifacts=[r['v'] for r in records if r.get('f')=='artifact']
            check('served /api/records provides non-empty artifact inventory',len(artifacts)>0,len(artifacts))
            served=journey(p,'served ',api)
            for step in ['map','expanded','search','flow']:
                check(f'served {step} equals the standalone page',served[step]==standalone[step])
            def source_sides(path):
                artifact=next((a for a in artifacts if a['path']==path or a.get('previousPath')==path),None)
                return [(side,artifact[key]['path']) for side,key in [('base','before'),('head','after')]
                        if artifact and (artifact.get(key) or {}).get('availability')=='embedded']
            def is_source_request(request,side,file):
                query=parse_qs(urlparse(request.url).query)
                return urlparse(request.url).path=='/api/source' and query.get('side')==[side] and query.get('file')==[file]
            p.evaluate('''() => { window.__inspectionSettlements=[]; window.addEventListener('archlens:inspection-settled',e=>window.__inspectionSettlements.push(e.detail)); }''')
            def settlement_count():return p.evaluate('window.__inspectionSettlements.length')
            def wait_settled(count,outcome):
                p.wait_for_function("x=>window.__inspectionSettlements.length>x.count&&window.__inspectionSettlements.at(-1).outcome===x.outcome",arg={'count':count,'outcome':outcome})
                return p.evaluate('window.__inspectionSettlements.at(-1)')
            def uncached_path(label):
                p.locator('[data-view=files]').click()
                rows=p.locator('#file-list [data-file]')
                candidate=next((rows.nth(i).get_attribute('data-file') for i in range(rows.count())
                                if rows.nth(i).locator('.badge.unknown').count()==0
                                and rows.nth(i).get_attribute('data-file') not in loaded_sources
                                and len(source_sides(rows.nth(i).get_attribute('data-file')))==2),None)
                check(f'served fixture has an uncached two-sided source for {label}',candidate is not None,sorted(loaded_sources))
                return candidate
            def hold_source(path):
                expected=source_sides(path)
                check('served fixture captures both source revisions',len(expected)==2,expected)
                held=[]
                p.route('**/api/source*',lambda route:held.append(route))
                rows=p.locator('#file-list [data-file]')
                rows.nth(next(i for i in range(rows.count()) if rows.nth(i).get_attribute('data-file')==path)).click()
                for _ in range(500):
                    if all(any(is_source_request(route.request,side,file) for route in held) for side,file in expected):break
                    p.wait_for_timeout(20)
                actual=[(parse_qs(urlparse(route.request.url).query)['side'][0],parse_qs(urlparse(route.request.url).query)['file'][0]) for route in held]
                check('served inspection holds both captured source requests',sorted(actual)==sorted(expected),actual)
                return held
            def continue_held(held):
                for route in held:
                    with p.expect_response(lambda response,url=route.request.url:response.url==url,timeout=20000):route.continue_()
            def abort_held(held):
                for route in held:
                    with p.expect_event('requestfailed',lambda request,url=route.request.url:request.url==url,timeout=20000):route.abort()
            path=uncached_path('active success')
            settled=settlement_count()
            try:
                held=hold_source(path)
                check('served inspection shows loading while both requests are held',p.locator('#navigation-status').inner_text()=='Loading local evidence…')
                continue_held(held)
            finally:
                p.unroute('**/api/source*')
            completion=wait_settled(settled,'success')
            check('active served inspection opens only after application settlement',
                  completion['target'].get('path')==path and p.locator('#inspection').is_visible() and p.locator('#navigation-status').inner_text()=='')
            p.locator('[data-view=composition]').click()
            p.locator('[data-view=files]').click()
            rows=p.locator('#file-list [data-file]')
            count_before_cache=len(source_requests)
            settled_cache=settlement_count()
            rows.nth(next(i for i in range(rows.count()) if rows.nth(i).get_attribute('data-file')==path)).click()
            p.locator('#inspection').wait_for(state='visible')
            cache_completion=wait_settled(settled_cache,'success')
            check('settled served source reopens from cache without another request',
                  cache_completion['target'].get('path')==path and len(source_requests)==count_before_cache)
            p.locator('[data-view=composition]').click()
            error_path=uncached_path('active error');settled=settlement_count()
            try:
                held=hold_source(error_path)
                abort_held(held)
            finally:
                p.unroute('**/api/source*')
            completion=wait_settled(settled,'error')
            check('active served source failure settles as a visible error',
                  completion['target'].get('path')==error_path and p.locator('#inspection').is_hidden()
                  and p.locator('#navigation-status').inner_text() not in ('','Loading local evidence…'))
            p.locator('[data-view=composition]').click()
            check('leaving an active failed inspection clears its status',
                  p.locator('#navigation-status').inner_text()=='' and p.locator('body').get_attribute('data-review-view')=='composition')
            def assert_late_settlement(label,outcome,release):
                late_path=uncached_path(label);settled=settlement_count()
                try:
                    held=hold_source(late_path)
                    expect(p.locator('#navigation-status')).to_have_text('Loading local evidence…')
                    p.locator('[data-view=composition]').click()
                    expect(p.locator('body')).to_have_attribute('data-review-view','composition')
                    expect(p.locator('[data-view=composition]')).to_have_attribute('aria-current','page')
                    expect(p.locator('#navigation-status')).to_have_text('')
                    check(f'{label}: destination stays active while requests are held',p.locator('#inspection').is_hidden())
                    release(held)
                finally:
                    p.unroute('**/api/source*')
                completion=wait_settled(settled,outcome)
                check(f'{label}: cannot replace its destination after settlement',
                      completion['target'].get('path')==late_path and p.locator('#inspection').is_hidden()
                      and p.locator('body').get_attribute('data-review-view')=='composition'
                      and p.locator('[data-view=composition]').get_attribute('aria-current')=='page'
                      and 'active' in (p.locator('[data-view=composition]').get_attribute('class') or '')
                      and p.locator('#navigation-status').inner_text()=='')
            assert_late_settlement('late served success','success',continue_held)
            assert_late_settlement('late served failure','error',abort_held)
            q=c.new_page();reopen=[]
            q.on('request',lambda r:reopen.append(urlparse(r.url).path) if urlparse(r.url).path.startswith('/api/') else None)
            q.goto(url,wait_until='load');q.get_by_role('button',name='Map',exact=True).wait_for()
            q.locator('#citation-file').set_input_files(str(OUT/'served-citation.json'))
            expect(q.locator('#citation-message')).to_contain_text('Exact investigation reopened',timeout=20000)
            shown=q.locator('#inspection-body').inner_text()
            check('served citation reopens on a fresh page with its source loaded on request',
                  'blendInternal(frame)' in shown and '/api/source' in reopen,{'requests':reopen,'shown':shown[:500]})
            q.screenshot(path=str(OUT/'served-citation.png'))
            other=json.loads((OUT/'served-citation.json').read_text());other['identity']['model']='0'*64
            (OUT/'other-review-citation.json').write_text(json.dumps(other))
            q.locator('#citation-file').set_input_files(str(OUT/'other-review-citation.json'))
            expect(q.locator('#citation-message')).to_contain_text('Different complete report/model identity')
            check('served page refuses a citation from another review and keeps its investigation',
                  q.locator('#inspection-body').inner_text()==shown,q.locator('#citation-message').inner_text())
            q.screenshot(path=str(OUT/'served-other-review-citation.png'));q.close()
            # Records that have not arrived leave the loading line; records that fail to arrive name the failure.
            held=[]
            for state,handle,texts in [('loading',lambda r:held.append(r),['Loading local review…']),
                                       ('error',lambda r:r.abort(),['Unable to open this review. The local review could not be read',
                                                                    'Check that archlens-serve is still running, then reload this page.'])]:
                q=c.new_page();q.route('**/api/records*',handle);q.goto(url,wait_until='load')
                expect(q.locator('#workspace')).to_contain_text(texts[0])
                shown=q.locator('#workspace').inner_text()
                check(f'served {state} state says so',all(t in shown for t in texts),shown)
                q.screenshot(path=str(OUT/f'served-{state}.png'))
                for r in held:r.abort()
                held.clear();q.close()
            c.close()
        finally:
            server.terminate();server.wait(timeout=10)
        b.close()
    check('No uncaught page errors',not errors,errors)
finally:
    (OUT/'results.json').write_text(json.dumps({'checks':checks,'errors':errors},indent=2))
    print(f'{sum(c["pass"] for c in checks)}/{len(checks)} assertions passed',flush=True)

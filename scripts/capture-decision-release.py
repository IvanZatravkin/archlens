"""Capture the actual shipped instrument at its initial scroll position."""
from pathlib import Path
import os
from playwright.sync_api import sync_playwright
root=Path(__file__).resolve().parent.parent
out=root/'evidence/decision/release-images';out.mkdir(parents=True,exist_ok=True)
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),headless=True,args=['--no-sandbox'])
 for name,w,h in [('desktop',1440,1600),('phone',412,1300)]:
  ctx=b.new_context(viewport={'width':w,'height':h},has_touch=name=='phone',reduced_motion='reduce')
  p=ctx.new_page();p.set_content((root/'out/decision-demo/review.html').read_text(),wait_until='load')
  p.wait_for_selector('#function-graph[data-ready=true]');p.wait_for_timeout(120)
  p.screenshot(path=str(out/f'{name}.png'))
  ctx.close()
 b.close()

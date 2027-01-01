// @feature checked-change-reports

import hljs from 'highlight.js/lib/core';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import type { FlowSide } from '../review/model';
import { lineLimit } from './facts';
import { tokenCss } from '../visual-language/tokens';
import { worstProof } from './contract-proof';
import { contractCssRules } from './contract-svg';
import {
    PROOF_DISPLAY,
    besideLabel,
    feedbackLabel,
    type ArrowEndpointEvidence,
    type ArrowFlowCheck,
    type ArrowTypeCheck,
    type ChangedFile,
    type CodeRow,
    type CodeSnippet,
    type ReportCrates,
    type ReportFrame,
    type ReportModel,
    type ReportOutcomeCell,
    type ReportOutcomes,
    type ReportPanel,
    type ReportProofSummary,
} from './model';
import { crateSvg } from './crate-picture';
import { formatScenarioSummary } from './frame';
import { frameSvg } from './frame-picture';
import {
    KINDS,
    KIND_WORDS,
    layoutPicture,
    PICTURE_FONTS,
    pictureSvg,
    TIP_PATHS,
    type PictureGeometry,
} from './picture';
import { renderFooterHtml, summarizeReportProofs } from './report-footer';
import { formatDuration, layoutTimePicture, type TimePictureGeometry, type TimeTextRun } from './time-picture';

for (const [name, lang] of Object.entries({
    css,
    go,
    java,
    javascript,
    json,
    markdown,
    python,
    ruby,
    rust,
    typescript,
    xml,
    yaml,
}))
    hljs.registerLanguage(name, lang);
const LANG: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    json: 'json',
    md: 'markdown',
    rs: 'rust',
    py: 'python',
    rb: 'ruby',
    go: 'go',
    java: 'java',
    css: 'css',
    html: 'xml',
    svg: 'xml',
    yaml: 'yaml',
    yml: 'yaml',
};

const STYLE = `${tokenCss()}
*{box-sizing:border-box}
body{margin:0;background:var(--al-canvas);color:var(--al-ink);font:15px/1.5 system-ui,sans-serif}
main{max-width:1180px;margin:0 auto;padding:24px 16px 64px}
body.open main{margin-right:min(640px,50vw)}
h1{font-size:24px;margin:0 0 8px}h2{font-size:18px;margin:28px 0 10px}h3{margin:6px 0}
.lead{max-width:80ch}.hint{color:var(--al-ink-muted);font-size:13px}
.mono,code,.diff{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.terms{display:grid;gap:2px;margin:12px 0}.terms div{display:flex;gap:8px}.terms dt{font-weight:600;white-space:nowrap}.terms dd{margin:0;color:var(--al-ink-muted)}
.pic{display:block;max-width:100%;height:auto;margin:4px 0 8px}
.picture{overflow-x:auto}body.open .pic{max-width:none}
.pic .lane{fill:var(--al-surface);stroke:var(--al-untouched)}
.pic .hd{fill:transparent;stroke:none}
.pic [data-open]{cursor:pointer}
.pic [data-open]:focus{outline:none}
.pic [data-open]:focus-visible>.frame,.pic [data-open]:focus-visible>.hd{stroke:var(--al-focus);stroke-width:3}
.pic .wire:focus-visible .w{stroke-width:5}
.pic .frame{fill:var(--al-canvas);stroke:var(--al-line);stroke-width:1.5}
.pic .added>.frame{stroke:var(--al-added);stroke-width:2.5}.pic .modified>.frame{stroke:var(--al-modified);stroke-width:2.5}.pic .moved>.frame{stroke:var(--al-moved);stroke-width:2.5}
.pic .sel>.frame,.pic .sel>.hd{stroke:var(--al-focus);stroke-width:3}.pic .wire.sel .w{stroke-width:5}
.pic text{fill:var(--al-ink)}
.pic .t-caption,.pic .t-sub,.pic .t-ref,.pic .t-note,.pic .empty{fill:var(--al-ink-muted)}.pic .t-note,.pic .empty{font-style:italic}
.pic .lh[data-open] .t-lane{text-decoration:underline}
.pic .pill-r{fill:var(--al-removed)}.pic .pill-r.added{fill:var(--al-added)}.pic .pill-r.modified{fill:var(--al-modified)}.pic .pill-r.moved{fill:var(--al-moved)}
.pic .pill-t{fill:var(--al-on-badge)}
.w{fill:none;stroke-width:2}.pic .hit{fill:none;stroke:transparent;stroke-width:14}
.tip{stroke:none}
.call .w{stroke:var(--al-line)}.call .tip{fill:var(--al-line)}
.return .w,.message .w,.transfer .w,.gpu .w{stroke:var(--al-ink)}
.render .w{stroke:var(--al-ink)}.channel .w{stroke:var(--al-ink);stroke-dasharray:6 4}
.message .tip{fill:none;stroke:var(--al-ink);stroke-width:1.8}
.return .tip,.transfer .tip,.gpu .tip{fill:var(--al-ink)}
.render .tip{fill:none;stroke:var(--al-ink);stroke-width:1.8}.channel .tip{fill:var(--al-ink)}
.pic .return .t-label,.pic .message .t-label,.pic .transfer .t-label,.pic .gpu .t-label{fill:var(--al-ink)}
.pic .render .t-label{fill:var(--al-ink)}.pic .channel .t-label{fill:var(--al-ink)}
.pic .t-badge.added{fill:var(--al-added)}.pic .t-badge.modified{fill:var(--al-modified)}.pic .t-badge.moved{fill:var(--al-moved)}
.legend{display:flex;flex-wrap:wrap;gap:6px 18px;align-items:center;font-size:13px;color:var(--al-ink-muted);margin:12px 0}
.legend svg{vertical-align:middle;margin-right:4px}
${Object.entries(PICTURE_FONTS)
    .map(
        ([cls, f]) =>
            `.pic .t-${cls}{font-size:${f.size}px;font-weight:${f.weight}${f.mono ? ';font-family:ui-monospace,SFMono-Regular,Menlo,monospace' : ''}}`,
    )
    .join('\n')}
.pill{display:inline-block;border-radius:9px;padding:0 8px;font-size:12px;color:var(--al-on-badge);background:var(--al-removed);margin-right:6px}
.pill.added{background:var(--al-added)}.pill.modified{background:var(--al-modified)}.pill.moved{background:var(--al-moved)}
.au{display:inline-block;font-size:11px;border:1px solid var(--al-line);border-radius:4px;padding:0 4px;margin-right:6px;color:var(--al-ink-muted)}
aside{position:fixed;top:0;right:0;bottom:0;width:min(640px,50vw);overflow:auto;background:var(--al-canvas);border-left:1px solid var(--al-line);padding:16px;display:none}
body.open aside{display:block}
.x{float:right;font-size:20px;background:none;border:0;color:var(--al-ink);cursor:pointer}
.sn{border:1px solid var(--al-untouched);border-radius:6px;margin:10px 0;overflow:auto}
.sh{display:flex;justify-content:space-between;gap:8px;padding:4px 8px;background:var(--al-surface);font-size:12px}
a{color:var(--al-modified)}
.diff{border-collapse:collapse;width:100%}.diff td{padding:0 6px;white-space:pre;vertical-align:top}
.diff .ln{color:var(--al-ink-muted);text-align:right;user-select:none;width:1%}.diff .sg{width:1%;user-select:none}
.diff tr.add{background:var(--al-diff-add)}.diff tr.del{background:var(--al-diff-del)}.diff tr.focus td.ln{font-weight:700;color:var(--al-ink)}
.diff tr.add td,.diff tr.del td,.diff tr.add span,.diff tr.del span{color:var(--al-ink)}
.diff tr.gap td{color:var(--al-ink-muted);background:var(--al-surface)}
.fault{color:var(--al-fault)}
.hljs-keyword,.hljs-built_in,.hljs-type,.hljs-selector-tag{color:var(--al-cat-1)}
.hljs-string,.hljs-regexp,.hljs-attr{color:var(--al-cat-2)}
.hljs-number,.hljs-literal,.hljs-symbol{color:var(--al-cat-3)}
.hljs-title,.hljs-name,.hljs-section{color:var(--al-cat-4)}
.hljs-comment,.hljs-meta{color:var(--al-ink-muted);font-style:italic}
.time-pic .tgroup{fill:var(--al-surface);stroke:var(--al-untouched);stroke-width:1}
.time-pic .tsep{stroke:var(--al-untouched);stroke-width:1}
.time-pic .tgrid{stroke:var(--al-untouched);stroke-width:1;stroke-dasharray:4 3}
.time-pic .taxis{stroke:var(--al-line);stroke-width:1}
.time-pic .hatch-bg{fill:var(--al-surface)}
.time-pic .hatch-ln{stroke:var(--al-line);stroke-width:1.2}
.time-pic .tbar-r{stroke-width:1.5}
.time-pic .tbar.heatLow .tbar-r{fill:var(--al-heat-low);stroke:var(--al-ink)}
.time-pic .tbar.heatMid .tbar-r{fill:var(--al-heat-mid);stroke:var(--al-ink)}
.time-pic .tbar.heatHigh .tbar-r{fill:var(--al-heat-high);stroke:var(--al-ink)}
.time-pic .tbar.unmeasured .tbar-r,.time-pic .tbar.missing .tbar-r{fill:url(#time-hatch);stroke:var(--al-line)}
.time-pic .tbar-leader{stroke:var(--al-line);stroke-width:1}
.time-pic .t-muted{fill:var(--al-ink-muted)}
.time-pic .caution,.caution{fill:var(--al-caution);color:var(--al-caution);font-weight:700}
.time-pic .tlh[data-open] .t-title{text-decoration:underline}
.time-pic [data-open]:focus-visible>rect.tbar-r,.time-pic .tbar.sel>rect.tbar-r{stroke:var(--al-focus);stroke-width:3}
.time-pic [data-open]:focus-visible>rect.hd,.time-pic .tlh.sel>rect.hd{stroke:var(--al-focus);stroke-width:3}
.time-pic .tinst-ln{stroke:var(--al-line);stroke-width:1;stroke-dasharray:2 2}
.time-pic .tinst-hit{fill:transparent;stroke:none}
.time-pic .tinst[data-open]:focus-visible>.tinst-hit,.time-pic .tinst.sel>.tinst-hit{stroke:var(--al-focus);stroke-width:2}
.pill.timing{background:var(--al-surface);color:var(--al-ink);border:1px solid var(--al-line)}
.pill.timing-caution{background:var(--al-surface);color:var(--al-caution);border:1px solid var(--al-caution)}
.timing-meta{display:grid;grid-template-columns:minmax(96px,185px) minmax(0,1fr);gap:4px 12px;margin:10px 0;font-size:13px}
.timing-meta dt{color:var(--al-ink-muted);font-weight:600;min-width:0;overflow-wrap:anywhere;word-break:break-word}.timing-meta dd{margin:0;min-width:0;overflow-wrap:anywhere}
.tlegend-swatch{vertical-align:middle;margin-right:4px}
.outcomes{margin:24px 0}
.outcomes-table{width:100%;border-collapse:collapse;font-size:14px;margin:8px 0}
.outcomes-table th,.outcomes-table td{border-bottom:1px solid var(--al-untouched);padding:8px 10px;text-align:left;vertical-align:top}
.outcomes-table th{background:var(--al-surface);font-weight:600;color:var(--al-ink)}
.outcomes-table .ink{color:var(--al-ink)}
.outcomes-table .fault{font-weight:600}
.outcomes-table .outcome-sub{display:block;color:var(--al-ink-muted);font-size:12px;margin-top:2px}
.outcomes-table .outcome-src{display:block;font-size:12px}
.outcome-missing{margin:6px 0 10px;padding-left:18px;font-size:13px;color:var(--al-ink-muted)}
.crates-pic .cband rect{fill:var(--al-surface);stroke:var(--al-untouched)}.crates-pic .cband-bg{fill:var(--al-surface);opacity:.92}.crates-pic .cband-lbl{fill:var(--al-ink-muted);font-size:13px;font-weight:600}
.crates-pic .crate rect{fill:var(--al-canvas);stroke:var(--al-line);stroke-width:1.2}.crates-pic .crate text{fill:var(--al-ink);font-size:14px;text-anchor:middle}
.crates-pic .crate .csub{fill:var(--al-ink-muted);font-size:12px}.crates-pic .crate.focus rect{stroke:var(--al-focus);stroke-width:2}
.crates-pic .crate.collapsed rect{fill:var(--al-surface);stroke-dasharray:4 3}.crates-pic .crate.added rect{stroke:var(--al-added);stroke-width:2.5}.crates-pic .crate.removed rect{stroke:var(--al-removed);stroke-width:2.5;stroke-dasharray:6 3}
.crates-pic .crate.compound rect{fill:var(--al-surface);stroke:var(--al-line);stroke-width:1.4}
.crates-pic .crate-head{pointer-events:none}.crates-pic .crate-head-bg{fill:var(--al-surface);opacity:.92}.crates-pic .crate-head text{fill:var(--al-ink);font-size:14px;text-anchor:middle}.crates-pic .crate-head .csub{fill:var(--al-ink-muted);font-size:12px}
.crates-pic .cmod rect{fill:var(--al-canvas);stroke:var(--al-line);stroke-width:1.2}.crates-pic .cmod text{fill:var(--al-ink);font-size:12px;text-anchor:middle}
.crates-pic .cmod .csub{fill:var(--al-ink-muted);font-size:11px}.crates-pic .cmod.focus rect{stroke:var(--al-focus);stroke-width:2}
.crates-pic .cmod.added rect{stroke:var(--al-added);stroke-width:2.2}.crates-pic .cmod.modified rect{stroke:var(--al-modified);stroke-width:2.2}.crates-pic .cmod.removed rect{stroke:var(--al-removed);stroke-width:2.2;stroke-dasharray:5 3}
.crates-pic .cedge .w,.crate-legend .w{fill:none;stroke:var(--al-untouched);stroke-width:1.4}.crates-pic .cedge .hit,.crates-pic .cuse .hit{fill:none;stroke:transparent;stroke-width:12}
.cedge.added .w{stroke:var(--al-added);stroke-width:3}.cedge.removed .w{stroke:var(--al-removed);stroke-width:3}.cedge.modified .w{stroke:var(--al-modified);stroke-width:3}
.cedge.dev .w{stroke-dasharray:2 3}.cedge.build .w{stroke-dasharray:10 3 2 3}.cedge.optional .w{stroke-dasharray:7 3}.cedge.mixed .w{stroke-dasharray:5 2 2 2}
.crates-pic .cuse .w,.crate-legend .cuse-sw{fill:none;stroke:var(--al-line);stroke-width:1.5;stroke-dasharray:3 2}
.crates-pic .cuse.added .w{stroke:var(--al-added);stroke-width:2.4;stroke-dasharray:none}.crates-pic .cuse.removed .w{stroke:var(--al-removed);stroke-width:2.4;stroke-dasharray:5 3}.crates-pic .cuse.modified .w{stroke:var(--al-modified);stroke-width:2.4;stroke-dasharray:none}
.crates-pic .sel .w,.crates-pic .cedge:focus-visible .w,.crates-pic .cuse:focus-visible .w{stroke:var(--al-focus)}.crates-pic .crate.sel rect,.crates-pic .crate:focus-visible rect,.crates-pic .cmod.sel rect,.crates-pic .cmod:focus-visible rect{stroke:var(--al-focus);stroke-width:3}
.crates-pic marker .tip{fill:var(--al-untouched)}.crates-pic marker.use-tip .tip{fill:var(--al-line)}.crates-pic marker.added .tip{fill:var(--al-added)}.crates-pic marker.removed .tip{fill:var(--al-removed)}.crates-pic marker.modified .tip{fill:var(--al-modified)}
.crates-pic .clabel-bg{fill:var(--al-canvas);opacity:.92}.crates-pic .clabel{fill:var(--al-ink-muted);font-size:11px;text-anchor:middle;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.crates-pic .cedge.added .clabel,.crates-pic .cuse.added .clabel{fill:var(--al-added);font-weight:600}.crates-pic .cedge.modified .clabel,.crates-pic .cuse.modified .clabel{fill:var(--al-modified);font-weight:600}
.chips{display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:13px;color:var(--al-ink-muted)}.chip{border:1px dashed var(--al-line);background:var(--al-surface);border-radius:6px;padding:3px 9px}.chip b{color:var(--al-ink);font-weight:500;margin-right:4px}
.crate-notes{max-width:80ch;padding-left:18px}
.frame-section{margin:24px 0}
.frame-runs{display:flex;flex-direction:column;gap:6px;margin:8px 0 12px;font-size:13px}
.frame-run{border:1px solid var(--al-untouched);background:var(--al-surface);border-radius:6px;padding:6px 10px;display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center}
.frame-scroll{overflow-x:auto;max-width:100%}
.frame-pic{display:block;max-width:100%;height:auto;margin:4px 0 8px}body.open .frame-pic{max-width:none}
.frame-pic [data-open]{cursor:pointer}.frame-pic [data-open]:focus{outline:none}
.frame-pic .fstep .frame{fill:var(--al-canvas);stroke:var(--al-line);stroke-width:1.6}
.frame-pic .fres .frame{fill:var(--al-surface);stroke:var(--al-line);stroke-width:1.4}
.frame-pic .fres.seeded .frame{stroke-dasharray:4 3}
.frame-pic .fstep.fault .frame,.frame-pic .fres.fault .frame{stroke:var(--al-fault);stroke-width:2.5}
.frame-pic .fstep.sel .frame,.frame-pic .fstep:focus-visible .frame,.frame-pic .fres.sel .frame,.frame-pic .fres:focus-visible .frame{stroke:var(--al-focus);stroke-width:3}
.frame-pic text{fill:var(--al-ink)}
.frame-pic .t-title{font-size:14px;font-weight:600}.frame-pic .t-sub{font-size:12px;fill:var(--al-ink-muted)}
.frame-pic .fbadge-r{fill:var(--al-surface);stroke:var(--al-line);stroke-width:1}.frame-pic .fbadge-t{font-size:11px;font-weight:700;fill:var(--al-ink)}
.frame-pic .fedge .hit{fill:none;stroke:transparent;stroke-width:12}.frame-pic .fedge .w{fill:none;stroke-width:2.2}
.frame-pic .f-write .w,.frame-legend .f-write .w{stroke:var(--al-cat-1);stroke-width:2.6}.frame-pic marker.f-write .tip,.frame-legend .f-write .tip{fill:var(--al-cat-1)}
.frame-pic .f-read .w,.frame-legend .f-read .w{stroke:var(--al-cat-2);stroke-width:2}.frame-pic marker.f-read .tip-open,.frame-legend .f-read .tip-open{fill:none;stroke:var(--al-cat-2);stroke-width:1.8}
.frame-pic .f-upload .w,.frame-legend .f-upload .w{stroke:var(--al-cat-3);stroke-width:2.2;stroke-dasharray:7 3}.frame-pic marker.f-upload .tip,.frame-legend .f-upload .tip{fill:var(--al-cat-3)}
.frame-pic .fedge.fault .w,.frame-legend .f-fault .w{stroke:var(--al-fault);stroke-width:2.8}.frame-pic marker.f-fault .tip,.frame-legend .f-fault .tip{fill:var(--al-fault)}
.frame-pic .fedge.sel .w,.frame-pic .fedge:focus-visible .w{stroke:var(--al-focus);stroke-width:3.5}
.frame-pic .flabel-bg{fill:var(--al-canvas);opacity:.92}.frame-pic .flabel{font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;fill:var(--al-ink-muted);text-anchor:middle}
.frame-pic .fedge.fault .flabel{fill:var(--al-fault);font-weight:600}
.frame-hazards{margin:8px 0 0;padding-left:18px;font-size:13px}
.pill.frame-call-shape{background:var(--al-cat-1)}.pill.frame-measured{background:var(--al-cat-2)}.pill.frame-consistency{background:var(--al-cat-4)}
.preview-fault-banner{border:2px solid var(--al-fault);background:var(--al-surface);color:var(--al-fault);border-radius:6px;padding:10px 14px;margin:0 0 16px;font-weight:600}
.pic-omitted{margin:6px 0 14px;font-size:13px}.pic-omitted ul{margin:4px 0 6px;padding-left:18px}
.pic-authored{margin:4px 0}
.bundle-items{padding-left:18px;font-size:13px}.bundle-items li{margin:4px 0}.timing-meta .bundle-items{margin:0}
.type-def{margin:0;padding:8px;background:var(--al-surface);border:1px solid var(--al-untouched);border-radius:4px;max-width:100%;overflow:auto;overflow-x:auto;white-space:pre-wrap}
.report-footer{margin-top:28px;border-top:1px solid var(--al-untouched);padding-top:10px}
.report-proof-counts{margin:4px 0 0;padding-left:18px}
${contractCssRules()}`;

const SCRIPT = `const open = id => {
  document.querySelectorAll('.pn').forEach(p => p.hidden = p.id !== 'p-' + id);
  document.querySelectorAll('[data-open]').forEach(g => g.classList.toggle('sel', g.dataset.open === id));
  document.body.classList.add('open');
};
document.addEventListener('click', ev => {
  const openLink = ev.target.closest('a[href^="#open="]');
  if (openLink) {
    ev.preventDefault();
    const id = openLink.getAttribute('href')?.slice(6);
    if (id) {
      open(id);
      if (location.hash !== '#open=' + id && history.replaceState) history.replaceState(null, '', '#open=' + id);
    }
    return;
  }
  if (ev.target.closest('a[href]')) return;
  const g = ev.target.closest('[data-open]');
  if (g) open(g.dataset.open);
  else if (ev.target.closest('.x')) document.body.classList.remove('open');
});
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape') return document.body.classList.remove('open');
  if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.closest?.('a[href]')) return;
  const g = (ev.key === 'Enter' || ev.key === ' ') && ev.target.closest?.('[data-open]');
  if (g) { ev.preventDefault(); open(g.dataset.open); }
});
const syncHash = () => { const m = location.hash.match(/open=([\\w-]+)/); if (m) open(m[1]); };
window.addEventListener('hashchange', syncHash);
syncHash();`;

const esc = (s: unknown) =>
    String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Highlights a whole file once, then splits it into lines, closing and reopening spans across newlines. */
function highlighter(model: ReportModel) {
    const cache = new Map<string, string[]>();
    return (side: FlowSide, file: string): string[] => {
        const key = `${side}\0${file}`;
        const hit = cache.get(key);
        if (hit) return hit;
        const text = model.sources[side][file] ?? '';
        const lang = LANG[file.split('.').pop() ?? ''];
        const html = lang ? hljs.highlight(text, { language: lang, ignoreIllegals: true }).value : esc(text);
        const out: string[] = [];
        const open: string[] = [];
        let cur = '';
        for (const tok of html.split(/(<span[^>]*>|<\/span>|\r?\n)/)) {
            if (tok === '\n' || tok === '\r\n') {
                out.push(cur + '</span>'.repeat(open.length));
                cur = open.join('');
            } else if (tok.startsWith('<span')) {
                open.push(tok);
                cur += tok;
            } else if (tok === '</span>') {
                open.pop();
                cur += tok;
            } else cur += tok;
        }
        out.push(cur);
        cache.set(key, out);
        return out;
    };
}

// @topic svg-diagram-drawing
export interface ReportPages {
    page: string;
    diffs: string;
}

function renderPictureOmitted(pic: PictureGeometry['picture']): string {
    const links = pic.omittedLinks ?? [];
    const notes = pic.omittedNotes ?? [];
    if (!links.length && !notes.length) return '';
    const linkItems = links
        .map((l) => {
            const samples = l.samples.length
                ? ` (${l.samples.map((s) => `<span class="mono">${esc(s.file)}:${s.line}</span>`).join(', ')})`
                : '';
            const changed = l.changed
                ? ` <span class="pill modified">changed (${l.changedSites}/${l.sites})</span>`
                : '';
            return `<li><span class="mono">${esc(l.from)} → ${esc(l.to)}</span>: ${l.sites} site${l.sites === 1 ? '' : 's'}${changed}${samples}</li>`;
        })
        .join('');
    const noteItems = notes.map((n) => `<li class="hint">${esc(n)}</li>`).join('');
    return `<div class="pic-omitted">${
        links.length ? `<p class="hint">Not drawn between drawn boxes (${links.length}):</p><ul>${linkItems}</ul>` : ''
    }${noteItems ? `<ul class="pic-omitted-notes">${noteItems}</ul>` : ''}</div>`;
}

function renderPictureAuthoredNotes(pic: PictureGeometry['picture']): string {
    const parts: string[] = [];
    if (pic.empty) {
        parts.push(
            `<p class="hint pic-authored"><span class="au">authored</span>empty lane caption: ${esc(pic.empty)}</p>`,
        );
    }
    if (pic.laneEmpty) {
        for (const [laneId, caption] of Object.entries(pic.laneEmpty)) {
            parts.push(
                `<p class="hint pic-authored"><span class="au">authored</span>${esc(laneId)} empty caption: ${esc(caption)}</p>`,
            );
        }
    }
    return parts.join('');
}

function renderPictureSection(g: PictureGeometry): string {
    const base = pictureSvg(g);
    const extra = renderPictureAuthoredNotes(g.picture) + renderPictureOmitted(g.picture);
    if (!extra) return base;
    return base.replace(/<\/section>$/, `${extra}</section>`);
}

const legend = (single: boolean, ports: boolean) =>
    `<div class="legend">${KINDS.map(
        (k) =>
            `<span class="${k}"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L22,5"/><path class="tip" d="${TIP_PATHS[k]}" transform="translate(20 0)"/></svg>${KIND_WORDS[k]}</span>`,
    ).join(
        '',
    )}<span>${ports ? 'a badge on a port means not checked, authored or fault; no badge means its claim was checked (click for how); ' : ''}${single ? '' : 'badges: added · modified · moved; '}click or press Enter on any box, arrow or lane header for its code</span></div>`;

function timeTextRun(t: TimeTextRun): string {
    const classes = [`t-${t.cls}`];
    if (t.muted) classes.push('t-muted');
    const anchorAttr = t.anchor && t.anchor !== 'start' ? ` text-anchor="${t.anchor}"` : '';
    const prefix = t.cautionPrefix ? '<tspan class="caution">! </tspan>' : '';
    return `<text class="${classes.join(' ')}" x="${t.x}" y="${t.y}"${anchorAttr}>${prefix}${esc(t.text)}</text>`;
}

const TIME_LEGEND = `<div class="legend"><span><svg class="tlegend-swatch" width="44" height="12" aria-hidden="true"><rect x="1" y="1" width="12" height="10" rx="2" style="fill:var(--al-heat-low);stroke:var(--al-ink)"/><rect x="16" y="1" width="12" height="10" rx="2" style="fill:var(--al-heat-mid);stroke:var(--al-ink)"/><rect x="31" y="1" width="12" height="10" rx="2" style="fill:var(--al-heat-high);stroke:var(--al-ink)"/></svg>shorter → longer measured span</span><span><svg class="tlegend-swatch" width="18" height="12" aria-hidden="true"><defs><pattern id="time-legend-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" style="fill:var(--al-surface)"/><line x1="0" y1="0" x2="0" y2="6" style="stroke:var(--al-line);stroke-width:1.5"/></pattern></defs><rect x="1" y="1" width="16" height="10" rx="2" fill="url(#time-legend-hatch)" style="stroke:var(--al-line)"/></svg>not measured</span><span><span class="caution">!</span> revision or resolution caveat</span><span>⟲ point event; click or press Enter on any bar or header for source &amp; run</span></div>`;

function renderTimePicture(g: TimePictureGeometry): string {
    const hatchDef = `<pattern id="time-hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="10" height="10" class="hatch-bg"/><line x1="0" y1="0" x2="0" y2="10" class="hatch-ln"/></pattern>`;
    const grids = g.ticks
        .map((t) => `<line class="tgrid" x1="${t.x}" y1="${t.gridTop}" x2="${t.x}" y2="${t.gridBottom}"/>`)
        .join('');
    const groups = g.groups.map((grp) => {
        const hdLines = grp.headerLines.map(timeTextRun).join('');
        const tracks = grp.tracks
            .map((tr) => {
                const labels = tr.labelLines.map(timeTextRun).join('');
                const bars = tr.bars
                    .map((b) => {
                        const leader = b.leader
                            ? `<line class="tbar-leader" x1="${b.leader[0].x}" y1="${b.leader[0].y}" x2="${b.leader[1].x}" y2="${b.leader[1].y}"/>`
                            : '';
                        return `<g class="tbar ${b.kind}" data-open="${esc(b.panelId)}" tabindex="0" role="button" aria-label="${esc(b.ariaLabel)}"><rect class="tbar-r" x="${b.rect.x}" y="${b.rect.y}" width="${b.rect.w}" height="${b.rect.h}" rx="3"/>${leader}${b.lines.map(timeTextRun).join('')}</g>`;
                    })
                    .join('');
                const instants = tr.instants
                    .map(
                        (inst) =>
                            `<g class="tinst" data-open="${esc(inst.panelId)}" tabindex="0" role="button" aria-label="${esc(inst.ariaLabel)}"><line class="tinst-ln" x1="${inst.lineX}" y1="${inst.lineTop}" x2="${inst.point.x}" y2="${inst.lineBottom}"/><circle class="tinst-hit" cx="${inst.point.x}" cy="${inst.point.y}" r="8"/>${timeTextRun(inst.text)}</g>`,
                    )
                    .join('');
                return `<line class="tsep" x1="${tr.frame.x}" y1="${tr.frame.y}" x2="${tr.frame.x + tr.frame.w}" y2="${tr.frame.y}"/>${labels}${bars}${instants}`;
            })
            .join('');
        return {
            bg: `<rect class="tgroup" x="${grp.frame.x}" y="${grp.frame.y}" width="${grp.frame.w}" height="${grp.frame.h}" rx="6"/>`,
            fg: `<g class="tlh" data-open="${esc(grp.side.panelId)}" tabindex="0" role="button" aria-label="${esc(grp.side.label)}: show source and run details"><rect class="hd" x="${grp.header.x}" y="${grp.header.y}" width="${grp.header.w}" height="${grp.header.h}"/>${hdLines}</g>${tracks}`,
        };
    });
    const groupBg = groups.map((x) => x.bg).join('');
    const groupFg = groups.map((x) => x.fg).join('');
    const axisY = (g.groups.at(-1)?.frame.y ?? 0) + (g.groups.at(-1)?.frame.h ?? 0) + 8;
    const axisLine = `<line class="taxis" x1="${g.plotX}" y1="${axisY}" x2="${g.plotX + g.plotWidth}" y2="${axisY}"/>`;
    const tickMarks = g.ticks
        .map(
            (t) =>
                `<line class="taxis" x1="${t.x}" y1="${axisY}" x2="${t.x}" y2="${axisY + 5}"/>${t.label ? timeTextRun(t.label) : ''}`,
        )
        .join('');
    const axisLabel = g.axisLabel.map(timeTextRun).join('');
    const caption = g.timings.caption ? `<p class="hint">${esc(g.timings.caption)}</p>` : '';
    return `<section class="picture time-section"><h2>${esc(g.timings.title)}</h2>${caption}${TIME_LEGEND}<svg class="pic time-pic" width="${g.width}" height="${g.height}" viewBox="0 0 ${g.width} ${g.height}" role="group" aria-label="${esc(g.timings.title)}"><defs>${hatchDef}</defs>${groupBg}${grids}${groupFg}${axisLine}${tickMarks}${axisLabel}</svg></section>`;
}

function renderOutcomeCell(cell: ReportOutcomeCell, isRegressionAfter: boolean): string {
    const label = cell.state === 'pass' ? '✓ pass' : cell.state === 'fail' ? '✕ fail' : '! not measured';
    const cls = cell.state === 'not-measured' ? 'caution' : isRegressionAfter ? 'fault' : 'ink';
    const sub = cell.state === 'not-measured' ? (cell.missingReason ?? cell.detail) : cell.detail;
    return `<span class="outcome-state ${cls}">${label}</span>${sub ? `<span class="outcome-sub">${esc(sub)}</span>` : ''}`;
}

function renderOutcomeSourceSide(sideLabel: string, cell: ReportOutcomeCell): string {
    const revPrefix = cell.revisionStatus !== 'matched' ? '<span class="caution">! </span>' : '';
    const detail = cell.revisionStatus === 'mismatch' && cell.revisionDetail ? ` · ${esc(cell.revisionDetail)}` : '';
    return `<span class="outcome-src">${sideLabel}: <span class="mono">${esc(cell.sourcePath ?? 'none')}</span> (${revPrefix}${esc(cell.revisionStatus)}${detail})</span>`;
}

function renderOutcomesSection(outcomes: ReportOutcomes): string {
    const caption = outcomes.caption ? `<p class="hint">${esc(outcomes.caption)}</p>` : '';
    const missing = outcomes.missingInputs?.length
        ? `<ul class="outcome-missing">${outcomes.missingInputs
              .map((m) => {
                  const sideLabel = m.side === 'base' ? 'before' : 'after';
                  const src = m.sourcePath ? ` <span class="mono">${esc(m.sourcePath)}</span>` : '';
                  return `<li><span class="caution">!</span> ${sideLabel} (${esc(m.kind)})${src}: ${esc(m.reason)}</li>`;
              })
              .join('')}</ul>`
        : '';
    const rows = outcomes.rows
        .map((row) => {
            const changeCls = row.change === 'regressed' ? 'fault' : row.change === 'not-measured' ? 'caution' : 'ink';
            const changeLabel = row.change === 'not-measured' ? 'not measured' : row.change;
            return `<tr class="outcome-row ${row.change}"><td>${esc(row.label)}<span class="outcome-sub">${esc(row.kind)}</span></td><td>${renderOutcomeCell(row.before, false)}</td><td>${renderOutcomeCell(row.after, row.change === 'regressed')}</td><td><span class="outcome-change ${changeCls}">${changeLabel}</span></td><td>${renderOutcomeSourceSide('before', row.before)}${renderOutcomeSourceSide('after', row.after)}</td></tr>`;
        })
        .join('');
    return `<section class="outcomes"><h2>${esc(outcomes.title)}</h2>${caption}${missing}<table class="outcomes-table"><thead><tr><th>Check</th><th>Before</th><th>After</th><th>Change</th><th>Source</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

const CRATE_LEGEND = `<div class="legend crate-legend">${(
    [
        ['added', 'added'],
        ['removed', 'removed'],
        ['modified', 'optional or features changed'],
        ['unchanged', 'unchanged'],
        ['unchanged dev', 'dev-dependency (tests only)'],
        ['unchanged build', 'build-dependency'],
        ['unchanged optional', 'optional, behind a feature'],
    ] as const
)
    .map(
        ([cls, words]) =>
            `<span class="cedge ${cls}"><svg width="34" height="10" aria-hidden="true"><path class="w" d="M2,5L32,5"/></svg>${words}</span>`,
    )
    .join(
        '',
    )}<span><svg width="34" height="10" aria-hidden="true"><path class="cuse-sw" d="M2,5L32,5"/></svg>Rust use edge</span><span>labels: platform table and features as written, never evaluated; click an edge or module for source</span></div>`;

async function renderCratesSection(c: ReportCrates): Promise<string> {
    const missing = c.missing
        .map((m) => `<p class="hint">No Cargo workspace captured at ${esc(m.revision.slice(0, 9))} (${m.side}).</p>`)
        .join('');
    const aside = c.aside.length
        ? `<div class="chips"><span>Unchanged, no edge drawn:</span>${c.aside.map((g) => `<span class="chip"><b>${esc(g.label)}</b>${esc(g.members.join(', '))}</span>`).join('')}</div>`
        : '';
    const cfgLimits = c.limits.filter((l) => l.kind === 'cfg-module');
    const directLimits = cfgLimits.length > 6 ? c.limits.filter((l) => l.kind !== 'cfg-module') : c.limits;
    const formatLimit = (l: ReportCrates['limits'][number]) =>
        `Limit at ${l.sides.join(' and ')}: ${esc(l.kind)} in <span class="mono">${esc(l.file)}${l.line ? `:${l.line}` : ''}</span>: ${esc(l.detail)}.`;
    const notes = [
        ...c.paths.map(
            (p) => `${esc(p.caption)} <span class="hint">(checked at ${p.side}: ${esc(p.hops.join(', '))})</span>`,
        ),
        ...c.evidence.map(
            (e) =>
                `The ${esc(e.from)} → ${esc(e.to)} edge is used${e.target ? ` (resolved to <span class="mono">${esc(e.target)}</span>)` : ''} by <code>${esc(e.text)}</code> at <span class="mono">${esc(e.file)}:${e.line}</span> (${e.side}).`,
        ),
        ...(c.undrawnBetween.length ? [`Not drawn between drawn crates: ${esc(c.undrawnBetween.join(', '))}.`] : []),
        `${c.undrawnTotal} parsed edges are not drawn; the check proves none of them changed.`,
        ...directLimits.map(formatLimit),
        ...(cfgLimits.length > 6
            ? [
                  `<details><summary>${cfgLimits.length} cfg-gated module declarations not evaluated (explicit limits)</summary><ul>${cfgLimits.map((l) => `<li>${formatLimit(l)}</li>`).join('')}</ul></details>`,
              ]
            : []),
    ];
    const full = await crateSvg(c.full, `${c.title}: every crate and edge`, 'cf');
    return `<section class="picture crates"><h2>${esc(c.title)}</h2>${c.caption ? `<p class="lead">${esc(c.caption)}</p>` : ''}${missing}${CRATE_LEGEND}${await crateSvg(c.picture, c.title, 'cp')}${aside}<ul class="crate-notes">${notes.map((n) => `<li>${n}</li>`).join('')}</ul><details class="crates-full"><summary>Full crate graph: ${c.full.nodes.length} crates, ${c.full.edges.length} edges</summary>${full}</details></section>`;
}

const FRAME_LEGEND = `<div class="legend frame-legend"><span class="f-write"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L21,5"/><path class="tip" d="M20,0L30,5L20,10z"/></svg>write</span><span class="f-read"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L25,5"/><path class="tip-open" d="M19,1L27,5L19,9"/></svg>read</span><span class="f-upload"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L20,5"/><path class="tip" d="M20,5L25,1L30,5L25,9z"/></svg>upload</span><span class="f-fault"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L21,5"/><path class="tip" d="M20,0L30,5L20,10z"/></svg>fault</span><span>proof: call-shape · consistency · measured · authored; click any pass, resource or arrow for source</span></div>`;

async function renderFrameSection(fr: ReportFrame): Promise<string> {
    const caption = fr.caption ? `<p class="hint">${esc(fr.caption)}</p>` : '';
    const runs = fr.gpuRuns.length
        ? `<div class="frame-runs">${fr.gpuRuns
              .map((r) => {
                  const revWarn = r.revisionStatus !== 'matched' ? '<span class="caution">! </span>' : '';
                  const rev = `${revWarn}${esc(r.revisionStatus)}${r.revisionDetail ? ` (${esc(r.revisionDetail)})` : ''}`;
                  const meas = [
                      `passCounts: ${r.measured.passCounts ? 'measured' : 'unmeasured'}`,
                      `timestamps: ${r.measured.timestamps ? 'measured' : 'unmeasured'}`,
                      `resourceAccesses: ${r.measured.resourceAccesses ? 'measured' : 'unmeasured'}`,
                  ].join(' · ');
                  return `<div class="frame-run"><span><b>gpu-frame</b> <span class="mono">${esc(r.sourcePath ?? 'none')}</span></span><span>backend: ${esc(r.backend)}</span><span>scope: <b>${esc(r.scope)}</b></span><span>revision: ${rev}</span><span>scenario: <span class="mono">${esc(formatScenarioSummary(r.scenario))}</span></span><span>${esc(meas)}</span>${r.missingReason ? `<span class="caution">${esc(r.missingReason)}</span>` : ''}${r.unmatchedPasses.length ? `<span class="hint">unmatched passes: ${esc(r.unmatchedPasses.join(', '))}</span>` : ''}</div>`;
              })
              .join('')}</div>`
        : `<p class="hint">No <span class="mono">gpu-frame</span> input attached; pass counts are unmeasured.</p>`;
    const svg = await frameSvg(fr);
    const hazards = fr.hazards.length
        ? `<ul class="frame-hazards">${fr.hazards.map((h) => `<li class="fault"><b>[${esc(h.proof)}]</b> ${esc(h.message)}</li>`).join('')}</ul>`
        : `<p class="hint">YAML consistency (order and versions, not code proof): 0 hazards [consistency].</p>`;
    return `<section class="picture frame-section"><h2>${esc(fr.title)}</h2>${caption}${runs}${FRAME_LEGEND}<div class="frame-scroll">${svg}</div>${hazards}</section>`;
}

// @topic svg-diagram-drawing
/** Static report page plus a full-diff page for changed files only. Pure: reads only the model. */
export async function renderReportPages(model: ReportModel): Promise<ReportPages> {
    const hl = highlighter(model);
    const baseOf = new Map(model.changedFiles.map((c) => [c.file, c.previousPath ?? c.file]));
    const rowsHtml = (rows: CodeRow[], file: string) =>
        rows
            .map((r) => {
                const f = r.side === 'base' ? (baseOf.get(file) ?? file) : file;
                const sign = r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : '';
                return `<tr class="${r.kind}${r.focus ? ' focus' : ''}"><td class="ln">${r.line}</td><td class="sg">${sign}</td><td>${hl(r.side, f)[r.line - 1] ?? ''}</td></tr>`;
            })
            .join('');
    const range = (s: CodeSnippet) => `${s.file}:${s.line === s.endLine ? s.line : `${s.line}-${s.endLine}`}`;
    const single = model.revision !== undefined;
    const short = (side: FlowSide) => (side === 'base' ? model.baseRevision : model.headRevision).slice(0, 9);
    const snippet = (s: CodeSnippet) =>
        `<div class="sn"><div class="sh"><span class="mono">${esc(range(s))} <span class="hint">@${s.side} ${short(s.side)}</span></span>${
            s.diffFile
                ? `<a href="diffs.html#${encodeURIComponent(s.diffFile)}" target="_blank">full file diff ↗</a>`
                : ''
        }</div>${s.limit ? `<p class="hint">${esc(s.limit)}; see the full file diff.</p>` : ''}<table class="diff">${rowsHtml(s.rows, s.diffFile ?? s.file)}</table></div>`;

    const summary: ReportProofSummary = summarizeReportProofs(model);
    const boxSubByPanel = new Map<string, string>();
    const authoredArrowByPanel = new Map<string, string>();
    for (const pic of model.pictures) {
        for (const e of pic.elements) {
            if (e.kind === 'box' && e.sub) boxSubByPanel.set(e.panelId, e.sub);
            if (e.kind === 'arrow' && e.title !== `${e.arrowKind}: ${e.from} → ${e.to}`) {
                authoredArrowByPanel.set(e.panelId, e.title);
            }
        }
    }

    const formatWireChecks = (typeCheck?: ArrowTypeCheck, flowCheck?: ArrowFlowCheck): string[] => {
        const checks: string[] = [];
        if (typeCheck) {
            const tm = PROOF_DISPLAY[typeCheck.proof];
            checks.push(
                `type: <span class="pill ${tm.pillClass}">${esc(tm.shortTag)}</span>${esc(besideLabel(typeCheck.proof, typeCheck.detail))}`,
            );
        }
        if (flowCheck) {
            const fm = PROOF_DISPLAY[flowCheck.proof];
            const extras = [
                flowCheck.resource ? `resource ${esc(flowCheck.resource)}` : '',
                flowCheck.hostSite ? `at ${esc(flowCheck.hostSite)}` : '',
            ].filter(Boolean);
            checks.push(
                `flow: <span class="pill ${fm.pillClass}">${esc(fm.shortTag)}</span>${esc(besideLabel(flowCheck.proof, flowCheck.detail))}${extras.length ? ` (${extras.join(', ')})` : ''}`,
            );
        }
        return checks;
    };

    const renderExplore = (p: ReportPanel) => {
        if (!p.explore.length) return '';
        return `<details class="ex"><summary>explore: enclosing code and callers</summary>${p.explore
            .map((x) => {
                const head = `<h4>${x.procedureId ? 'In' : 'Around'} <code>${esc(x.procedureId ?? x.snippet.file)}</code> <span class="hint">@${x.side}</span></h4>${snippet(x.snippet)}`;
                const callers = x.callers.length
                    ? `<p class="hint">Called from (${x.callersTotal}${x.callersTotal > x.callers.length ? `, first ${x.callers.length} shown` : ''}), per execution reachability:</p><ul>${x.callers
                          .map(
                              (c) =>
                                  `<li><details><summary><code>${esc(c.from)}</code> · <span class="mono">${esc(range(c.snippet))}</span> <span class="hint">(${esc(c.via)}; ${esc(c.contexts.join(', '))})</span></summary>${snippet(c.snippet)}</details></li>`,
                          )
                          .join('')}</ul>`
                    : `<p class="hint">The review records no caller for this code at ${x.side}${x.procedureId ? '' : ' (no enclosing procedure)'}.</p>`;
                return head + callers;
            })
            .join('')}</details>`;
    };

    const panel = (p: ReportPanel) => {
        if (p.kind === 'timing' && p.timing) {
            const tm = p.timing;
            const hasCaution =
                tm.revisionStatus !== 'matched' || tm.resolutionUs !== undefined || tm.status === 'not-measured';
            const statusText =
                tm.status === 'not-measured'
                    ? 'not measured'
                    : tm.status === 'unmeasured'
                      ? 'unmeasured interval'
                      : tm.status === 'instant'
                        ? 'point event'
                        : 'measured';
            const pillCls = hasCaution ? 'timing-caution' : 'timing';
            const rows: Array<[string, string]> = [
                ['Side', tm.side === 'base' ? 'Before (base)' : 'After (head)'],
                ['Track', esc(tm.trackLabel)],
            ];
            if (tm.durUs !== undefined) {
                rows.push(['Duration', `${esc(formatDuration(tm.durUs, tm.unit))} (${tm.durUs} µs)`]);
            }
            if (tm.startUs !== undefined) {
                rows.push([
                    tm.status === 'instant' ? 'At' : 'Start',
                    `+${esc(formatDuration(tm.startUs, tm.unit))}${tm.rawTsUs !== undefined ? ` (raw ts ${tm.rawTsUs} µs)` : ''}`,
                ]);
            }
            rows.push(['Source file', `<span class="mono">${esc(tm.sourcePath ?? 'none')}</span>`]);
            rows.push(['Run', esc(tm.run ?? 'not specified')]);
            const revWarn = tm.revisionStatus !== 'matched' ? '<span class="caution">! </span>' : '';
            rows.push([
                'Revision status',
                `${revWarn}${esc(tm.revisionStatus)}${tm.revisionDetail ? ` (${esc(tm.revisionDetail)})` : ''}`,
            ]);
            rows.push([
                'Resolution',
                tm.resolutionUs !== undefined
                    ? `<span class="caution">! </span>${esc(formatDuration(tm.resolutionUs, tm.unit))} (${tm.resolutionUs} µs poller resolution caveat)`
                    : 'none recorded (resolutionUs unset)',
            ]);
            if (tm.missingReason) {
                rows.push(['Reason', esc(tm.missingReason)]);
            }
            if (tm.file && !p.code.length) {
                rows.push([
                    'Location',
                    `<span class="mono">${esc(tm.file)}${tm.line ? `:${tm.line}` : ''}</span> (not in captured sources)`,
                ]);
            }
            const meta = `<dl class="timing-meta">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
            const explore = p.explore.length
                ? `<details class="ex"><summary>explore: enclosing code and callers</summary>${p.explore
                      .map((x) => {
                          const head = `<h4>${x.procedureId ? 'In' : 'Around'} <code>${esc(x.procedureId ?? x.snippet.file)}</code> <span class="hint">@${x.side}</span></h4>${snippet(x.snippet)}`;
                          const callers = x.callers.length
                              ? `<p class="hint">Called from (${x.callersTotal}${x.callersTotal > x.callers.length ? `, first ${x.callers.length} shown` : ''}), per execution reachability:</p><ul>${x.callers
                                    .map(
                                        (c) =>
                                            `<li><details><summary><code>${esc(c.from)}</code> · <span class="mono">${esc(range(c.snippet))}</span> <span class="hint">(${esc(c.via)}; ${esc(c.contexts.join(', '))})</span></summary>${snippet(c.snippet)}</details></li>`,
                                    )
                                    .join('')}</ul>`
                              : `<p class="hint">The review records no caller for this code at ${x.side}${x.procedureId ? '' : ' (no enclosing procedure)'}.</p>`;
                          return head + callers;
                      })
                      .join('')}</details>`
                : '';
            return `<section class="pn" id="p-${esc(p.id)}" hidden><span class="pill ${pillCls}">${statusText}</span><h3>${esc(p.title)}</h3>${meta}${p.code.map(snippet).join('')}${explore}</section>`;
        }
        if (p.kind === 'frame' && p.frame) {
            const fp = p.frame;
            const pillCls =
                fp.hazard || fp.proof === 'fault' ? PROOF_DISPLAY.fault.pillClass : PROOF_DISPLAY[fp.proof].pillClass;
            const rows: Array<[string, string]> = [['Proof level', `${esc(fp.proof)} (${esc(fp.proofDetail)})`]];
            if (fp.kind) rows.push(['Pass kind', esc(fp.kind)]);
            if (fp.direction && fp.mode) rows.push(['Access', `${esc(fp.direction)} · ${esc(fp.mode)}`]);
            if (fp.resource) rows.push(['Resource', `${esc(fp.resource)}${fp.version ? `@${esc(fp.version)}` : ''}`]);
            if (fp.format || fp.size) {
                rows.push(['Allocation', [fp.format, fp.size].filter(Boolean).map(esc).join(' · ')]);
            }
            if (fp.seeded) rows.push(['Seeded', 'yes (pre-frame / initial version)']);
            if (fp.loadOp) rows.push(['loadOp', esc(fp.loadOp)]);
            if (fp.storeOp) rows.push(['storeOp', esc(fp.storeOp)]);
            if (fp.slot) rows.push(['Binding slot', `<span class="mono">${esc(fp.slot)}</span>`]);
            if (fp.guard) rows.push(['Guard', `${esc(fp.guard)} [authored]`]);
            if (fp.coalesces) {
                rows.push([
                    'Coalescing',
                    `[${esc(fp.coalesces.proof)}] ${esc(fp.coalesces.proofDetail)}${fp.coalesces.caption ? ` — ${esc(fp.coalesces.caption)}` : ''}`,
                ]);
            }
            if (fp.revisionStatus) {
                const revWarn = fp.revisionStatus !== 'matched' ? '<span class="caution">! </span>' : '';
                rows.push([
                    'Revision status',
                    `${revWarn}${esc(fp.revisionStatus)}${fp.revisionDetail ? ` (${esc(fp.revisionDetail)})` : ''}`,
                ]);
            }
            if (fp.measurements?.length) {
                for (const m of fp.measurements) {
                    const rec = m.recordedOps !== undefined ? `${m.recordedOps} records` : 'unmeasured records';
                    const enc =
                        m.encodedPasses !== undefined
                            ? `${m.encodedPasses} GPU ${m.encodedPasses === 1 ? 'pass' : 'passes'}`
                            : 'unmeasured GPU passes';
                    const ts = m.durationUs !== undefined ? `${m.durationUs} µs` : 'unmeasured';
                    const rev = m.revisionStatus !== 'matched' ? '<span class="caution">! </span>' : '';
                    rows.push([
                        'Measured',
                        `${rev}${esc(rec)} → ${esc(enc)} · timestamps: ${esc(ts)} · scope: ${esc(m.scope)} · <span class="mono">${esc(m.scenarioLabel)}</span>`,
                    ]);
                }
            }
            if (fp.hazard) rows.push(['Consistency hazard', `<span class="fault">${esc(fp.hazard)}</span>`]);
            const meta = `<dl class="timing-meta">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
            const explore = p.explore.length
                ? `<details class="ex"><summary>explore: enclosing code and callers</summary>${p.explore
                      .map(
                          (x) =>
                              `<h4>${x.procedureId ? 'In' : 'Around'} <code>${esc(x.procedureId ?? x.snippet.file)}</code> <span class="hint">@${x.side}</span></h4>${snippet(x.snippet)}`,
                      )
                      .join('')}</details>`
                : '';
            return `<section class="pn" id="p-${esc(p.id)}" hidden><span class="pill ${pillCls}">${esc(fp.hazard ? 'fault' : fp.proof)}</span><h3>${esc(p.title)}</h3>${
                p.authored ? `<p><span class="au">authored</span>${esc(p.authored)}</p>` : ''
            }${meta}${p.code.map(snippet).join('')}${explore}</section>`;
        }
        if (p.kind === 'type' && p.typeDef) {
            const td = p.typeDef;
            const metaInfo = PROOF_DISPLAY[td.proof];
            const rows: Array<[string, string]> = [
                ['Kind', esc(td.kind)],
                ['Proof', `${esc(metaInfo.label)} (${esc(td.proofDetail)})`],
                ['Definition', `<pre class="mono type-def">${esc(td.definition)}</pre>`],
            ];
            if (td.authoredDefinition !== undefined && td.authoredDefinition !== td.definition) {
                rows.push(['Authored definition', `<pre class="mono type-def">${esc(td.authoredDefinition)}</pre>`]);
            }
            if (td.caption) {
                rows.push(['Caption', `<span class="au">authored</span>${esc(td.caption)}`]);
            }
            const meta = `<dl class="timing-meta">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
            return `<section class="pn" id="p-${esc(p.id)}" hidden><span class="pill ${metaInfo.pillClass}">${esc(metaInfo.label)}</span><h3>${esc(td.label)}</h3>${
                p.authored ? `<p><span class="au">authored</span>${esc(p.authored)}</p>` : ''
            }${meta}${p.code.map(snippet).join('')}${renderExplore(p)}</section>`;
        }
        if (p.kind === 'port' && p.port) {
            const pt = p.port;
            const metaInfo = PROOF_DISPLAY[pt.proof];
            const rows: Array<[string, string]> = [
                ['Direction', esc(pt.direction)],
                ['Name', `<code>${esc(pt.name)}</code>`],
                ['Proof', `${esc(metaInfo.label)} (${esc(pt.proofDetail)})`],
            ];
            if (pt.displayType) rows.push(['Displayed type', `<code>${esc(pt.displayType)}</code>`]);
            const fullSig = pt.derivedType ?? pt.authoredType ?? pt.displayType;
            if (fullSig && (fullSig.length > 44 || fullSig.includes('\n') || fullSig !== pt.displayType)) {
                rows.push(['Full signature', `<pre class="mono type-def">${esc(fullSig)}</pre>`]);
            }
            if (pt.authoredType !== undefined && pt.derivedType !== undefined && pt.authoredType !== pt.derivedType) {
                rows.push(['Authored type', `<code>${esc(pt.authoredType)}</code>`]);
                rows.push(['Derived type', `<code>${esc(pt.derivedType)}</code>`]);
            } else {
                if (pt.derivedType) rows.push(['Derived type', `<code>${esc(pt.derivedType)}</code>`]);
                if (pt.authoredType) rows.push(['Authored type', `<code>${esc(pt.authoredType)}</code>`]);
            }
            if (pt.typeRef) rows.push(['Type ref', `<code>${esc(pt.typeRef)}</code>`]);
            if (pt.mode) rows.push(['Mode', esc(pt.mode)]);
            if (pt.slot) rows.push(['Slot', `<span class="mono">${esc(pt.slot)}</span>`]);
            if (pt.version) rows.push(['Version', esc(pt.version)]);
            if (pt.sourceTag) rows.push(['Source tag', esc(pt.sourceTag)]);
            if (pt.toTag) rows.push(['Target tag', esc(pt.toTag)]);
            if (pt.messageId) rows.push(['Message', esc(pt.messageId)]);
            if (pt.wiring) rows.push(['Wiring', esc(pt.wiring)]);
            if (p.feedbackItems?.length) {
                const itemsHtml = p.feedbackItems
                    .map((item) => {
                        const pm = PROOF_DISPLAY[item.proof];
                        const checks = formatWireChecks(item.typeCheck, item.flowCheck);
                        const checkLine = checks.length ? `<div class="hint">${checks.join(' · ')}</div>` : '';
                        return `<li><span class="pill ${pm.pillClass}">${esc(pm.shortTag)}</span>${esc(item.label)} <a href="#open=${esc(item.panelId)}">open arrow panel</a>${checkLine}</li>`;
                    })
                    .join('');
                rows.push(['Feedback', `<ul class="bundle-items">${itemsHtml}</ul>`]);
            } else if (pt.feedback) {
                rows.push(['Feedback', esc(feedbackLabel(pt.feedback))]);
            }
            if (pt.resolvedDefinitions?.length) {
                for (const def of pt.resolvedDefinitions) {
                    rows.push([
                        `${esc(def.name)} (${esc(def.kind)}${def.source ? `, ${esc(def.source)}` : ''})`,
                        `<pre class="mono type-def">${esc(def.definition)}</pre>${def.panelId ? ` <a href="#open=${esc(def.panelId)}">open type panel</a>` : ''}`,
                    ]);
                    if (def.authoredDefinition && def.authoredDefinition !== def.definition) {
                        rows.push([
                            'Authored definition',
                            `<pre class="mono type-def">${esc(def.authoredDefinition)}</pre>`,
                        ]);
                    }
                }
            }
            const meta = `<dl class="timing-meta">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
            return `<section class="pn" id="p-${esc(p.id)}" hidden><span class="pill ${metaInfo.pillClass}">${esc(metaInfo.label)}</span><h3>${esc(p.title)}</h3>${
                p.authored ? `<p><span class="au">authored</span>${esc(p.authored)}</p>` : ''
            }${meta}${p.code.map(snippet).join('')}${renderExplore(p)}</section>`;
        }
        if (p.kind === 'bundle' && p.bundle) {
            const bd = p.bundle;
            const summaryProof = worstProof(bd.items.map((it) => it.proof));
            const metaInfo = PROOF_DISPLAY[summaryProof];
            const itemsHtml = bd.items
                .map((it) => {
                    const im = PROOF_DISPLAY[it.proof];
                    const ports =
                        it.fromPort || it.toPort
                            ? ` (<span class="mono">${esc(it.fromPort?.name ?? '?')} → ${esc(it.toPort?.name ?? '?')}</span>)`
                            : '';
                    const outType =
                        it.typeCheck?.outType ??
                        it.fromPort?.derivedType ??
                        it.fromPort?.authoredType ??
                        it.fromPort?.displayType;
                    const inType =
                        it.typeCheck?.inType ??
                        it.toPort?.derivedType ??
                        it.toPort?.authoredType ??
                        it.toPort?.displayType;
                    const mapping =
                        outType !== undefined || inType !== undefined
                            ? ` · <code>${esc(outType ?? '?')} → ${esc(inType ?? '?')}</code>`
                            : '';
                    const conv = it.typeCheck?.convert
                        ? ` · <span class="au">authored</span>convert: ${esc(it.typeCheck.convert)}`
                        : '';
                    const checks = formatWireChecks(it.typeCheck, it.flowCheck);
                    const checkLine = checks.length ? `<div class="hint">${checks.join(' · ')}</div>` : '';
                    return `<li><span class="pill ${im.pillClass}">${esc(im.shortTag)}</span><b>${esc(it.arrowTitle)}</b>${ports}${mapping}${conv} — ${esc(besideLabel(it.proof, it.proofDetail))}${checkLine}</li>`;
                })
                .join('');
            return `<section class="pn" id="p-${esc(p.id)}" hidden><span class="pill ${metaInfo.pillClass}">${esc(metaInfo.label)}</span><h3>${esc(p.title)}</h3><p class="hint">${esc(bd.fromTitle)} → ${esc(bd.toTitle)} (${bd.items.length} bundled)</p><ul class="bundle-items">${itemsHtml}</ul>${p.code.map(snippet).join('')}${renderExplore(p)}</section>`;
        }
        const explore = p.explore
            .map((x) => {
                const head = `<h4>${x.procedureId ? 'In' : 'Around'} <code>${esc(x.procedureId ?? x.snippet.file)}</code> <span class="hint">@${x.side}</span></h4>${snippet(x.snippet)}`;
                const callers = x.callers.length
                    ? `<p class="hint">Called from (${x.callersTotal}${x.callersTotal > x.callers.length ? `, first ${x.callers.length} shown` : ''}), per execution reachability:</p><ul>${x.callers
                          .map(
                              (c) =>
                                  `<li><details><summary><code>${esc(c.from)}</code> · <span class="mono">${esc(range(c.snippet))}</span> <span class="hint">(${esc(c.via)}; ${esc(c.contexts.join(', '))})</span></summary>${snippet(c.snippet)}</details></li>`,
                          )
                          .join('')}</ul>`
                    : `<p class="hint">The review records no caller for this code at ${x.side}${x.procedureId ? '' : ' (no enclosing procedure)'}.</p>`;
                return head + callers;
            })
            .join('');
        const label = p.kind === 'lane' ? 'lane' : (p.marker ?? 'unmarked');
        const pill = single && p.kind !== 'lane' ? '' : `<span class="pill ${p.marker ?? ''}">${label}</span>`;
        const proofMeta = p.arrowProof ? PROOF_DISPLAY[p.arrowProof.proof] : undefined;
        const proofPill = proofMeta ? `<span class="pill ${proofMeta.pillClass}">${esc(proofMeta.label)}</span>` : '';
        const formatEndpoint = (ep: ArrowEndpointEvidence): string => {
            const pm = PROOF_DISPLAY[ep.port.proof];
            const fullType = ep.port.derivedType ?? ep.port.authoredType ?? ep.port.displayType;
            const slot = ep.port.slot ? ` <span class="mono">${esc(ep.port.slot)}</span>` : '';
            const typePart = fullType ? ` — <code>${esc(fullType)}</code>` : '';
            const link = ep.port.panelId ? ` <a href="#open=${esc(ep.port.panelId)}">open port</a>` : '';
            return `<span class="pill ${pm.pillClass}">${esc(pm.shortTag)}</span>${esc(ep.boxTitle)} · <code>${esc(ep.port.name)}</code>${slot}${typePart}${link}`;
        };
        const arrowProofMeta = p.arrowProof
            ? (() => {
                  const ap = p.arrowProof;
                  const rows: Array<[string, string]> = [
                      ['Arrow proof', `${esc(proofMeta!.label)} (${esc(besideLabel(ap.proof, ap.proofDetail))})`],
                  ];
                  if (ap.fromEndpoint) rows.push(['Producer port', formatEndpoint(ap.fromEndpoint)]);
                  if (ap.toEndpoint) rows.push(['Consumer port', formatEndpoint(ap.toEndpoint)]);
                  if (ap.endpointCheck && !ap.typeCheck) {
                      const em = PROOF_DISPLAY[ap.endpointCheck.proof];
                      rows.push([
                          'Endpoint check',
                          `<span class="pill ${em.pillClass}">${esc(em.label)}</span>${esc(besideLabel(ap.endpointCheck.proof, ap.endpointCheck.detail))} (single-endpoint check only; no two-port type mapping)`,
                      ]);
                  }
                  if (ap.typeCheck) {
                      const tc = ap.typeCheck;
                      const tm = PROOF_DISPLAY[tc.proof];
                      const mapping =
                          tc.outType !== undefined || tc.inType !== undefined
                              ? (() => {
                                    const expr = `${tc.outType ?? '?'} → ${tc.inType ?? '?'}`;
                                    return expr.includes('\n') || expr.length > 80
                                        ? `<pre class="mono type-def">${esc(expr)}</pre>`
                                        : `<code>${esc(expr)}</code> `;
                                })()
                              : '';
                      const conv = tc.convert ? ` · <span class="au">authored</span>convert: ${esc(tc.convert)}` : '';
                      rows.push([
                          'Type mapping',
                          `${mapping}<span class="pill ${tm.pillClass}">${esc(tm.label)}</span>${esc(besideLabel(tc.proof, tc.detail))}${conv}`,
                      ]);
                  }
                  if (ap.flowCheck) {
                      const fc = ap.flowCheck;
                      const fm = PROOF_DISPLAY[fc.proof];
                      const extras: string[] = [];
                      if (fc.resource) extras.push(`resource: <code>${esc(fc.resource)}</code>`);
                      if (fc.hostSite) extras.push(`host site: <span class="mono">${esc(fc.hostSite)}</span>`);
                      const extraPart = extras.length ? ` (${extras.join('; ')})` : '';
                      rows.push([
                          'Flow proof',
                          `<span class="pill ${fm.pillClass}">${esc(fm.label)}</span>${esc(besideLabel(fc.proof, fc.detail))}${extraPart}`,
                      ]);
                  }
                  if (ap.matchedSites !== undefined) {
                      rows.push(['Matched sites', String(ap.matchedSites)]);
                  }
                  return `<dl class="timing-meta">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
              })()
            : '';
        const boxSub = boxSubByPanel.get(p.id);
        const authoredArrow = authoredArrowByPanel.get(p.id);
        const extraAuthored =
            (boxSub && boxSub !== p.authored ? `<p><span class="au">authored</span>${esc(boxSub)}</p>` : '') +
            (authoredArrow && authoredArrow !== p.authored
                ? `<p><span class="au">authored</span>${esc(authoredArrow)}</p>`
                : '');
        return `<section class="pn" id="p-${esc(p.id)}" hidden>${pill}${proofPill}<h3>${esc(p.title)}</h3>${
            p.moved ? `<p>${esc(p.moved.from)} → ${esc(p.moved.to)}</p>` : ''
        }${p.authored ? `<p><span class="au">authored</span>${esc(p.authored)}</p>` : ''}${extraAuthored}${
            p.kind === 'lane'
                ? `<p class="hint">${p.context ? `Execution context ${esc(p.context)}. ` : 'No execution context: this lane rests on its anchor alone. '}The code that creates this lane:</p>`
                : ''
        }${
            p.message
                ? `<p class="hint">Message ${esc(p.message.id)}: ${esc(p.message.from)} → ${esc(p.message.to)}, ${esc(p.message.movement)}.</p>`
                : ''
        }${arrowProofMeta}${p.code.map(snippet).join('')}<details class="ex"><summary>explore: enclosing code and callers</summary>${explore}</details></section>`;
    };

    const pictures = (await Promise.all(model.pictures.map((pic) => layoutPicture(model, pic))))
        .map(renderPictureSection)
        .join('');
    const unpanelledLaneNotes = model.lanes
        .filter((l) => Boolean(l.caption) && !l.panelId)
        .map(
            (l) =>
                `<p class="hint pic-authored"><span class="au">authored</span>${esc(l.label)}: ${esc(l.caption)}</p>`,
        )
        .join('');
    const frameSection = model.frame ? await renderFrameSection(model.frame) : '';
    const timePicture = model.timings ? renderTimePicture(layoutTimePicture(model.timings)) : '';
    const outcomesHtml = model.outcomes ? renderOutcomesSection(model.outcomes) : '';
    const cratesHtml = model.crates ? await renderCratesSection(model.crates) : '';
    const also = model.also
        .map(
            (a) =>
                `<li><a class="mono" href="diffs.html#${encodeURIComponent(a.file)}" target="_blank">${esc(a.file)}</a> ${esc(a.stat)}${
                    a.caption ? ` · <span class="au">authored</span>${esc(a.caption)}` : ''
                }</li>`,
        )
        .join('');
    const terms = model.terms
        .map((t) => `<div><dt>${esc(t.term)}</dt><dd><span class="au">authored</span>${esc(t.text)}</dd></div>`)
        .join('');
    const faultBanner = model.previewFaults
        ? `<div class="preview-fault-banner" role="alert"><span class="pill ${PROOF_DISPLAY.fault.pillClass}">diagnostic preview</span> Faults detected (${summary.faultCount} fault${summary.faultCount === 1 ? '' : 's'}). Diagnostic preview only — report check failed.</div>`
        : '';
    const footerHtml = renderFooterHtml(summary, {
        baseRevision: model.baseRevision,
        headRevision: model.headRevision,
        revision: model.revision,
        previewFaults: model.previewFaults,
    });
    const doc = (title: string, body: string, script = '') =>
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;
    const page = doc(
        model.title,
        `<main><h1>${esc(model.title)}</h1>${faultBanner}${model.lead ? `<p class="lead"><span class="au">authored</span>${esc(model.lead)}</p>` : ''}${terms ? `<dl class="terms">${terms}</dl>` : ''}${frameSection}${pictures ? legend(single, pictures.includes('class="port-row')) + pictures + unpanelledLaneNotes : unpanelledLaneNotes}${timePicture}${outcomesHtml}${cratesHtml}
${single ? '' : `<details class="also"><summary>Also changed: ${model.also.length} files with no element of their own</summary><ul>${also}</ul></details>`}
${model.note ? `<p class="hint"><span class="au">authored</span>${esc(model.note)}</p>` : ''}${footerHtml}</main>
<aside aria-label="code panel"><button type="button" class="x" aria-label="close">×</button>${model.panels.map(panel).join('')}</aside>`,
        SCRIPT,
    );
    const fileDiff = (c: ChangedFile) =>
        `<h2 id="${esc(c.file)}" class="mono">${esc(c.previousPath ? `${c.previousPath} → ${c.file}` : c.file)} ${esc(c.stat)}</h2>${
            lineLimit(c)
                ? `<p class="hint">${esc(lineLimit(c))}.</p>`
                : `<table class="diff">${c.sections.map((s) => rowsHtml(s, c.file)).join('<tr class="gap"><td colspan="3">…</td></tr>')}</table>`
        }`;
    const diffs = doc(
        `${model.title}: file diffs`,
        `<main><h1>${esc(model.title)}: full file diffs</h1><p class="hint">${short('base')}..${short('head')}, from the captured texts.</p>${model.changedFiles.map(fileDiff).join('')}</main>`,
    );
    return { page, diffs };
}

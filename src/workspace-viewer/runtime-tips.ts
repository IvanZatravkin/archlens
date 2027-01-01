// @feature workspace-review-viewer

import type { RuntimeFilePairFact, RuntimeLandingFact, RuntimeRouteFact } from '../runtime/model';
import { fmtCalls, fmtMs, fmtShare, lastSegment } from './runtime-marks';
import type { MinimapTree, TreemapNode } from './treemap';

// @topic viewer-dom-inspection
export type RuntimeTipText = string | (() => string);
// @topic viewer-dom-inspection
export type RuntimeTip = (target: Element, textOrFn: RuntimeTipText) => void;

// @topic viewer-dom-inspection
export function createRuntimeTip(body: HTMLElement, tip: HTMLElement): RuntimeTip {
    return (target: Element, textOrFn: string | (() => string)) => {
        target.addEventListener('mousemove', (ev) => {
            const me = ev as MouseEvent;
            const rect = body.getBoundingClientRect();
            const txt = typeof textOrFn === 'function' ? textOrFn() : textOrFn;
            tip.textContent = txt;
            tip.hidden = false;
            const relX = me.clientX - rect.left;
            const relY = me.clientY - rect.top;
            tip.style.left = `${Math.max(8, Math.min(Math.max(12, rect.width - 360), relX + 14))}px`;
            tip.style.top = `${Math.max(8, Math.min(Math.max(12, rect.height - 140), relY + 14))}px`;
        });
        target.addEventListener('mouseleave', () => {
            tip.hidden = true;
        });
    };
}

// @topic viewer-dom-inspection
export function routeTip(
    r: RuntimeRouteFact,
    landing: RuntimeLandingFact | undefined,
    pairIndex: ReadonlyMap<string, readonly RuntimeFilePairFact[]>,
): string {
    const lines = [
        `${r.callerFolder} → ${r.calleeFolder}`,
        `${fmtMs(r.unionMs)} (${fmtShare(r.share)} of captured stack time) · ${fmtCalls(r.calls)}`,
        r.noImport ? 'No import between them: runs at runtime anyway' : 'Import exists between them',
    ];
    if (landing) {
        lines.push(`Lands in ${landing.folder}: ${fmtMs(landing.unionMs)}`);
    }
    const pairs = pairIndex.get(`${r.callerFolder}\0${r.calleeFolder}`) ?? [];
    if (pairs.length > 0) {
        lines.push(
            'Slowest file pairs:',
            ...pairs.map(
                (p) =>
                    `  ${lastSegment(p.callerFile)}${p.line ? `:${p.line}` : ''} → ${lastSegment(p.calleeFile)} (${fmtMs(p.unionMs)})`,
            ),
        );
    }
    return lines.join('\n');
}

// @topic viewer-dom-inspection
export function nodeTip(n: TreemapNode, minimap: MinimapTree, measuredRoutes: readonly RuntimeRouteFact[]): string {
    const lines = [
        n.path || 'Project',
        `${n.lines.toLocaleString('en-US')} lines · ${n.files} file${n.files === 1 ? '' : 's'}`,
        `Self time: ${fmtMs(n.selfMs)} · ${fmtCalls(n.calls)}`,
    ];
    if (n.module) {
        const target = minimap.clickTarget(n);
        const hasRoutes = measuredRoutes.some((r) => r.callerFolder === target || r.calleeFolder === target);
        lines.push(
            `Module: ${target}${hasRoutes ? '' : ' (no measured cross-folder routes)'}`,
            `Click to make ${target} the origin`,
        );
    }
    return lines.join('\n');
}

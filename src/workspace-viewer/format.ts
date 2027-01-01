// @feature workspace-review-viewer

import type { RelationshipBundle, SideMetrics } from '../workspace/model';
export { deltaText, metricValue } from '../workspace/grid';
// @topic viewer-dom-inspection
export const mark = (status: string) =>
    status === 'added'
        ? '+'
        : status === 'removed'
          ? '−'
          : status === 'modified'
            ? '~'
            : status === 'unknown'
              ? '?'
              : '·';
// @topic viewer-dom-inspection
export function bundleStatus(b: RelationshipBundle): string {
    return !b.metrics.before.relations ? 'added' : !b.metrics.after.relations ? 'removed' : 'unchanged';
}
// @topic viewer-dom-inspection
export function sideText(s: SideMetrics): string {
    return `${s.sources} sources · ${s.files} files · ${s.targets} targets`;
}

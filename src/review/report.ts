// @feature workspace-review-viewer

import { renderReportHtml } from '../core/html-export';
import type { ReviewViewsData } from './model';
/** `modelDigest` is the stored report's root digest (review/stored.ts), the model half of the page identity. */
export function renderReviewViews(
    data: ReviewViewsData,
    options: { modelDigest: string; localApi?: boolean; stringLimit?: number },
): string {
    return renderReportHtml('review', data, options);
}

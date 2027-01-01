// @feature standalone-code-atlas

import type { Review } from '../core/model';
import { renderReportHtml } from '../core/html-export';
import type { AtlasData } from './model';
export function atlasData(review: Review, title = review.title): AtlasData {
    return {
        schemaVersion: 2,
        title,
        review,
        sourcePolicy: Object.keys(review.sources.head).length ? 'embedded' : 'omitted',
    };
}
/** Everything needed by the viewer, including ELK, is embedded. No remote scripts/fonts. */
export function renderAtlasHtml(data: AtlasData): string {
    return renderReportHtml('atlas', data);
}

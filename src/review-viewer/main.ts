// @feature workspace-review-viewer

/** Starts the review viewer once its review is read; the viewer module runs only then. */
import { openReview } from './lazy';
openReview().then(
    // node16 resolution requires the extension on a dynamic import; the bundler resolves it to app.ts.
    () => import('./app.js'),
    (error: unknown) => {
        const out = document.getElementById('workspace')!;
        out.textContent = `Unable to open this review. ${error instanceof Error ? error.message : String(error)}`;
        out.setAttribute('role', 'alert');
    },
);

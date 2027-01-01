// @feature local-source-review

import { Report, Review } from './model';
import { renderReportHtml } from './html-export';
export function renderHtml(report: Report): string {
    return renderReportHtml('legacy', report);
}
export function markdownReport(r: Report): string {
    const lines = [
        `# ${r.title}`,
        '',
        `ArchLens ${r.toolVersion} · ${r.fingerprint}`,
        `Base: ${r.base.revision ?? r.base.label}`,
        `Head: ${r.head.revision ?? r.head.label}`,
        '',
        `Scope: ${r.head.scope}. ${r.head.scopeNote ?? ''}`,
        '',
        `Changed files: ${r.summary.changedFiles}; changed symbols: ${r.summary.changedSymbols}; relationships +${r.summary.addedEdges}/-${r.summary.removedEdges}; unchanged affected symbols: ${r.summary.impactedUnchanged}.`,
        '',
        '## Review prompts',
    ];
    for (const f of r.findings) {
        lines.push(
            '',
            `### ${f.severity.toUpperCase()}: ${f.title}`,
            f.detail,
            ...f.evidence.slice(0, 8).map((e) => `- ${e.file}:${e.line}`),
        );
    }
    lines.push('', '## Analysis limitations', ...r.limitations.map((l) => '- ' + l));
    return lines.join('\n') + '\n';
}
/** Remove embedded source and occurrence snippets. Signatures, paths and metadata remain sensitive. */
export function omitEmbeddedSource(review: Review): void {
    review.sources = { base: {}, head: {} };
    for (const edge of review.edges) {
        for (const value of [edge, edge.before, edge.after])
            if (value?.occurrences) value.occurrences = value.occurrences.map((o) => ({ ...o, text: '' }));
    }
}

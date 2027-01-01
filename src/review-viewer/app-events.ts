// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import { ensureInspection } from './lazy';
import { citationMembership, readCitation, requireIdentity, type Citation, type ReportIdentity } from './citation';
import type { ReviewNavigation } from './navigation';
import { citationLimit, citationMessage, exactIdentity, saveCitation } from './review-events';

type CitationNavigation = Pick<ReviewNavigation<Citation['state']>, 'snapshot' | 'navigate' | 'inspect'>;

// @topic viewer-dom-inspection
export function bindCitationEvents(
    data: ReviewViewsData,
    root: HTMLElement,
    navigation: CitationNavigation,
    reportIdentity: ReportIdentity | undefined,
): void {
    const citationStatus = document.getElementById('citation-status')!;
    document.getElementById('citation-dismiss')!.onclick = () => {
        citationStatus.hidden = true;
    };
    document.querySelectorAll<HTMLButtonElement>('[data-cite]').forEach(
        (button) =>
            (button.onclick = () => {
                try {
                    const identity = exactIdentity(reportIdentity),
                        snapshot = navigation.snapshot();
                    saveCitation(
                        data,
                        root,
                        identity,
                        snapshot,
                        citationLimit,
                        citationStatus,
                        citationMembership,
                        readCitation,
                    );
                } catch (error) {
                    citationMessage(citationStatus, String(error));
                }
            }),
    );
    const citationFile = document.getElementById('citation-file') as HTMLInputElement;
    let citationRequest = 0;
    document
        .querySelectorAll<HTMLButtonElement>('[data-reopen]')
        .forEach((button) => (button.onclick = () => citationFile.click()));
    citationFile.onchange = async () => {
        const request = ++citationRequest;
        const file = citationFile.files?.[0];
        citationFile.value = '';
        if (!file) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const identity = exactIdentity(reportIdentity);
            if (file.size > citationLimit) throw new Error('Citation exceeds the 32 MiB local file limit.');
            const text = await Promise.race([
                file.text(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () => reject(new Error('Reading the citation timed out. Investigation unchanged.')),
                        15000,
                    );
                }),
            ]);
            if (request !== citationRequest) return;
            const value: unknown = JSON.parse(text);
            requireIdentity(value, identity);
            if (value.inspection) await ensureInspection(data, value.inspection);
            if (request !== citationRequest) return;
            const citation = readCitation(value, identity, data);
            navigation.navigate(citation.state);
            if (citation.inspection) {
                navigation.inspect(citation.inspection);
                document.getElementById('inspection-body')!.scrollTop = citation.inspectionScroll;
            }
            citationMessage(
                citationStatus,
                'Exact investigation reopened. Unavailable source remains explicitly unavailable; disclosure and list paging are local to this visit.',
            );
        } catch (error) {
            if (request === citationRequest) citationMessage(citationStatus, String(error));
        } finally {
            clearTimeout(timer);
        }
    };
}

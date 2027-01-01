// @feature workspace-review-viewer

/** Agent-facing text for one selection's co-change partners. The format is under test: replace this encoder, not its callers. */
import type { ChangePartner, PartnerSlice } from './model';
import { RELATION_LABELS, chanceText } from './history';
const ROWS = 20;
const short = (id: string) => id.slice(0, 8);
// @topic cochange-statistics
export function compactPartnerText(slice: PartnerSlice): string {
    const ranked = slice.partners.filter((p) => !p.fold),
        rows = ranked.slice(0, ROWS),
        { window: w } = slice;
    const folded = (['generated', 'test', 'broad'] as const)
        .map((f) => [f, slice.partners.filter((p) => p.fold === f).length] as const)
        .filter(([, n]) => n)
        .map(([f, n]) => `${f} ${n}`);
    const row = (p: ChangePartner) =>
        [
            p.path,
            `${p.joint}/${p.selectedEvents}`,
            `${p.otherEvents}/${p.allEvents}`,
            p.lift.toFixed(2),
            chanceText(p.chance),
            p.relation + (p.deleted ? ',deleted' : ''),
            p.eventIds.map(short).join(','),
        ].join(' ');
    return [
        `co-change ${slice.selection} | capture ${slice.capture} | graph ${short(slice.graph)} | window ${short(w.first)}..${short(w.last)} ${w.commits} commits, broad ${w.broadIncluded ? 'included' : 'excluded'} | cut-off ${slice.cutoff}`,
        `relation: direct = ${RELATION_LABELS.direct}; none = ${RELATION_LABELS.none}; not-analysable = docs, data or outside the capture`,
        'path shared/selection partner/all lift chance relation commits',
        ...rows.map(row),
        `omitted: ${ranked.length - rows.length} lower-ranked${folded.length ? '; folded ' + folded.join(', ') : ''}`,
    ].join('\n');
}

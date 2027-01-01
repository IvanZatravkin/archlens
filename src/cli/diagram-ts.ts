#!/usr/bin/env node
// @feature authored-module-diagrams

import { parseArgs } from 'node:util';
import { compactText } from '../diagram/encode';
import { readReviewReport } from '../review/stored';
const HELP = `ArchLens linked diagrams — print agent text from a review report

  node dist/cli/diagram.js --report reviews/pr
  node dist/cli/diagram.js --report reviews/pr --diagram engine-layers
  node dist/cli/diagram.js --report reviews/pr --diagram engine-layers --box UnitLayer

Without --diagram, lists the report's diagrams. The report must have been written by
archlens-review with --links files or a diagrams section in its trusted configuration.

--report dir           Report directory written by archlens-review (its --out)
--diagram id           Diagram overview slice
--box id               One box of that diagram
--help                 Print this help
`;
function main() {
    const { values: v } = parseArgs({
        options: {
            report: { type: 'string' },
            diagram: { type: 'string' },
            box: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (v.help) {
        console.log(HELP);
        return;
    }
    if (!v.report) throw new Error('--report is required.');
    if (v.box && !v.diagram) throw new Error('--box requires --diagram.');
    const { data } = readReviewReport(v.report);
    if (!data.diagrams)
        throw new Error('The report has no diagrams section; rerun archlens-review with --links or diagrams config.');
    const diagrams = data.diagrams.diagrams;
    if (!v.diagram) {
        for (const d of diagrams) console.log(`${d.id}\t${d.doc?.path ?? 'no diagram read'}\t${d.links.path}`);
        return;
    }
    const diagram = diagrams.find((d) => d.id === v.diagram);
    if (!diagram) throw new Error(`No diagram ${v.diagram}; available: ${diagrams.map((d) => d.id).join(', ')}`);
    if (!v.box) {
        console.log(compactText.overview(data.diagrams, diagram));
        return;
    }
    const box = diagram.boxes.find((b) => b.id === v.box);
    if (!box) throw new Error(`No box ${v.box} in ${diagram.id}; boxes: ${diagram.boxes.map((b) => b.id).join(', ')}`);
    console.log(compactText.box(data.diagrams, diagram, box));
}
try {
    main();
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
}

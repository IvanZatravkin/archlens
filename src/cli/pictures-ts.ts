#!/usr/bin/env node
// @feature review-picture-generation

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Resvg } from '@resvg/resvg-js';
import { assertLoadedConnectorsAccepted, SOFT_FAIL_MEASURED_CONNECTORS } from '../connectors/checks';
import { loadInputsFromManifest } from '../connectors/host';
import { decidePictureMode, PICTURE_GATE_BYTES } from '../pictures/encode';
import { FONT_FAMILY } from '../pictures/font';
import type { CardBundle, GateMode, PictureRenderResult, ViewId } from '../pictures/model';
import { PICTURE_REGISTRY, renderViewPicture, type ViewBuildInput } from '../pictures/render';
import {
    readPngDimensions,
    verifyCoChange,
    verifyCoverage,
    verifyLinkChanges,
    verifyQuietChanges,
    verifyRuntimeDelta,
    verifyRuntimeRoutes,
} from '../pictures/verify';
import type { ReviewViewsData } from '../review/model';
import { readReviewReport } from '../review/stored';
import { attachRuntime, buildReportCaptureContext } from '../runtime/join';
import { warnAcceptedHistories } from './inputs';

const HELP = `ArchLens agent pictures — render compact view summaries, partner/unit cards, and optional pictures from a review report

  node dist/cli/pictures.js --report reviews/pr
  node dist/cli/pictures.js --report reviews/pr --view link-changes --out reviews/pr/pictures/link-changes
  node dist/cli/pictures.js --report reviews/pr --view quiet-changes --technique treemap --out reviews/pr/pictures/quiet-changes
  node dist/cli/pictures.js --report reviews/pr --view coverage --inputs archlens-inputs.json --out reviews/pr/pictures/coverage
  node dist/cli/pictures.js --report reviews/pr --view co-change --out reviews/pr/pictures/co-change
  node dist/cli/pictures.js --report reviews/pr --view runtime-routes --inputs runtime.json --out reviews/pr/pictures/runtime-routes
  node dist/cli/pictures.js --report reviews/pr --view runtime-delta --inputs head.json --inputs-base base.json --out reviews/pr/pictures/runtime-delta

Without --view, lists the available views, their default technique, compact-text byte size,
and whether the picture-or-text gate (${PICTURE_GATE_BYTES} bytes in auto mode) selects text or picture.

With --view, requires --out and writes:
  - picture outcome: <out>/overview.png, <out>/cards/INDEX.txt, and <out>/cards/<folder>.txt
  - text outcome:    <out>/overview.txt (plus <out>/cards/ for text-and-cards-only views)

--report dir               Report directory written by archlens-review (its --out)
--view id                  View to emit: link-changes | quiet-changes | coverage | co-change | runtime-routes | runtime-delta
--technique name           Drawing technique from the renderer registry (butterfly, board, treemap, matrix)
--inputs manifest.json     Optional archlens-inputs.json or runtime.json manifest read as inert data
--inputs-base manifest.json Optional base-revision manifest for runtime-delta comparison
--allow-revision-mismatch  Proceed when an input manifest revision differs from capture head/base
--all-folders              link-changes: also list and draw production folders without link changes (default: only changed folders)
--mode mode                Gate mode: auto (default, < ${PICTURE_GATE_BYTES}B -> text, >= ${PICTURE_GATE_BYTES}B -> picture) | picture | text
--out dir                  Output directory (must not already contain files)
--help                     Print this help
`;

function resolveBundledFontPath(): string {
    const candidates = [
        path.resolve(__dirname, '../pictures/LiberationSans-Regular.ttf'),
        path.resolve(__dirname, '../../src/pictures/LiberationSans-Regular.ttf'),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }
    throw new Error(`Bundled font LiberationSans-Regular.ttf not found (checked ${candidates.join(', ')})`);
}

// @topic png-canvas-raster
export function renderSvgToPng(svg: string): Buffer {
    const fontPath = resolveBundledFontPath();
    const resvg = new Resvg(svg, {
        font: {
            loadSystemFonts: false,
            fontFiles: [fontPath],
            defaultFontFamily: FONT_FAMILY,
            sansSerifFamily: FONT_FAMILY,
        },
    });
    return resvg.render().asPng();
}

/** A card is named after a folder of the review, so every name is checked before anything is written. */
function checkCardPaths(outDir: string, cards: CardBundle): void {
    const out = path.resolve(outDir);
    for (const folder of Object.keys(cards.cards)) {
        const dest = path.resolve(out, `cards/${folder}.txt`);
        if (dest !== out && !dest.startsWith(out + path.sep)) {
            throw new Error(`Refusing to write file outside --out: cards/${folder}.txt`);
        }
    }
}

function writeCardBundle(outDir: string, cards: CardBundle): void {
    const cardsDir = path.join(outDir, 'cards');
    fs.mkdirSync(cardsDir, { recursive: true });
    fs.writeFileSync(path.join(cardsDir, 'INDEX.txt'), cards.index, 'utf8');
    for (const [folder, content] of Object.entries(cards.cards)) {
        const dest = path.join(cardsDir, `${folder}.txt`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content, 'utf8');
    }
}

function parseMode(modeRaw: string | undefined): GateMode {
    if (!modeRaw || modeRaw === 'auto') return 'auto';
    if (modeRaw === 'picture' || modeRaw === 'text') return modeRaw;
    throw new Error(`Invalid --mode ${modeRaw}; expected auto, picture, or text.`);
}

const VIEW_VERIFIERS: Record<
    string,
    (
        facts: never,
        text: string,
        cards: CardBundle,
        render?: PictureRenderResult,
        pngSize?: { width: number; height: number },
    ) => void
> = {
    'link-changes': verifyLinkChanges,
    'quiet-changes': verifyQuietChanges,
    coverage: verifyCoverage,
    'co-change': verifyCoChange,
    'runtime-routes': (facts, text, cards, render) => verifyRuntimeRoutes(facts, text, cards, render),
    'runtime-delta': (facts, text, cards, render) => verifyRuntimeDelta(facts, text, cards, render),
};

function buildViewArtifacts(viewId: ViewId, input: ViewBuildInput) {
    const entry = PICTURE_REGISTRY[viewId];
    if (!entry?.buildFacts || !entry.encodeText || !entry.encodeCards) {
        throw new Error(`Unknown --view ${String(viewId)}; available: ${Object.keys(PICTURE_REGISTRY).join(', ')}`);
    }
    const facts = entry.buildFacts(input);
    const text = entry.encodeText(facts);
    const cards = entry.encodeCards(facts);
    const verifier = VIEW_VERIFIERS[viewId];
    return {
        facts,
        text,
        cards,
        verify: (render?: PictureRenderResult, pngSize?: { width: number; height: number }) => {
            verifier?.(facts as never, text, cards, render, pngSize);
        },
    };
}

function isViewAvailable(viewId: ViewId, data: ReviewViewsData): boolean {
    if (viewId === 'quiet-changes') return Boolean(data.decisions?.base && data.decisions?.head);
    if (viewId === 'co-change') return Boolean(data.history?.events?.length);
    if (viewId === 'runtime-routes') return Boolean(data.runtime);
    if (viewId === 'runtime-delta') return Boolean(data.runtimeDelta);
    return true;
}

// @topic picture-verification
export function main(): void {
    const { values: v } = parseArgs({
        options: {
            report: { type: 'string' },
            view: { type: 'string' },
            technique: { type: 'string' },
            inputs: { type: 'string' },
            'inputs-base': { type: 'string' },
            'allow-revision-mismatch': { type: 'boolean' },
            'all-folders': { type: 'boolean' },
            mode: { type: 'string' },
            out: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (v.help) {
        console.log(HELP);
        return;
    }
    if (!v.report) throw new Error('--report is required.');
    const mode = parseMode(v.mode);
    const { data } = readReviewReport(v.report);
    const allowRevisionMismatch = Boolean(v['allow-revision-mismatch']);
    const loadedInputs = v.inputs
        ? loadInputsFromManifest(v.inputs, buildReportCaptureContext(data, allowRevisionMismatch, 'head'))
        : undefined;
    if (loadedInputs) {
        assertLoadedConnectorsAccepted(loadedInputs.results, SOFT_FAIL_MEASURED_CONNECTORS);
        warnAcceptedHistories(loadedInputs);
    }
    if (v['inputs-base'] && !loadedInputs?.runtime?.facts) {
        throw new Error('--inputs-base requires --inputs with runtime data.');
    }
    const baseManifest = v['inputs-base'];
    if (loadedInputs?.runtime && v.inputs) {
        let warnedBaseHistory = false;
        attachRuntime(data, {
            head: loadedInputs.runtime,
            headManifestDir: path.dirname(path.resolve(v.inputs)),
            allowRevisionMismatch,
            ...(baseManifest
                ? {
                      base: {
                          manifestPath: baseManifest,
                          manifestDir: path.dirname(path.resolve(baseManifest)),
                          read: (context) => {
                              const loaded = loadInputsFromManifest(baseManifest, context);
                              if (!warnedBaseHistory) {
                                  assertLoadedConnectorsAccepted(loaded.results, SOFT_FAIL_MEASURED_CONNECTORS);
                                  warnAcceptedHistories(loaded);
                                  warnedBaseHistory = true;
                              }
                              return loaded;
                          },
                      },
                  }
                : {}),
        });
    }
    const input: ViewBuildInput = {
        report: data,
        coverage: loadedInputs?.coverage ?? data.coverage,
        runtime: data.runtime,
        runtimeDelta: data.runtimeDelta,
        allowRevisionMismatch,
        allFolders: Boolean(v['all-folders']),
    };

    if (!v.view) {
        if (v.technique) throw new Error('--technique requires --view.');
        for (const viewId of Object.keys(PICTURE_REGISTRY)) {
            const entry = PICTURE_REGISTRY[viewId]!;
            const techLabel = entry.defaultTechnique ?? 'text';
            if (!isViewAvailable(viewId, data)) {
                console.log(`${viewId}\t${techLabel}\t0B\tunavailable`);
                continue;
            }
            const { text } = buildViewArtifacts(viewId, input);
            const textBytes = Buffer.byteLength(text, 'utf8');
            const hasPicture = Object.keys(entry.techniques).length > 0;
            const chosen = decidePictureMode(text, mode, hasPicture);
            console.log(`${viewId}\t${techLabel}\t${textBytes}B\t${chosen}`);
        }
        return;
    }

    if (!(v.view in PICTURE_REGISTRY)) {
        throw new Error(`Unknown --view ${v.view}; available: ${Object.keys(PICTURE_REGISTRY).join(', ')}`);
    }
    if (!v.out) throw new Error('--out is required when --view is specified.');
    if (fs.existsSync(v.out) && fs.readdirSync(v.out).length > 0) {
        throw new Error(`Output directory already exists and is not empty: ${v.out}`);
    }

    const viewId = v.view;
    const entry = PICTURE_REGISTRY[viewId]!;
    const hasPicture = Object.keys(entry.techniques).length > 0;
    const technique = v.technique ?? entry.defaultTechnique;
    if (!hasPicture && (v.technique || mode === 'picture')) {
        throw new Error(`View ${viewId} has no picture renderer (text and cards only)`);
    }
    if (technique && !entry.techniques[technique]) {
        throw new Error(
            `Unknown --technique ${technique} for ${viewId}; available: ${Object.keys(entry.techniques).join(', ')}`,
        );
    }

    const built = buildViewArtifacts(viewId, input);
    const textBytes = Buffer.byteLength(built.text, 'utf8');
    const chosen = decidePictureMode(built.text, mode, hasPicture);
    fs.mkdirSync(v.out, { recursive: true });

    if (chosen === 'text') {
        built.verify();
        const outTxt = path.join(v.out, 'overview.txt');
        const withCards = !hasPicture && entry.hasCards !== false;
        if (withCards) checkCardPaths(v.out, built.cards);
        fs.writeFileSync(outTxt, built.text, 'utf8');
        if (withCards) {
            writeCardBundle(v.out, built.cards);
        }
        console.log(`${viewId}\t${technique ?? 'text'}\ttext\t${textBytes}B\t${outTxt}`);
        return;
    }

    const render = renderViewPicture(viewId, built.facts, technique);
    const png = renderSvgToPng(render.svg);
    const pngSize = readPngDimensions(png);
    built.verify(render, pngSize);
    checkCardPaths(v.out, built.cards);
    const outPng = path.join(v.out, 'overview.png');
    fs.writeFileSync(outPng, png);
    writeCardBundle(v.out, built.cards);
    console.log(`${viewId}\t${technique ?? 'text'}\tpicture\t${textBytes}B\t${outPng}`);
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}

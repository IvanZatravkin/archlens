#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertOutsideRepo } from './grade.mjs';

export const READER_AGENT_MD = `---
name: reader
description: Isolated read-only evaluation reader with file-reading access only.
mainAgent: true
subagent: false
tools: [read_file]
---
You are an isolated evaluation reader. Use only \`read_file\` on the files inside this workspace. Do not guess values not present in the files.
`;

function copySafeCards(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
        if (/key/i.test(e.name)) throw new Error(`Refusing key-like entry in cards: ${e.name}`);
        const s = path.join(src, e.name),
            d = path.join(dst, e.name);
        if (e.isDirectory()) copySafeCards(s, d);
        else if (e.isFile()) fs.copyFileSync(s, d);
    }
}

function writeCell(outDir, name, qFile, matFile, matDest, cardsDir) {
    const dir = path.join(outDir, name);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, '.agents', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'agents', 'reader.md'), READER_AGENT_MD);
    fs.copyFileSync(qFile, path.join(dir, 'questions.md'));
    if (matFile && matDest) fs.copyFileSync(matFile, path.join(dir, matDest));
    if (cardsDir && fs.existsSync(cardsDir)) copySafeCards(cardsDir, path.join(dir, 'cards'));
    return dir;
}

function resolveCardsDir(matDir, roundDir, view) {
    const candidates = [
        path.join(matDir, `${view}-cards`, 'cards'),
        path.join(matDir, `${view}-cards`),
        path.join(roundDir, 'cards'),
    ];
    return candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isDirectory()) ?? null;
}

function discoverArms(roundDir, matDir, view) {
    const arms = [];
    const pfx = view ? `${view}-` : '';
    const vCards = resolveCardsDir(matDir, roundDir, view);
    if (!fs.existsSync(matDir)) return arms;
    const entries = fs.readdirSync(matDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));

    for (const e of entries) {
        if (pfx && !e.name.startsWith(pfx)) continue;
        const rest = pfx ? e.name.slice(pfx.length) : e.name;
        const full = path.join(matDir, e.name);
        if (e.isDirectory() && !e.name.endsWith('-cards')) {
            const png = path.join(full, 'material.png');
            const txt = path.join(full, 'material.txt');
            const cDir = fs.existsSync(path.join(full, 'cards'))
                ? path.join(full, 'cards')
                : rest.endsWith('Q')
                  ? vCards
                  : null;
            if (fs.existsSync(png)) arms.push({ arm: rest, file: png, dest: 'material.png', cardsDir: cDir });
            else if (fs.existsSync(txt)) arms.push({ arm: rest, file: txt, dest: 'material.txt', cardsDir: cDir });
        } else if (e.isFile() && rest.endsWith('.png')) {
            const tag = rest.slice(0, -4) === 'material' ? 'P' : rest.slice(0, -4);
            const arm = vCards && !tag.endsWith('Q') ? `${tag}Q` : tag;
            if (!arms.some((a) => a.arm === arm)) {
                arms.push({ arm, file: full, dest: 'material.png', cardsDir: vCards });
            }
        } else if (e.isFile() && rest.endsWith('.txt') && rest !== 'verify.txt') {
            const stem = rest.slice(0, -4);
            if (stem === 'raw' || stem === 'material') continue;
            if (!arms.some((a) => a.arm === stem)) {
                arms.push({ arm: stem, file: full, dest: 'material.txt', cardsDir: null });
            }
        }
    }
    const raw = [path.join(matDir, `${pfx}raw.txt`), !pfx && path.join(matDir, 'material.txt')].find(
        (p) => p && fs.existsSync(p),
    );
    if (raw) {
        if (!arms.some((a) => a.arm === 'R')) arms.push({ arm: 'R', file: raw, dest: 'material.txt', cardsDir: null });
        if (vCards && !arms.some((a) => a.arm === 'RQ')) {
            arms.push({ arm: 'RQ', file: raw, dest: 'material.txt', cardsDir: vCards });
        }
    }
    return arms;
}

export function discoverTextArms(roundDir, view = '') {
    const resolvedRound = path.resolve(roundDir);
    const matDir = fs.existsSync(path.join(resolvedRound, 'materials'))
        ? path.join(resolvedRound, 'materials')
        : resolvedRound;
    return discoverArms(resolvedRound, matDir, view).filter((arm) => arm.file.endsWith('.txt'));
}

export function resolveQuestionSpecs(resolvedRound, views) {
    const qDir = path.join(resolvedRound, 'questions');
    const specs =
        fs.existsSync(qDir) && fs.statSync(qDir).isDirectory()
            ? fs
                  .readdirSync(qDir)
                  .filter((f) => f.endsWith('.md'))
                  .sort()
                  .map((f) => ({
                      view: f.startsWith('questions-') ? f.slice(10, -3) : f.slice(0, -3),
                      qFile: path.join(qDir, f),
                  }))
            : fs.existsSync(path.join(resolvedRound, 'questions.md'))
              ? [{ view: views?.[0] ?? '', qFile: path.join(resolvedRound, 'questions.md') }]
              : [];
    return (views?.length ? specs.filter((s) => views.includes(s.view)) : specs).map((spec) => ({
        ...spec,
        materialView: spec.view && spec.view !== 'default' ? spec.view : '',
    }));
}

export function discoverCellViews(roundDir, views) {
    return resolveQuestionSpecs(path.resolve(roundDir), views).map((spec) => spec.view || 'default');
}

export function buildCells({ roundDir, outDir, reps, views }) {
    const resolvedRound = path.resolve(roundDir);
    const targetOut = outDir
        ? assertOutsideRepo(outDir, 'cells output directory')
        : fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-eval-cells-'));
    fs.mkdirSync(targetOut, { recursive: true });
    const matDir = fs.existsSync(path.join(resolvedRound, 'materials'))
        ? path.join(resolvedRound, 'materials')
        : resolvedRound;
    const specs = resolveQuestionSpecs(resolvedRound, views);
    const availableViews = discoverCellViews(resolvedRound, views);
    const missingViews = (views ?? []).filter((view) => !availableViews.includes(view));
    if (missingViews.length) throw new Error(`No question file for view(s): ${missingViews.join(', ')}`);
    if (!specs.length) throw new Error(`No question file found in ${resolvedRound}`);

    const cells = [];
    for (const s of specs) {
        const arms = discoverArms(resolvedRound, matDir, s.materialView);
        if (!arms.length) throw new Error(`No arm materials found for "${s.view || 'default'}" in ${resolvedRound}`);
        const pfx = s.materialView ? `${s.materialView}-` : '';
        const nReps = reps ?? 1;
        for (let r = 1; r <= nReps; r++) {
            for (const a of arms) {
                const name = reps !== undefined ? `${pfx}${a.arm}-r${r}` : `${pfx}${a.arm}`;
                const dir = writeCell(targetOut, name, s.qFile, a.file, a.dest, a.cardsDir);
                cells.push({
                    name,
                    view: s.view || 'default',
                    arm: a.arm,
                    replicate: r,
                    dir,
                    material: a.dest,
                    hasCards: Boolean(a.cardsDir),
                });
            }
        }
        const emptyName = reps !== undefined ? `${pfx}empty-r1` : `${pfx}empty`;
        const emptyDir = writeCell(targetOut, emptyName, s.qFile, null, null, null);
        cells.push({
            name: emptyName,
            view: s.view || 'default',
            arm: 'empty',
            replicate: 1,
            dir: emptyDir,
            material: null,
            hasCards: false,
        });
    }
    return { outDir: targetOut, cells };
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            round: { type: 'string' },
            out: { type: 'string' },
            reps: { type: 'string' },
            views: { type: 'string' },
        },
    });
    const res = buildCells({
        roundDir: values.round,
        outDir: values.out,
        reps: values.reps !== undefined ? Number.parseInt(values.reps, 10) : undefined,
        views: values.views?.split(',').filter(Boolean),
    });
    console.log(`Built ${res.cells.length} isolated cells in ${res.outDir}`);
}

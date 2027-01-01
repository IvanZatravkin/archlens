// @feature authored-module-diagrams

import type { MermaidBlock, MermaidBox } from './model';

const shapes: [string, string][] = [
    ['[[', ']]'],
    ['[(', ')]'],
    ['([', '])'],
    ['((', '))'],
    ['{{', '}}'],
    ['[', ']'],
    ['(', ')'],
    ['{', '}'],
];
const plainArrow = /\s*-->\s*(?:\|([^|]*)\|\s*)?/y;
const textArrow = /\s*--\s+([^-].*?)\s+-->\s*/y;
const header = /^(?:graph|flowchart)(?:\s+(TD|TB|BT|RL|LR))?\s*;?$/;

function node(text: string, at: number): { id: string; label?: string; end: number } | undefined {
    const id = /[\w./]+/y;
    id.lastIndex = at;
    const match = id.exec(text);
    if (!match) return;
    let end = id.lastIndex;
    const shape = shapes.find(([open]) => text.startsWith(open, end));
    if (!shape) return { id: match[0], end };
    const [open, close] = shape;
    let start = end + open.length,
        stop: number;
    if (text[start] === '"') {
        const quote = text.indexOf('"', start + 1);
        if (quote < 0 || !text.startsWith(close, quote + 1)) return;
        stop = quote + 1;
        end = stop + close.length;
        start++;
        stop--;
    } else {
        stop = text.indexOf(close, start);
        if (stop < 0) return;
        end = stop + close.length;
    }
    return { id: match[0], label: text.slice(start, stop).trim(), end };
}

/** One statement: a node, or a chain of nodes joined by `-->` arrows with optional labels. */
function statement(text: string) {
    const nodes: { id: string; label?: string }[] = [],
        labels: (string | undefined)[] = [];
    let at = 0;
    for (;;) {
        const n = node(text, at);
        if (!n) return;
        nodes.push(n);
        at = n.end;
        if (at === text.length) return { nodes, labels };
        let arrow: RegExpExecArray | null = null;
        for (const form of [plainArrow, textArrow]) {
            form.lastIndex = at;
            arrow = form.exec(text);
            if (arrow) {
                at = form.lastIndex;
                break;
            }
        }
        if (!arrow) return;
        labels.push(arrow[1]?.trim() || undefined);
    }
}

// @topic mermaid-diagram-checking
/**
 * A bounded reader for the flowchart subset: ids of word characters, `.` and `/`, `id[label]` and the other bracket shapes, `-->`,
 * `-->|label|` and `-- label -->`. Any other line is returned as not read rather than guessed.
 */
export function readMermaid(markdown: string): MermaidBlock[] {
    const lines = markdown.split(/\r?\n/),
        blocks: MermaidBlock[] = [];
    for (let i = 0; i < lines.length; i++) {
        const opening = /^\s*(`{3,}|~{3,})(.*)$/.exec(lines[i]!);
        if (!opening) continue;
        const marker = opening[1]![0]!,
            length = opening[1]!.length,
            info = opening[2]!.trim();
        if (marker === '`' && info.includes('`')) continue;
        const close = new RegExp(`^\\s*${marker === '`' ? '`' : '~'}{${length},}\\s*$`);
        if (info !== 'mermaid') {
            while (++i < lines.length && !close.test(lines[i]!)) continue;
            continue;
        }
        const block: MermaidBlock = { line: i + 1, boxes: [], arrows: [], notRead: [] };
        blocks.push(block);
        const boxes = new Map<string, MermaidBox>();
        let started = false;
        for (i++; i < lines.length && !close.test(lines[i]!); i++) {
            const text = lines[i]!.trim().replace(/;$/, ''),
                line = i + 1;
            if (!text || text.startsWith('%%')) continue;
            if (!started) {
                started = true;
                const h = header.exec(text);
                if (!h) {
                    while (++i < lines.length && !close.test(lines[i]!)) continue;
                    break;
                }
                block.direction = h[1] ?? 'TB';
                continue;
            }
            const parsed = text === 'end' ? undefined : statement(text);
            if (!parsed) {
                block.notRead.push({ line, text });
                continue;
            }
            for (const n of parsed.nodes) {
                const box = boxes.get(n.id);
                if (!box) boxes.set(n.id, { id: n.id, label: n.label ?? n.id, line });
                else if (n.label && box.label === box.id) box.label = n.label;
            }
            parsed.labels.forEach((label, k) =>
                block.arrows.push({ from: parsed.nodes[k]!.id, to: parsed.nodes[k + 1]!.id, label, line }),
            );
        }
        block.boxes = [...boxes.values()];
    }
    return blocks;
}

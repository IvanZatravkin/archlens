// @feature authored-module-diagrams

import type { EdgeKind } from '../core/model';

// @topic mermaid-diagram-checking
/** Generated copies whose file name encodes their source path; a trusted premise, never read from the target. */
export interface WorkerCopyPremise {
    /** Directory directly holding the copies, e.g. `src/workerCore/generated`. */
    directory: string;
    /** Directory the encoded name is relative to, e.g. `src`. */
    sourceRoot: string;
    /** Character that stands for `/` in a copy's name. */
    separator: string;
    /** Name endings removed before decoding, e.g. `.schema`. */
    suffixes?: string[];
}
// @topic mermaid-diagram-checking
export interface DiagramConfig {
    /** Patterns locating links files in the capture. */
    links?: string[];
    workerCopies?: WorkerCopyPremise[];
    /** Targets every box uses; folded into one summary instead of box pairs. */
    helperFolds?: { packages?: string[]; files?: string[] };
}
// @topic mermaid-diagram-checking
export interface LinksSource {
    path: string;
    text: string;
    /** `local` is a reviewer-supplied file outside the capture. */
    origin: 'capture' | 'local';
}
// @topic mermaid-diagram-checking
export type ArrowKind = 'uses' | 'types' | 'extends' | 'creates' | 'message' | 'purpose';
// @topic mermaid-diagram-checking
export interface MermaidBox {
    id: string;
    label: string;
    line: number;
}
// @topic mermaid-diagram-checking
export interface MermaidArrow {
    from: string;
    to: string;
    label?: string;
    line: number;
}
// @topic mermaid-diagram-checking
export interface NotRead {
    line: number;
    text: string;
}
// @topic mermaid-diagram-checking
export interface MermaidBlock {
    /** Document line of the opening fence. */
    line: number;
    /** Undefined when the block is not a `graph`/`flowchart` diagram. */
    direction?: string;
    boxes: MermaidBox[];
    arrows: MermaidArrow[];
    notRead: NotRead[];
}
// @topic mermaid-diagram-checking
export interface BoxClaim {
    id: string;
    files: string[];
    symbols: string[];
    packages: string[];
    note?: string;
}
// @topic mermaid-diagram-checking
export interface ArrowClaim {
    from: string;
    to: string;
    kind: ArrowKind;
    purpose?: string;
}
// @topic mermaid-diagram-checking
export interface LinksFile {
    diagram?: string;
    /** 1-based index among the document's Mermaid blocks. */
    block?: number;
    scope: string[];
    boxes: BoxClaim[];
    arrows: ArrowClaim[];
    problems: string[];
}
// @topic mermaid-diagram-checking
export interface Site {
    file: string;
    line: number;
}
// @topic mermaid-diagram-checking
export interface ResolvedBox {
    id: string;
    label: string;
    kind: 'files' | 'declarations' | 'package' | 'concept' | 'unlinked';
    patterns: string[];
    packages: string[];
    note?: string;
    /** Production code files the box covers. */
    files: string[];
    tests: number;
    generated: number;
    symbols: { name: string; status: 'found' | 'missing' | 'ambiguous'; site?: Site }[];
    /** Declarations other boxes use most. */
    top: { name: string; file: string; incoming: number }[];
    unresolvedCalls: number;
}
// @topic mermaid-diagram-checking
export interface LinkCount {
    edges: number;
    sites: number;
    kinds: EdgeKind[];
    /** Edges whose target is a generated copy counted toward its source file's box. */
    viaCopies: number;
    samples: Site[];
}
// @topic mermaid-diagram-checking
export interface ArrowCheck extends LinkCount {
    from: string;
    to: string;
    label?: string;
    line: number;
    kind: ArrowKind;
    /** False when the links file states no kind and the arrow is checked as `uses`. */
    stated: boolean;
    purpose?: string;
    status: 'backed' | 'no-edge' | 'not-checkable';
    /** Inheritance direction found for `extends`: `drawn` means `from` extends `to`. */
    codeDirection?: 'drawn' | 'reverse';
    opposite?: { edges: number; kinds: EdgeKind[] };
    reason?: string;
}
// @topic mermaid-diagram-checking
export interface OmittedLink extends LinkCount {
    from: string;
    to: string;
    typeOnly: boolean;
    /** `to` reaches `from` through drawn arrows. */
    childToParent: boolean;
    folded: boolean;
}
// @topic mermaid-diagram-checking
export interface ResolvedDiagram {
    id: string;
    links: { path: string; origin: LinksSource['origin']; hash: string };
    doc?: { path: string; block: number; line: number; direction: string };
    scope: { patterns: string[]; files: number; uncovered: string[] };
    boxes: ResolvedBox[];
    arrows: ArrowCheck[];
    omitted: OmittedLink[];
    /** Code files matched by several boxes; assigned to none. */
    overlaps: { file: string; boxes: string[] }[];
    /** Edges from boxes into helper folds and unmapped generated copies. */
    helpers: { target: string; edges: number }[];
    notRead: NotRead[];
    problems: string[];
}
// @topic mermaid-diagram-checking
export interface WorkerCopyResult extends WorkerCopyPremise {
    mapped: number;
    /** Copies decoding to no captured source file, or to several. */
    unmapped: { file: string; candidates: string[] }[];
}
// @topic mermaid-diagram-checking
export interface DiagramsData {
    schemaVersion: 1;
    label: string;
    revision?: string;
    matcher: string;
    premises: { workerCopies: WorkerCopyResult[]; helperFolds: { packages: string[]; files: string[] } };
    diagrams: ResolvedDiagram[];
}

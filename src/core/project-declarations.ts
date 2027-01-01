// @feature local-source-review

import path from 'node:path';
import type { DeclRef, DeclarationEvidence, TypeScriptEvidence } from 'arch-engine/querying';
import type { Snapshot as EngineSnapshot } from 'arch-engine/snapshot';
import type { Config, FileInfo, SourceNode } from './model';
import { defaultGenerated, defaultTests, hash, matches, stable } from './util';

export type DeclarationIdOf = (ref: DeclRef) => string;

export interface DeclarationProjection {
    readonly nodes: SourceNode[];
    readonly files: FileInfo[];
}

/** Map an occurrence reference (with byte offset) to its stable logical ArchLens node ID. */
export const idOf: DeclarationIdOf = (ref: DeclRef): string => `${ref.file}#${ref.kind}:${ref.qualifiedName}`;

// @topic ts-compiler-adapter
/** Project canonical engine declaration and module evidence into ArchLens logical nodes and file summaries. */
export function projectDeclarations(
    facts: TypeScriptEvidence,
    snapshot: Pick<EngineSnapshot, 'files'>,
    resolveId: DeclarationIdOf = idOf,
    config: Pick<Config, 'tests' | 'generated'> = {},
): DeclarationProjection {
    const tests = config.tests ?? defaultTests;
    const generated = config.generated ?? defaultGenerated;
    const nodes = new Map<string, SourceNode>();

    for (const module of facts.modules) {
        const fileId = `${module.file}#file`;
        if (!nodes.has(fileId)) {
            nodes.set(fileId, {
                id: fileId,
                file: module.file,
                name: path.posix.basename(module.file),
                qualifiedName: module.file,
                kind: 'file',
                location: {
                    file: module.file,
                    line: 1,
                    endLine: module.lines,
                    column: 1,
                },
                fingerprint: module.semanticFingerprint,
                signature: '',
                exported: false,
                test: matches(module.file, tests),
                generated: matches(module.file, generated),
            });
        }
    }

    for (const declaration of facts.declarations) {
        const node = projectDeclaration(
            declaration,
            resolveId,
            tests,
            generated,
            nodes.has(`${declaration.ref.file}#file`),
        );
        const previous = nodes.get(node.id);
        if (previous) {
            previous.signature += `\n${node.signature}`;
            (previous.signatureEvidence ??= []).push(...(node.signatureEvidence ?? []));
            previous.fingerprint = hash(previous.fingerprint + node.fingerprint);
            previous.location = {
                ...previous.location,
                endLine: node.location.endLine,
                endColumn: node.location.endColumn,
                end: node.location.end,
            };
            if (node.component) previous.component = true;
            if (node.callable) previous.callable = true;
            if (node.typeOnly) previous.typeOnly = true;
        } else {
            nodes.set(node.id, node);
        }
    }

    const files = facts.modules.map((module): FileInfo => {
        const text = snapshot.files[module.file];
        if (text === undefined) {
            throw new Error(`Missing captured source text for module: ${module.file}`);
        }
        const exports: Record<string, string | null> = {};
        for (const item of module.exports) {
            if (item.target) {
                const targetNode = nodes.get(resolveId(item.target));
                if (targetNode) targetNode.exported = true;
            }
            if (!Object.hasOwn(exports, item.name)) {
                Object.defineProperty(exports, item.name, {
                    value: item.signature,
                    enumerable: true,
                    writable: true,
                    configurable: true,
                });
            } else {
                const current = exports[item.name] ?? null;
                exports[item.name] =
                    current === null || item.signature === null ? null : `${current}\n${item.signature}`;
            }
        }
        return {
            path: module.file,
            hash: hash(text),
            semanticHash: module.semanticFingerprint,
            lines: module.lines,
            exports,
            test: matches(module.file, tests),
            generated: matches(module.file, generated),
        };
    });

    return {
        nodes: stable([...nodes.values()], (node) => node.id),
        files: stable(files, (file) => file.path),
    };
}

function projectDeclaration(
    declaration: DeclarationEvidence,
    resolveId: DeclarationIdOf,
    tests: string[],
    generated: string[],
    hasFileNode: boolean,
): SourceNode {
    const { ref, location } = declaration;
    const ownerId = declaration.owner ? resolveId(declaration.owner) : hasFileNode ? `${ref.file}#file` : undefined;
    return {
        id: resolveId(ref),
        file: ref.file,
        name: ref.name,
        qualifiedName: ref.qualifiedName,
        kind: ref.kind,
        location: { ...location },
        fingerprint: declaration.fingerprint,
        signature: declaration.signature,
        signatureEvidence: declaration.signatureEvidence.map((item) => ({
            ...item,
            location: { ...item.location },
        })),
        exported: false,
        test: matches(ref.file, tests),
        generated: matches(ref.file, generated),
        ...(ownerId ? { ownerId } : {}),
        ...(declaration.component ? { component: true } : {}),
        ...(declaration.callable ? { callable: true } : {}),
        ...(declaration.typeOnly ? { typeOnly: true } : {}),
    };
}

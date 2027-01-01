// @feature rust-and-wgsl-analysis

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createNagaOnlyWgslParser, type WgslParser } from 'arch-engine/wgsl';
import { rustParserWasmPath } from 'arch-engine/rust';

const req = createRequire(__filename);
let wgslPromise: Promise<{ readonly parser: WgslParser; readonly parserKey: string }> | undefined;
let rustParserKeyMemo: string | undefined;

// @topic wgsl-shader-analysis
/** Loads the bundled Naga IR WGSL parser from `arch-engine/wgsl` and computes its byte-hashed cache key. */
export async function getWgslParser(): Promise<{ readonly parser: WgslParser; readonly parserKey: string }> {
    if (!wgslPromise) {
        wgslPromise = (async () => {
            const wgslEntry = req.resolve('arch-engine/wgsl');
            const wasmPath = path.join(path.dirname(wgslEntry), 'naga_bridge.wasm');
            const wasm = fs.readFileSync(wasmPath);
            const parserKey = `naga-ir-30.0.2:${createHash('sha256').update(wasm).digest('hex')}`;
            return { parser: createNagaOnlyWgslParser(wasm, parserKey), parserKey };
        })();
    }
    return wgslPromise;
}

// @topic syntax-tree-extraction
/** Computes the byte-hashed cache key for the Rust parser asset shipped by `arch-engine`. */
export function getRustParserKey(): string {
    if (!rustParserKeyMemo) {
        const wasmPath = rustParserWasmPath();
        const wasm = fs.readFileSync(wasmPath);
        rustParserKeyMemo = `tree-sitter-rust:${createHash('sha256').update(wasm).digest('hex')}`;
    }
    return rustParserKeyMemo;
}

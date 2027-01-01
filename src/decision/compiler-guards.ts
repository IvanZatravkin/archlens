// @feature decision-and-execution-analysis

import type { NativeCompilerNode, QuerySession } from '../core/engine-contract';
import type { Location } from '../core/model';
import type { Expression, Gate, GuardRef } from './model';

export type GuardArm = 'true' | 'false';
export type GuardCompiler = QuerySession['ast'];
export type GuardNode = NativeCompilerNode;

export const MAX_DECISION_GATES = 120;
export const GATE_LIMIT_MESSAGE = 'Gate limit reached (120); source contains additional control structures.';

// @topic decision-gate-extraction
/** A branch reference records the gate and arm without inferring truth from syntax. */
export function branchGuard(gate: Pick<Gate, 'id'>, arm: GuardArm): GuardRef {
    return { id: gate.id, arm, origin: 'branch' };
}

// @topic decision-gate-extraction
/** Continuation provenance distinguishes post-exit control flow from branch membership. */
export function continuationGuard(gate: Pick<Gate, 'id'>, arm: GuardArm): GuardRef {
    return { id: gate.id, arm, origin: 'continuation' };
}

// @topic decision-gate-extraction
/** Add a continuation constraint only when exactly one arm exits the enclosing block. */
export function continuationAfterIf(
    gates: readonly Gate[],
    gateStart: number,
    thenExits: boolean,
    elseExits: boolean,
    parents: readonly GuardRef[],
): GuardRef[] | undefined {
    const gate = gates[gateStart];
    if (!gate || thenExits === elseExits) return;
    const continuingArm = thenExits ? 'false' : 'true';
    return [...parents, continuationGuard(gate, continuingArm)];
}

// @topic decision-gate-extraction
/** Preserve nested branch ancestry while adding the selected arm. */
export function branchPath(parents: readonly GuardRef[], gate: Pick<Gate, 'id'>, arm: GuardArm): GuardRef[] {
    return [...parents, branchGuard(gate, arm)];
}

// @topic decision-gate-extraction
/** A statement following two exiting arms has no normal continuation to inspect. */
export function bothArmsExit(thenExits: boolean, elseExits: boolean): boolean {
    return thenExits && elseExits;
}

// @topic decision-gate-extraction
/** Retain only guard references pointing to gates kept within the per-function cap. */
export function retainedGuards(gates: readonly Pick<Gate, 'id'>[], guards: readonly GuardRef[]): GuardRef[] {
    const known = new Set(gates.map((gate) => gate.id));
    return guards.filter((guard) => known.has(guard.id));
}

// @topic decision-gate-extraction
/** Determine whether a statement unconditionally exits its enclosing block. */
export function statementExits(compiler: GuardCompiler, statement: GuardNode): boolean {
    if (compiler.isReturnStatement(statement) || compiler.isThrowStatement(statement)) return true;
    if (compiler.isBlock(statement)) return statement.statements.some((inner) => statementExits(compiler, inner));
    return (
        compiler.isIfStatement(statement) &&
        !!statement.elseStatement &&
        statementExits(compiler, statement.thenStatement) &&
        statementExits(compiler, statement.elseStatement)
    );
}

// @topic decision-gate-extraction
/** Allocate and record a decision gate with copied branch ancestry and region tags. */
export function compilerGate(
    gates: Gate[],
    kind: Gate['kind'],
    purpose: Gate['purpose'],
    condition: Expression,
    location: Location,
    parents: readonly GuardRef[],
    region: readonly string[],
    statement?: Location,
    limits?: undefined,
    lexicalRegionId?: string,
): Gate;
export function compilerGate(
    gates: Gate[],
    kind: Gate['kind'],
    purpose: Gate['purpose'],
    condition: Expression,
    location: Location,
    parents: readonly GuardRef[],
    region: readonly string[],
    statement: Location | undefined,
    limits: Set<string>,
    lexicalRegionId?: string,
): Gate | undefined;
export function compilerGate(
    gates: Gate[],
    kind: Gate['kind'],
    purpose: Gate['purpose'],
    condition: Expression,
    location: Location,
    parents: readonly GuardRef[],
    region: readonly string[],
    statement?: Location,
    limits?: Set<string>,
    lexicalRegionId?: string,
): Gate | undefined {
    if (limits && gates.length >= MAX_DECISION_GATES) {
        limits.add(GATE_LIMIT_MESSAGE);
        return undefined;
    }
    const gate: Gate = {
        id: `g${gates.length}`,
        kind,
        purpose,
        condition,
        location,
        ...(statement !== undefined ? { statement } : {}),
        parents: [...parents],
        region: [...region],
        ...(lexicalRegionId !== undefined ? { lexicalRegionId } : {}),
    };
    gates.push(gate);
    return gate;
}

import type { TypeScriptCollection } from 'arch-engine/querying';
import type { Location } from '../core/model';
import type { Expression, Gate, GuardRef } from './model';

export type GuardArm = 'true' | 'false';
export type GuardCompiler = NonNullable<TypeScriptCollection['compiler']>;
export type GuardNode = Parameters<TypeScriptCollection['positionOf']>[0];

export const MAX_DECISION_GATES = 120;
export const GATE_LIMIT_MESSAGE = 'Gate limit reached (120); source contains additional control structures.';

/** A branch reference records the gate and arm without inferring truth from syntax. */
export function branchGuard(gate: Pick<Gate, 'id'>, arm: GuardArm): GuardRef {
    return { id: gate.id, arm, origin: 'branch' };
}

/** Continuation provenance distinguishes post-exit control flow from branch membership. */
export function continuationGuard(gate: Pick<Gate, 'id'>, arm: GuardArm): GuardRef {
    return { id: gate.id, arm, origin: 'continuation' };
}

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

/** Preserve nested branch ancestry while adding the selected arm. */
export function branchPath(parents: readonly GuardRef[], gate: Pick<Gate, 'id'>, arm: GuardArm): GuardRef[] {
    return [...parents, branchGuard(gate, arm)];
}

/** A statement following two exiting arms has no normal continuation to inspect. */
export function bothArmsExit(thenExits: boolean, elseExits: boolean): boolean {
    return thenExits && elseExits;
}

/** Retain only guard references pointing to gates kept within the per-function cap. */
export function retainedGuards(gates: readonly Pick<Gate, 'id'>[], guards: readonly GuardRef[]): GuardRef[] {
    const known = new Set(gates.map((gate) => gate.id));
    return guards.filter((guard) => known.has(guard.id));
}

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

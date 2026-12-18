export type PhaseCallback = (phase: string, stage: 'start' | 'end', ms?: number) => void;

export function createPhaseReporter(showTimings: boolean): { onPhase: PhaseCallback; printTimings: () => void } {
    const timings: { phase: string; ms: number }[] = [];
    return {
        onPhase(phase, stage, ms) {
            console.error(`${phase}: ${stage}`);
            if (stage === 'end' && ms !== undefined) timings.push({ phase, ms });
        },
        printTimings() {
            if (!showTimings) return;
            console.error('Phase timings (phase, ms):');
            for (const { phase, ms } of timings) console.error(`${phase}\t${Math.round(ms)}`);
            console.error(`Peak RSS: ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
        },
    };
}

export function measurePhase<T>(onPhase: PhaseCallback, phase: string, work: () => T): T {
    const started = performance.now();
    onPhase(phase, 'start');
    try {
        return work();
    } finally {
        onPhase(phase, 'end', performance.now() - started);
    }
}

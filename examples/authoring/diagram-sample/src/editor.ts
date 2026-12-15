import { formatFrame } from './core';
import type { Frame } from './contracts';

export function exportFrame(frame: Frame): string {
    return formatFrame(frame);
}

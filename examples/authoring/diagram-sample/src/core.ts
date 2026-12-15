import type { Frame } from './contracts';

export function formatFrame(frame: Frame): string {
    return `${frame.id}`;
}

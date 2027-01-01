// @feature workspace-review-viewer

// @topic viewer-dom-inspection
/** Bounded, in-session review history. Breadcrumbs are deliberately not stored here. */
export interface Visit<T> {
    id: number;
    value: T;
    label: string;
}
// @topic viewer-dom-inspection
export class Journal<T> {
    private visits: Visit<T>[] = [];
    private cursor = -1;
    private sequence = 0;
    constructor(readonly capacity = 48) {
        if (!Number.isInteger(capacity) || capacity < 2) throw new Error('History capacity must be at least two');
    }
    get current(): Visit<T> {
        const v = this.visits[this.cursor];
        if (!v) throw new Error('History is empty');
        return v;
    }
    get canBack(): boolean {
        return this.cursor > 0;
    }
    get canForward(): boolean {
        return this.cursor + 1 < this.visits.length;
    }
    get entries(): readonly Visit<T>[] {
        return this.visits;
    }
    get index(): number {
        return this.cursor;
    }
    push(value: T, label: string): Visit<T> {
        this.visits.splice(this.cursor + 1);
        this.visits.push({ id: ++this.sequence, value, label });
        if (this.visits.length > this.capacity) this.visits.shift();
        this.cursor = this.visits.length - 1;
        return this.current;
    }
    distance(id: number): number | undefined {
        const i = this.visits.findIndex((v) => v.id === id);
        return i < 0 ? undefined : i - this.cursor;
    }
    move(id: number): Visit<T> | undefined {
        const i = this.visits.findIndex((v) => v.id === id);
        if (i < 0) return undefined;
        this.cursor = i;
        return this.current;
    }
}

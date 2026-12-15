export interface Unit { id: string; health: number; x: number; y: number; }
export interface Frame { units: readonly Unit[]; tick: number; }

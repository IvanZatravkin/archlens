export interface Frame { paused: boolean; }
export type RenderMode = 'preview' | 'live';
export interface Presentation {
  enabled: boolean;
  speed: number;
}

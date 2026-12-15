export interface Entity {
  id: string;
  health: number;
  shield: number;
}
export interface DamageResult {
  remaining: number;
  absorbed: number;
}

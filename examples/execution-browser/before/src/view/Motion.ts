export class Motion {
  constructor(private state: {paused:boolean}) {}
  update() { return this.state.paused ? 0 : 1; }
  destroy() {}
}

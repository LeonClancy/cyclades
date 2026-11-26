import type { Command, WorkEvent, WorkState } from "../contract";

export interface MotuLink {
  command(command: Command): Promise<WorkState>;
  onEvent(listener: (event: WorkEvent, state: WorkState) => void): void;
}

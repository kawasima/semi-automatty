/** A running shell: bytes in, resize, close. What to type is the orchestrator's business. */
export interface ShellProvider {
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  disconnect(): void;
}

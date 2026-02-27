export interface ShellProvider {
  write(data: string | Buffer): void;
  sendCommand(command: string): void;
  typeCommand(command: string): void;
  resize(cols: number, rows: number): void;
  disconnect(): void;
  get isConnected(): boolean;
}

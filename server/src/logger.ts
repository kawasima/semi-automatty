import type { LogEntry } from '../../shared/types.js';

export class Logger {
  private entries: LogEntry[] = [];
  private onLog?: (entry: LogEntry) => void;

  constructor(onLog?: (entry: LogEntry) => void) {
    this.onLog = onLog;
  }

  log(level: LogEntry['level'], message: string): void {
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      message,
    };
    this.entries.push(entry);
    this.onLog?.(entry);
  }

  getEntries(): LogEntry[] {
    return [...this.entries];
  }

  exportAsText(): string {
    return this.entries
      .map((e) => `[${e.timestamp}] [${e.level.toUpperCase()}] ${e.message}`)
      .join('\n');
  }
}

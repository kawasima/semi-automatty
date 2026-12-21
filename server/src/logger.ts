import type { LogEntry } from '../../shared/types.js';

/**
 * Timestamps log entries and hands them on. It keeps nothing: SessionHub
 * keeps the messages of every session, logs among them, in memory up to its
 * limits, and nothing is written to disk.
 */
export class Logger {
  constructor(private readonly onLog?: (entry: LogEntry) => void) {}

  log(level: LogEntry['level'], message: string): void {
    this.onLog?.({ timestamp: new Date().toISOString(), level, message });
  }
}

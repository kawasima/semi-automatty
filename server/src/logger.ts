import type { LogEntry } from '../../shared/types.js';

/**
 * Timestamps log entries and hands them on. It keeps nothing: the session's
 * log lives in the browser, which shows it and offers it for download.
 */
export class Logger {
  constructor(private readonly onLog?: (entry: LogEntry) => void) {}

  log(level: LogEntry['level'], message: string): void {
    this.onLog?.({ timestamp: new Date().toISOString(), level, message });
  }
}

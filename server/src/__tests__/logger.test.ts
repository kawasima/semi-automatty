import { describe, it, expect, vi } from 'vitest';
import { Logger } from '../logger.js';

describe('Logger', () => {
  it('stores log entries', () => {
    const logger = new Logger();
    logger.log('info', 'test message');
    const entries = logger.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe('info');
    expect(entries[0].message).toBe('test message');
  });

  it('generates ISO timestamp', () => {
    const logger = new Logger();
    logger.log('info', 'test');
    const entry = logger.getEntries()[0];
    expect(() => new Date(entry.timestamp).toISOString()).not.toThrow();
  });

  it('calls onLog callback for each entry', () => {
    const onLog = vi.fn();
    const logger = new Logger(onLog);
    logger.log('warn', 'warning');
    expect(onLog).toHaveBeenCalledTimes(1);
    expect(onLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'warn', message: 'warning' }),
    );
  });

  it('supports all log levels', () => {
    const logger = new Logger();
    const levels = ['info', 'warn', 'error', 'command', 'output'] as const;
    for (const level of levels) {
      logger.log(level, `${level} message`);
    }
    const entries = logger.getEntries();
    expect(entries).toHaveLength(5);
    expect(entries.map((e) => e.level)).toEqual([...levels]);
  });

  it('returns a copy from getEntries', () => {
    const logger = new Logger();
    logger.log('info', 'first');
    const entries = logger.getEntries();
    entries.push({ timestamp: '', level: 'info', message: 'injected' });
    expect(logger.getEntries()).toHaveLength(1);
  });

  it('exports entries as formatted text', () => {
    const logger = new Logger();
    logger.log('info', 'started');
    logger.log('error', 'failed');
    const text = logger.exportAsText();
    const lines = text.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/\[.*\] \[INFO\] started/);
    expect(lines[1]).toMatch(/\[.*\] \[ERROR\] failed/);
  });

  it('returns empty string for no entries', () => {
    const logger = new Logger();
    expect(logger.exportAsText()).toBe('');
  });
});

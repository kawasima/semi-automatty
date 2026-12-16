import { describe, it, expect, vi } from 'vitest';
import { Logger } from '../logger.js';

describe('Logger', () => {
  it('passes each entry on with an ISO timestamp', () => {
    const onLog = vi.fn();
    const logger = new Logger(onLog);
    logger.log('warn', 'warning');
    expect(onLog).toHaveBeenCalledTimes(1);
    const entry = onLog.mock.calls[0][0];
    expect(entry).toMatchObject({ level: 'warn', message: 'warning' });
    expect(new Date(entry.timestamp).toISOString()).toBe(entry.timestamp);
  });

  it('works without a receiver', () => {
    expect(() => new Logger().log('info', 'dropped')).not.toThrow();
  });
});

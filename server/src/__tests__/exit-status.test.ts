import { describe, it, expect } from 'vitest';
import { ExitStatusReader, parseStatus } from '../exit-status.js';
import { STATUS_OSC } from '../shell-integration.js';

const NONCE = '0123456789abcdef0123456789abcdef';
const report = (status: number | string, nonce = NONCE) => `${STATUS_OSC};${nonce};${status}`;

describe('ExitStatusReader', () => {
  it('has nothing before the shell reports', () => {
    expect(new ExitStatusReader(NONCE).latest()).toBeNull();
  });

  it('takes the latest report', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push(report(1));
    reader.push(report(0));
    expect(reader.latest()).toBe(0);
  });

  it('ignores a report with another nonce, as a command might print one', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push(report(0, 'ffffffffffffffffffffffffffffffff'));
    reader.push(report(0, NONCE.slice(0, -1)));
    expect(reader.latest()).toBeNull();
  });

  it('ignores another OSC', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push('133;D;0');
    reader.push('0;title');
    expect(reader.latest()).toBeNull();
  });

  it('forgets what was reported on reset', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push(report(0));
    reader.reset();
    expect(reader.latest()).toBeNull();
  });
});

describe('parseStatus', () => {
  it('reads every value of a 32-bit int, as zsh can return', () => {
    for (const n of [0, 1, 255, 256, 1000, -1, 2 ** 31 - 1, -(2 ** 31)]) expect(parseStatus(String(n))).toBe(n);
  });

  it('reads nothing else', () => {
    for (const t of ['', '-', '1.0', ' 1', '1 ', '+1', '0x1', String(2 ** 31), String(-(2 ** 31) - 1), '12345678901']) {
      expect(parseStatus(t)).toBeNull();
    }
  });
});

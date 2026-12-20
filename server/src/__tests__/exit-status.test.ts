import { describe, it, expect } from 'vitest';
import { ExitStatusReader } from '../exit-status.js';
import { STATUS_OSC } from '../shell-integration.js';

const NONCE = '0123456789abcdef0123456789abcdef';
const report = (status: number, nonce = NONCE, end = '\x07') => `\x1b]${STATUS_OSC};${nonce};${status}${end}`;

describe('ExitStatusReader', () => {
  it('has nothing before the shell reports', () => {
    expect(new ExitStatusReader(NONCE).latest()).toBeNull();
  });

  it('reads the status the shell reports before its prompt', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push(`error: no such file\r\n${report(2)}user@host ~> `);
    expect(reader.latest()).toBe(2);
  });

  it('takes the latest report', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push(`${report(1)}$ ${report(0)}$ `);
    expect(reader.latest()).toBe(0);
  });

  it('reads a report ended by ST as well as BEL', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push(report(130, NONCE, '\x1b\\'));
    expect(reader.latest()).toBe(130);
  });

  it('reads a report split across chunks', () => {
    const reader = new ExitStatusReader(NONCE);
    const whole = report(42);
    for (const ch of whole) reader.push(ch);
    expect(reader.latest()).toBe(42);
  });

  it('ignores a report with another nonce, as a command might print one', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push(report(0, 'ffffffffffffffffffffffffffffffff'));
    expect(reader.latest()).toBeNull();
  });

  it('ignores a report for another OSC number', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push(`\x1b]133;D;0\x07`);
    expect(reader.latest()).toBeNull();
  });

  it('forgets what was reported on reset, including a report cut short', () => {
    const reader = new ExitStatusReader(NONCE);
    reader.push(report(0));
    const half = report(3);
    reader.push(half.slice(0, 10));
    reader.reset();
    expect(reader.latest()).toBeNull();
    reader.push(half.slice(10));
    expect(reader.latest()).toBeNull();
  });

  it('refuses a nonce that would not be matched literally', () => {
    expect(() => new ExitStatusReader('a.b')).toThrow();
  });
});

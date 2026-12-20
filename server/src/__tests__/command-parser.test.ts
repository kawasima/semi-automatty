import { describe, it, expect } from 'vitest';
import { parseCommandList } from '../../../shared/command-parser.js';

describe('parseCommandList', () => {
  it('returns empty array for empty string', () => {
    const result = parseCommandList('');
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('empty');
  });

  it('parses a single command', () => {
    const result = parseCommandList('ls -la');
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      lineNumber: 1,
      type: 'command',
      raw: 'ls -la',
      content: 'ls -la',
    });
  });

  it('parses a comment line', () => {
    const result = parseCommandList('# Stop application');
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      lineNumber: 1,
      type: 'comment',
      raw: '# Stop application',
      content: 'Stop application',
    });
  });

  it('strips leading # and whitespace from comment content', () => {
    const result = parseCommandList('#   spaced comment  ');
    expect(result[0].content).toBe('spaced comment');
  });

  it('parses password marker', () => {
    const result = parseCommandList('*****');
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('password');
    expect(result[0].content).toBe('(password input)');
  });

  it('parses longer password marker', () => {
    const result = parseCommandList('**********');
    expect(result[0].type).toBe('password');
  });

  it('parses empty lines', () => {
    const result = parseCommandList('\n\n');
    expect(result).toHaveLength(3);
    result.forEach((cmd) => expect(cmd.type).toBe('empty'));
  });

  it('parses a mixed command list', () => {
    const input = [
      '# Deploy section',
      'systemctl stop myapp',
      '',
      '# Migration',
      'cd /opt && ./migrate.sh',
      '*****',
      'systemctl start myapp',
    ].join('\n');

    const result = parseCommandList(input);
    expect(result).toHaveLength(7);

    expect(result[0]).toMatchObject({ lineNumber: 1, type: 'comment', content: 'Deploy section' });
    expect(result[1]).toMatchObject({ lineNumber: 2, type: 'command', content: 'systemctl stop myapp' });
    expect(result[2]).toMatchObject({ lineNumber: 3, type: 'empty' });
    expect(result[3]).toMatchObject({ lineNumber: 4, type: 'comment', content: 'Migration' });
    expect(result[4]).toMatchObject({ lineNumber: 5, type: 'command', content: 'cd /opt && ./migrate.sh' });
    expect(result[5]).toMatchObject({ lineNumber: 6, type: 'password' });
    expect(result[6]).toMatchObject({ lineNumber: 7, type: 'command', content: 'systemctl start myapp' });
  });

  it('trims leading/trailing whitespace from command content', () => {
    const result = parseCommandList('  echo hello  ');
    expect(result[0].content).toBe('echo hello');
    expect(result[0].raw).toBe('  echo hello  ');
  });

  it('parses a directive, apart from a comment', () => {
    const result = parseCommandList('#!require-exit-status\n# a comment\n  #! spaced  ');
    expect(result[0]).toMatchObject({ type: 'directive', content: 'require-exit-status' });
    expect(result[1]).toMatchObject({ type: 'comment', content: 'a comment' });
    expect(result[2]).toMatchObject({ type: 'directive', content: 'spaced' });
  });

  it('assigns correct line numbers', () => {
    const input = 'a\nb\nc';
    const result = parseCommandList(input);
    expect(result.map((r) => r.lineNumber)).toEqual([1, 2, 3]);
  });
});

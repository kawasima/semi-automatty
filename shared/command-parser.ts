import type { ParsedCommand } from './types.js';

/** Reads a command list. The server runs what this reads; the client previews the same. */
export function parseCommandList(content: string): ParsedCommand[] {
  const lines = content.split('\n');
  const commands: ParsedCommand[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (trimmed === '') {
      commands.push({ lineNumber: i + 1, type: 'empty', raw, content: '' });
    } else if (trimmed.startsWith('#!')) {
      commands.push({ lineNumber: i + 1, type: 'directive', raw, content: trimmed.slice(2).trim() });
    } else if (trimmed.startsWith('#')) {
      commands.push({ lineNumber: i + 1, type: 'comment', raw, content: trimmed.slice(1).trim() });
    } else if (trimmed.startsWith('*****')) {
      commands.push({ lineNumber: i + 1, type: 'password', raw, content: '(password input)' });
    } else {
      commands.push({ lineNumber: i + 1, type: 'command', raw, content: trimmed });
    }
  }

  return commands;
}

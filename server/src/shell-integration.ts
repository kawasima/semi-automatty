import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Makes a local shell report each command's exit status, without touching the
// operator's own configuration.
//
// Before every prompt the shell writes an OSC sequence carrying the exit
// status of the command that just ended:
//
//   ESC ] 6973 ; <nonce> ; <status> BEL
//
// A terminal shows nothing for an OSC it does not know, so the screen and the
// log stay as they were. The nonce is made for one session, so a command that
// prints such a sequence (a log being shown, a file being read) cannot pass
// for the shell's report.
//
// Nothing is typed into the shell for this: the shell is started with the
// hook already defined. fish takes it as an --init-command, which runs after
// the operator's configuration. bash reads a startup file of ours that sources
// ~/.bashrc first. zsh reads ours from a ZDOTDIR of ours, whose files source
// the operator's and then hand ZDOTDIR back. The hook runs before any other
// prompt hook, so it sees the status the command left.
//
// Other shells are started as they were, and report nothing.

export const STATUS_OSC = 6973;

export interface ShellIntegration {
  /** Arguments to start the shell with. */
  args: string[];
  /** Variables to add to the shell's environment. */
  env: Record<string, string>;
  /** Names this session's reports (see ExitStatusReader). */
  nonce: string;
  /** Removes what was written for the shell to read at startup. */
  dispose(): void;
}

export type ShellKind = 'fish' | 'bash' | 'zsh';

/** The shells that can report exit statuses, by the name of their executable. */
export function shellKind(shellPath: string): ShellKind | null {
  // A login shell is sometimes named with a leading '-'.
  const name = path.basename(shellPath).replace(/^-/, '');
  return name === 'fish' || name === 'bash' || name === 'zsh' ? name : null;
}

/**
 * How to start `shellPath` so that it reports exit statuses, or null for a
 * shell that cannot. `env` is the environment the shell would otherwise get.
 */
export function shellIntegration(shellPath: string, env: NodeJS.ProcessEnv): ShellIntegration | null {
  const kind = shellKind(shellPath);
  if (!kind) return null;
  const nonce = crypto.randomBytes(16).toString('hex');
  switch (kind) {
    case 'fish':
      return { args: ['--init-command', fishHook(nonce)], env: {}, nonce, dispose: () => {} };
    case 'bash': {
      const dir = startupDir();
      const rcfile = path.join(dir, 'bashrc');
      fs.writeFileSync(rcfile, bashStartup(nonce), { mode: 0o600 });
      return { args: ['--rcfile', rcfile], env: {}, nonce, dispose: () => removeDir(dir) };
    }
    case 'zsh': {
      const dir = startupDir();
      fs.writeFileSync(path.join(dir, '.zshenv'), zshEnv(env), { mode: 0o600 });
      fs.writeFileSync(path.join(dir, '.zshrc'), zshRc(nonce), { mode: 0o600 });
      return { args: [], env: { ZDOTDIR: dir }, nonce, dispose: () => removeDir(dir) };
    }
  }
}

function fishHook(nonce: string): string {
  return `function __semi_automatty_status --on-event fish_prompt; printf '\\e]${STATUS_OSC};${nonce};%s\\a' $status; end`;
}

/** A shell function that writes the report and leaves $? as it found it. */
function posixHook(nonce: string): string {
  return `__semi_automatty_status() { local s=$?; printf '\\033]${STATUS_OSC};${nonce};%s\\007' "$s"; return $s; }`;
}

function bashStartup(nonce: string): string {
  return [
    'if [ -f ~/.bashrc ]; then . ~/.bashrc; fi',
    posixHook(nonce),
    // Prepended to the first element, which is the whole of a PROMPT_COMMAND
    // given as a string and the first command of one given as an array.
    'PROMPT_COMMAND[0]="__semi_automatty_status${PROMPT_COMMAND[0]:+;${PROMPT_COMMAND[0]}}"',
    '',
  ].join('\n');
}

/**
 * zsh reads .zshenv and then .zshrc from ZDOTDIR. Ours read the operator's
 * from where they would have been, which their .zshenv may move, and the
 * .zshrc puts ZDOTDIR back to that (or unsets it, if it was not set).
 */
function zshEnv(env: NodeJS.ProcessEnv): string {
  const own = env.ZDOTDIR;
  return [
    `__semi_automatty_dir="$ZDOTDIR"`,
    own === undefined ? 'unset ZDOTDIR' : `ZDOTDIR=${shellQuote(own)}`,
    `if [ -f "\${ZDOTDIR:-$HOME}/.zshenv" ]; then . "\${ZDOTDIR:-$HOME}/.zshenv"; fi`,
    // What the operator's ZDOTDIR is after their .zshenv: set, or not.
    `if [ -n "\${ZDOTDIR+set}" ]; then __semi_automatty_own="$ZDOTDIR"; else unset __semi_automatty_own; fi`,
    `ZDOTDIR="$__semi_automatty_dir"`,
    '',
  ].join('\n');
}

function zshRc(nonce: string): string {
  return [
    `if [ -n "\${__semi_automatty_own+set}" ]; then ZDOTDIR="$__semi_automatty_own"; else unset ZDOTDIR; fi`,
    `unset __semi_automatty_dir __semi_automatty_own`,
    `if [ -f "\${ZDOTDIR:-$HOME}/.zshrc" ]; then . "\${ZDOTDIR:-$HOME}/.zshrc"; fi`,
    posixHook(nonce),
    'precmd_functions=(__semi_automatty_status $precmd_functions)',
    '',
  ].join('\n');
}

function startupDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-shell-'));
}

/** Removing is tidying up: a failure is said, and the session goes on ending. */
function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    console.error(`[shell-integration] Could not remove ${dir}: ${(err as Error).message}`);
  }
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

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
// hook already defined, and reads the operator's startup files as it would
// have without it.
//
// - fish takes it as an --init-command, which runs after the operator's
//   configuration.
// - bash reads a startup file of ours in place of ~/.bashrc, which reads the
//   operator's first. bash reads the system's file (/etc/bash.bashrc, where
//   it is built to) before it either way.
// - zsh reads .zshenv from a ZDOTDIR of ours. Ours hands ZDOTDIR back before
//   anything else, then reads the operator's .zshenv: every file zsh reads
//   after that is the operator's, read with their ZDOTDIR.
//
// The hook is one more prompt hook beside the operator's, and the shells
// give each one the status and pipeline statuses of the command that ended,
// whatever ran before it, and restore them after it: it neither depends on
// its place among them nor changes what the others see. bash does this only
// from 5.1, for an element of a PROMPT_COMMAND array; an older bash gets no
// hook. Whether a hook is there at the prompt is not assumed: the run sees
// whether a report came (see CommandOrchestrator).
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
      fs.writeFileSync(path.join(dir, '.zshenv'), zshEnv(env, nonce), { mode: 0o600 });
      return { args: [], env: { ZDOTDIR: dir }, nonce, dispose: () => removeDir(dir) };
    }
  }
}

function fishHook(nonce: string): string {
  return `function __semi_automatty_status --on-event fish_prompt; printf '\\e]${STATUS_OSC};${nonce};%s\\a' $status; end`;
}

/** A shell function that writes the report: the shell restores $? after it. */
function posixHook(nonce: string): string {
  return `__semi_automatty_status() { printf '\\033]${STATUS_OSC};${nonce};%s\\007' "$?"; }`;
}

/**
 * Lines that end a startup file of ours with the status the operator's file
 * left, as if ours had not run after it: the first prompt's hooks, and the
 * files read next, see that status.
 */
const KEEP_STATUS = '__semi_automatty_status_left=$?';
const RESTORE_STATUS = [
  '__semi_automatty_restore() { local __semi_automatty_s=$__semi_automatty_status_left; unset __semi_automatty_status_left; unset -f __semi_automatty_restore; return "$__semi_automatty_s"; }',
  '__semi_automatty_restore',
];

function bashStartup(nonce: string): string {
  return [
    'if [ -f ~/.bashrc ]; then . ~/.bashrc; fi',
    KEEP_STATUS,
    // A string PROMPT_COMMAND becomes the array's first element and runs as before.
    'if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then',
    `  ${posixHook(nonce)}`,
    '  { PROMPT_COMMAND+=(__semi_automatty_status); } 2>/dev/null',
    'fi',
    ...RESTORE_STATUS,
    '',
  ].join('\n');
}

/**
 * zsh reads .zshenv from ZDOTDIR first of the operator's files (after the
 * system's /etc/zshenv, which runs with ours). Ours puts ZDOTDIR back as it
 * was (or unsets it) before reading the operator's .zshenv from where zsh
 * would have, so zsh goes on to read the rest from wherever that leaves
 * ZDOTDIR. Should the system's file turn off startup files, ours is not read:
 * ZDOTDIR stays ours and the shell reports nothing, which the run sees.
 *
 * Two things zsh does before it reads ours see ZDOTDIR as ours, and this
 * cannot change: /etc/zshenv runs with it, and the new-user wizard
 * (zsh/newuser), which zsh offers when ZDOTDIR or HOME holds none of its
 * startup files, finds ours and is not offered.
 */
function zshEnv(env: NodeJS.ProcessEnv, nonce: string): string {
  const own = env.ZDOTDIR;
  return [
    own === undefined ? 'unset ZDOTDIR' : `ZDOTDIR=${shellQuote(own)}`,
    // zsh reads $ZDOTDIR/.zshenv if ZDOTDIR is set, even to nothing, and
    // $HOME/.zshenv only if it is not: so does this.
    `if [ -f "\${ZDOTDIR-$HOME}/.zshenv" ]; then . "\${ZDOTDIR-$HOME}/.zshenv"; fi`,
    KEEP_STATUS,
    posixHook(nonce),
    'precmd_functions+=(__semi_automatty_status)',
    ...RESTORE_STATUS,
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

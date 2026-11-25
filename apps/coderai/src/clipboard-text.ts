import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { getNativeClipboard } from '@coderai/pi-tui';
export type ClipboardCopyMethod = 'native' | 'osc52' | 'tmux';

export function osc52ClipboardRequest(text: string, env: NodeJS.ProcessEnv, tty: boolean): string | undefined {
  if (!tty || env['KIMI_CODE_CLIPBOARD_OSC52'] !== '1') return undefined;
  const sequence = `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`;
  return env['TMUX'] ? `\x1bPtmux;${sequence.replaceAll('\x1b', '\x1b\x1b')}\x1b\\` : sequence;
}

function writeClipboardCommand(command: string, args: string[], text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { cwd: homedir(), timeout: 2000, maxBuffer: 8192 }, error => error ? reject(error) : resolve());
    child.stdin?.on('error', () => {}); child.stdin?.end(text);
  });
}

/** Use local clipboard tools only when the CLI is running locally. */
export async function copyTextToClipboard(text: string): Promise<ClipboardCopyMethod> {
  const env = process.env;
  const osc52 = osc52ClipboardRequest(text, env, !!process.stdout.isTTY);
  if (osc52) process.stdout.write(osc52);
  const remote = env['SSH_CONNECTION'] || env['SSH_CLIENT'] || env['SSH_TTY'] || env['MOSH_CONNECTION'] || env['MOSH_IP'] || env['MOSH_KEY'] || env['TERM_PROGRAM'] === 'mosh';
  if (!remote) {
    try {
      const clipboard = getNativeClipboard();
      if (clipboard?.setText) { await clipboard.setText(text); return 'native'; }
    } catch { /* Try platform commands. */ }
    const commands: [string, string[]][] = process.platform === 'darwin' ? [['pbcopy', []]] : process.platform === 'win32' ? [['clip.exe', []]] : [
      ['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']],
      ...(env['WSL_DISTRO_NAME'] || env['WSL_INTEROP'] ? [['clip.exe', []] as [string, string[]]] : []),
    ];
    for (const [command, args] of commands) {
      try { await writeClipboardCommand(command, args, text); return 'native'; }
      catch { /* Try the next clipboard backend. */ }
    }
  }
  if (env['TMUX']) {
    try { await writeClipboardCommand('tmux', ['load-buffer', '-'], text); if (!osc52) return 'tmux'; }
    catch { /* OSC 52 may still reach the outer terminal. */ }
  }
  if (osc52) return 'osc52';
  throw new Error(remote ? 'Set KIMI_CODE_CLIPBOARD_OSC52=1 to copy through the terminal.' : 'No clipboard is available.');
}

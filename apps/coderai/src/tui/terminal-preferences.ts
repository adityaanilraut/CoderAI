import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { MAX_ANIMATION_FRAME_RATE } from '@coderai/pi-tui';

export function fullscreenUnavailable(env = process.env, controlMode = () => {
  const args = ['display-message', '-p'];
  if (env['TMUX_PANE']) args.push('-t', env['TMUX_PANE']);
  return execFileSync('tmux', [...args, '#{client_control_mode}'], { cwd: homedir(), encoding: 'utf8', timeout: 300, stdio: ['ignore', 'pipe', 'ignore'] }).trim() === '1';
}): string | undefined {
  if (env['TERM'] === 'dumb') return 'TERM=dumb';
  if (env['TERMUX_VERSION']) return 'Termux';
  if (env['TMUX']) {
    try { if (controlMode()) return 'tmux control mode'; }
    catch { /* The tmux server may no longer be reachable. */ }
  }
}

export function animationFrameRate(value = process.env['KIMI_CODE_TUI_ANIMATION_FPS']): number | undefined {
  const fps = Number(value);
  return Number.isInteger(fps) && fps >= 1 && fps <= MAX_ANIMATION_FRAME_RATE ? fps : undefined;
}

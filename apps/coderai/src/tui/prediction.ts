import { randomUUID } from 'node:crypto';
import type { Session } from '@coderai/sdk';
import { sanitizeTerminalText } from './sanitize.js';

type PredictionSession = Pick<Session, 'predictNextPrompt' | 'cancelPromptPrediction'>;
export type PredictionCancelReason = NonNullable<Parameters<Session['cancelPromptPrediction']>[1]>;

export class PromptPrediction {
  private pending?: { session: PredictionSession; id: string; requesting: boolean; text?: string };
  get text(): string | undefined { return this.pending?.text; }

  constructor(private readonly refresh: () => void) {}

  async start(session: PredictionSession, turnId: number, enabled: () => Promise<boolean>, canShow: () => boolean): Promise<void> {
    if (!canShow()) return;
    this.cancel('new_turn');
    const request = { session, id: randomUUID(), requesting: false, text: undefined as string | undefined };
    this.pending = request;
    try {
      if (!await enabled() || this.pending !== request || !canShow()) return;
      request.requesting = true;
      const result = await session.predictNextPrompt({ predictionId: request.id, expectedTurnId: turnId });
      if (!result || this.pending !== request || !canShow()) return;
      request.text = sanitizeTerminalText(result).replace(/\s+/g, ' ').trim();
      if (request.text) this.refresh();
    } catch { /* This optional suggestion never interrupts the conversation. */ }
    finally {
      if (this.pending === request && !request.text) this.pending = undefined;
    }
  }

  accept(): string | undefined {
    const text = this.text;
    if (text) { this.pending = undefined; this.refresh(); }
    return text;
  }

  cancel(reason: PredictionCancelReason): void {
    const request = this.pending;
    if (!request) return;
    this.pending = undefined;
    if (request.requesting) void request.session.cancelPromptPrediction(request.id, reason).catch(() => {});
    if (request.text) this.refresh();
  }
}

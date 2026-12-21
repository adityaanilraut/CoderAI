import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { abortable, createDeadlineAbortSignal } from '#/_base/utils/abort';
import { IAgentLoopService } from '#/agent/loop/loop';
import { LifecycleScope } from '#/app/scopes';
import type { SessionTitleGenerationFinishedEvent } from '#/app/telemetry/events';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IEventService } from '#/app/event/event';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { SessionMetaUpdated } from '#/session/sessionMetadata/sessionMetaEvents';
import { createUserMessage } from '@coderai/core/llm/message';

import { IAgentTitlePromptSource } from './agentTitlePromptSource';
import { ISessionTitleService, type SessionTitleSource } from './sessionTitle';

const MAX_GENERATED_TITLE_LENGTH = 200;
const MAX_TITLE_INPUT_LENGTH = 1000;
const MAX_TITLE_PROMPTS = 3;
const MAX_TITLE_USER_SEGMENT = 400;
const MAX_TITLE_FIRST_TURN_ASSISTANT = 300;
const MAX_TITLE_DIGEST_USER_SEGMENT = 200;
const MAX_TITLE_DIGEST_ASSISTANT = 200;
const MAX_TITLE_DIGEST_INPUT_LENGTH = 3000;
const TITLE_REQUEST_TIMEOUT_MS = 15_000;
const TITLE_MAX_OUTPUT_TOKENS = 48;

const TITLE_SYSTEM_PROMPT =
  'Generate a concise, descriptive title (3 to 7 words, no quotes, no trailing punctuation, plain text only) summarizing the following conversation excerpt.';

type TitleGenerationResult =
  | { title: string; outcome: 'ok' | 'truncated' }
  | { title?: undefined; reason: NonNullable<SessionTitleGenerationFinishedEvent['reason']> };

export class SessionTitleService implements ISessionTitleService {
  declare readonly _serviceBrand: undefined;

  private _shared: Promise<string | undefined> | undefined;

  constructor(
    @ISessionContext private readonly ctx: ISessionContext,
    @ISessionMetadata private readonly metadata: ISessionMetadata,
    @IAgentLifecycleService private readonly agentLifecycle: IAgentLifecycleService,
    @IEventService private readonly eventService: IEventService,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @ILogService private readonly log: ILogService,
  ) {}

  async generateTitle(opts?: {
    force?: boolean;
    source?: SessionTitleSource;
  }): Promise<string | undefined> {
    const force = opts?.force === true;
    const source = opts?.source ?? 'user_prompts';
    if (force) return this.trackGeneration(true, source);
    if (this._shared !== undefined) return this._shared;
    const tracked = this.trackGeneration(false, source).finally(() => {
      if (this._shared === tracked) this._shared = undefined;
    });
    this._shared = tracked;
    return tracked;
  }

  private async trackGeneration(
    force: boolean,
    source: SessionTitleSource,
  ): Promise<string | undefined> {
    const startedAt = Date.now();
    const trigger = force ? 'manual' : 'auto';
    const track = (
      result: Omit<SessionTitleGenerationFinishedEvent, 'duration_ms' | 'trigger' | 'source'>,
    ): void => {
      this.telemetry.track2('session_title_generation_finished', {
        ...result,
        trigger,
        source,
        duration_ms: Date.now() - startedAt,
      });
    };
    try {
      const result = await this.generateTitleOnce(force, source);
      if (result?.title !== undefined) {
        track({
          outcome: 'success',
          title_chars: result.title.length,
          title_outcome: result.outcome,
        });
      } else if (result !== undefined) {
        track({ outcome: 'unavailable', reason: result.reason });
      }
      return result?.title;
    } catch (error) {
      track({
        outcome: 'error',
        reason: 'unexpected',
        error_type: error instanceof Error ? error.name : 'Unknown',
      });
      throw error;
    }
  }

  private async generateTitleOnce(
    force: boolean,
    source: SessionTitleSource,
  ): Promise<TitleGenerationResult | undefined> {
    const current = await this.metadata.read();
    if (!force) {
      if (current.titleKind === 'custom' || current.titleKind === 'generated') return undefined;
    }
    const main = this.agentLifecycle.handleOf(MAIN_AGENT_ID);
    if (main === undefined) return { reason: 'no_agent' };
    const promptSource = main.accessor.get(IAgentTitlePromptSource);
    const input = await composeTitleInput(promptSource, source);
    if (input === undefined) return { reason: 'no_input' };
    return this.generateAndApply(main.accessor.get(IAgentLoopService), input, force);
  }

  private async generateAndApply(
    loop: IAgentLoopService,
    chatContent: string,
    force: boolean,
  ): Promise<TitleGenerationResult> {
    const current = await this.metadata.read();
    if (!force && current.titleKind === 'custom') return { reason: 'custom_title' };

    const controller = new AbortController();
    const deadline = createDeadlineAbortSignal(controller.signal, TITLE_REQUEST_TIMEOUT_MS);
    let rawTitle: string;
    try {
      const requester = await loop.requester.prepareOperation(
        {
          maxOutputSize: TITLE_MAX_OUTPUT_TOKENS,
          source: () => ({
            type: 'operation',
            turnId: 0,
            requestKind: 'session_title',
          }),
        },
        deadline.signal,
      );
      const outcome = await abortable(
        requester.generate(
          {
            content: {
              messages: [createUserMessage(chatContent)],
            },
            model: {},
            profile: { systemPrompt: TITLE_SYSTEM_PROMPT, tools: [] },
          },
          { signal: deadline.signal },
        ),
        deadline.signal,
      );
      if (outcome.type !== 'done') {
        return { reason: 'request_failed' };
      }
      rawTitle = extractPlainTextTitle(outcome.message.content);
    } catch (error) {
      this.log.debug(
        `session title generation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { reason: 'request_failed' };
    } finally {
      deadline.clear();
    }

    if (rawTitle.length === 0) {
      return { reason: 'request_failed' };
    }
    const title = rawTitle.slice(0, MAX_GENERATED_TITLE_LENGTH);
    const applied = await this.metadata.setGeneratedTitleIfUncustomized(title, { force });
    if (!applied) return { reason: 'custom_title' };
    this.eventService.publish(
      new SessionMetaUpdated({
        payload: {
          agentId: 'main',
          sessionId: this.ctx.sessionId,
          title,
          patch: { title, isCustomTitle: false },
        },
      }),
    );
    return {
      title,
      outcome: rawTitle.length > MAX_GENERATED_TITLE_LENGTH ? 'truncated' : 'ok',
    };
  }
}

function extractPlainTextTitle(content: readonly unknown[]): string {
  const parts: string[] = [];
  for (const part of content) {
    if (
      typeof part === 'object' &&
      part !== null &&
      'type' in part &&
      part.type === 'text' &&
      'text' in part &&
      typeof part.text === 'string'
    ) {
      parts.push(part.text);
    }
  }
  const firstLine = parts
    .join('')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '';
  return firstLine.replace(/^["'`]+|["'`]+$/g, '').replace(/[.!?]+$/, '').trim();
}

function titleInputFromPrompts(prompts: readonly string[]): string | undefined {
  if (prompts.length === 0) return undefined;
  return prompts
    .map((prompt) => `user: ${prompt.slice(0, MAX_TITLE_USER_SEGMENT)}`)
    .join('\n')
    .slice(0, MAX_TITLE_INPUT_LENGTH);
}

async function composeTitleInput(
  promptSource: IAgentTitlePromptSource,
  source: SessionTitleSource,
): Promise<string | undefined> {
  if (source === 'first_turn') {
    const excerpt = await promptSource.firstTurnExcerpt();
    if (excerpt.user === undefined || excerpt.assistant === undefined) return undefined;
    return [
      `user: ${excerpt.user.slice(0, MAX_TITLE_USER_SEGMENT)}`,
      `assistant: ${excerpt.assistant.slice(0, MAX_TITLE_FIRST_TURN_ASSISTANT)}`,
    ].join('\n');
  }
  if (source === 'digest') {
    const excerpt = await promptSource.digestExcerpt();
    const turns: string[][] = [];
    for (const turn of excerpt.turns) {
      const group = [`user: ${turn.user.slice(0, MAX_TITLE_DIGEST_USER_SEGMENT)}`];
      if (turn.assistant !== undefined) {
        group.push(`assistant: ${turn.assistant.slice(0, MAX_TITLE_DIGEST_ASSISTANT)}`);
      }
      turns.push(group);
    }
    return elideTitleDigestTurns(turns);
  }
  return titleInputFromPrompts(await promptSource.firstUserPrompts(MAX_TITLE_PROMPTS));
}

const TITLE_DIGEST_ELISION_MARKER = '...';

function elideTitleDigestTurns(turns: readonly (readonly string[])[]): string | undefined {
  if (turns.length === 0) return undefined;
  const joined = turns.flat().join('\n');
  if (joined.length <= MAX_TITLE_DIGEST_INPUT_LENGTH) return joined;
  let budget = MAX_TITLE_DIGEST_INPUT_LENGTH - TITLE_DIGEST_ELISION_MARKER.length - 2;
  const head: string[] = [];
  for (const line of turns[0]!) {
    if (budget < line.length + 1) break;
    head.push(line);
    budget -= line.length + 1;
  }
  const tail: string[] = [];
  for (let index = turns.length - 1; index >= 1; index--) {
    const group = turns[index]!;
    const cost = group.reduce((sum, line) => sum + line.length + 1, 0);
    if (budget < cost) break;
    tail.unshift(...group);
    budget -= cost;
  }
  return [...head, TITLE_DIGEST_ELISION_MARKER, ...tail].join('\n');
}

registerScopedService(
  LifecycleScope.Session,
  ISessionTitleService,
  SessionTitleService,
  ScopeActivation.OnScopeCreated,
  'sessionTitle',
);

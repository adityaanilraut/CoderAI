import { Readable } from 'node:stream';
import type { IAgentScopeHandle } from '@coderai/agent-core-v2/_base/di/scope';
import type { ServicesAccessor } from '@coderai/agent-core-v2/_base/di/instantiation';
import type { ContextMessage as CoreContextMessage } from '@coderai/agent-core-v2/agent/contextMemory/types';
import { IAgentLoopService } from '@coderai/agent-core-v2/agent/loop/loop';
import type { PermissionMode } from '@coderai/agent-core-v2/agent/permissionPolicy/types';
import { agentContextOf } from '@coderai/agent-core-v2/agent/scopeContext/scopeContext';
import { IAuthSummaryService } from '@coderai/agent-core-v2/app/auth/auth';
import { IConfigService } from '@coderai/agent-core-v2/app/config/config';
import { IEventService } from '@coderai/agent-core-v2/app/event/event';
import { IFileService } from '@coderai/agent-core-v2/app/file/fileService';
import { IFlagService } from '@coderai/agent-core-v2/app/flag/flag';
import { IProviderDiscoveryService } from '@coderai/agent-core-v2/app/kosongConfig/discovery';
import { IModelsDevImportService } from '@coderai/agent-core-v2/app/kosongConfig/modelsDevImport';
import { IPluginService } from '@coderai/agent-core-v2/app/plugin/plugin';
import { IProjectService } from '@coderai/agent-core-v2/app/project/project';
import { ISessionIndex } from '@coderai/agent-core-v2/app/sessionIndex/sessionIndex';
import { getLiveSessionById } from '@coderai/agent-core-v2/app/sessionManager/sessionLookup';
import { ISessionManager } from '@coderai/agent-core-v2/app/sessionManager/sessionManager';
import type { PromptPredictionCancelReason } from '@coderai/agent-core-v2/features/promptPrediction/promptPrediction';
import { ISessionPromptPredictionService } from '@coderai/agent-core-v2/features/promptPrediction/promptPrediction';
import type { IAgentSkillService } from '@coderai/agent-core-v2/features/skill/skillService';
import { fromCoreMessage, toCorePart, type ContentPart } from '@coderai/agent-core-v2/human/message';
import { fromLlmMessage } from '@coderai/agent-core-v2/llm-adapter/contract/message';
import { IAgentLifecycleService } from '@coderai/agent-core-v2/session/agentLifecycle/agentLifecycle';
import { ISessionMetadata, type SessionMetaPatch } from '@coderai/agent-core-v2/session/sessionMetadata/sessionMetadata';
import { ISessionTitleService } from '@coderai/agent-core-v2/session/sessionTitle/sessionTitle';
import {
  IAgentCommandService as AgentCommandToken,
  IAgentEnvironmentBindingService as AgentEnvBindingToken,
  IAgentFullCompactionService as AgentCompactionToken,
  IAgentMcpService as AgentMcpToken,
  IAgentPermissionModeService as AgentPermissionToken,
  IAgentPlanService as AgentPlanToken,
  IAgentShellCommandService as AgentShellToken,
  IAgentSkillService as AgentSkillToken,
  IAgentTaskService as AgentTaskToken,
  ISessionTokenCountingService as SessionTokenCountingToken,
  ISessionUsageService as SessionUsageToken,
} from '@coderai/agent-core-v2';

export type ImportCustomRegistryOptions = Parameters<IModelsDevImportService['importCustomRegistry']>[0];
export type ImportCustomRegistryResult = Awaited<ReturnType<IModelsDevImportService['importCustomRegistry']>>;
export type RefreshProviderModelsOptions = Parameters<IProviderDiscoveryService['refreshProviderModels']>[0];
export type RefreshProviderModelsResponse = Awaited<ReturnType<IProviderDiscoveryService['refreshProviderModels']>>;

function withoutUndefined<T extends object>(value: T): T {
  const output = { ...value };
  for (const key of Object.keys(output) as (keyof T)[]) {
    if (output[key] === undefined) delete output[key];
  }
  return output;
}

export class LocalFacadeError extends Error {
  readonly details?: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.name = 'LocalFacadeError';
    this.details = details;
  }
}

export function createLocalAgentFacade(agentHandle: IAgentScopeHandle) {
  const agentAccessor = agentHandle.accessor;
  const agentContext = () => agentContextOf(agentHandle);
  return {
    prompt: (input: { input: readonly ContentPart[]; promptId?: string }) =>
      agentAccessor.get(IAgentLoopService).submit({ ...input, input: input.input.map(toCorePart) }),
    promptWithSkills: (input: Omit<Parameters<IAgentSkillService['promptWithSkills']>[0], 'input'> & { input: readonly ContentPart[] }) =>
      agentAccessor.get(AgentSkillToken).promptWithSkills({ ...input, input: input.input.map(toCorePart) }),
    steer: (input: { input: readonly ContentPart[]; promptId?: string }) =>
      agentAccessor.get(IAgentLoopService).notifyClient({
        role: 'user',
        content: input.input.map(toCorePart),
        attributes: {
          origin: { kind: 'user' },
          ...(input.promptId === undefined ? {} : { promptId: input.promptId }),
        },
      }),
    activateSkill: (input: { name: string; path?: string; args?: string }) =>
      agentAccessor.get(AgentSkillToken).activate(input),
    cancel: (input?: { turnId?: number }) => {
      agentAccessor.get(IAgentLoopService).cancel(input?.turnId === undefined ? undefined : { turnId: input.turnId });
      return Promise.resolve();
    },
    runShellCommand: (input: { command: string; commandId?: string }) =>
      agentAccessor.get(AgentShellToken).run(input),
    cancelShellCommand: (input: { commandId: string }) =>
      Promise.resolve(agentAccessor.get(AgentShellToken).cancel(input.commandId)),
    getModel: () => Promise.resolve(agentAccessor.get(IAgentLoopService).getModel()),
    setModel: (model: string) => agentAccessor.get(IAgentLoopService).setModel(model),
    getThinking: () => Promise.resolve(agentAccessor.get(IAgentLoopService).getEffectiveThinkingLevel()),
    setThinking: (level: string) => Promise.resolve(agentAccessor.get(IAgentLoopService).setThinking(level)),
    setPermission: (mode: PermissionMode) =>
      Promise.resolve(agentAccessor.get(AgentPermissionToken).setModeAndBroadcast(mode)),
    getUsage: () => Promise.resolve(agentAccessor.get(SessionUsageToken).status(agentContext())),
    getContext: async () => {
      const history = agentAccessor.get(IAgentLoopService).history() as readonly CoreContextMessage[];
      const tokenCount = agentAccessor.get(SessionTokenCountingToken).statusSize(agentContext());
      const legacyHistory = history.map((message) =>
        withoutUndefined({
          ...fromLlmMessage(fromCoreMessage(message)),
          id: message.id,
          providerMessageId: message.providerMessageId,
          name: message.name,
          origin: message.origin,
          isError: message.isError,
          partial: message.partial,
          toolCallDisplays: message.toolCallDisplays,
          note: message.note,
          usage: message.usage,
          llmTiming: message.llmTiming,
          durationMs: message.durationMs,
        }),
      );
      return { history: legacyHistory, tokenCount };
    },
    listCommands: () => Promise.resolve(agentAccessor.get(AgentCommandToken).list()),
    runCommand: (input: { name: string; args?: string }) =>
      Promise.resolve(
        input.args === undefined
          ? agentAccessor.get(AgentCommandToken).run(input.name)
          : agentAccessor.get(AgentCommandToken).run(input.name, input.args),
      ),
    getEnvironment: () => Promise.resolve(agentAccessor.get(AgentEnvBindingToken).current),
    getPlan: () => Promise.resolve(agentAccessor.get(AgentPlanToken).status()),
    enterPlan: () => Promise.resolve(agentAccessor.get(AgentPlanToken).enter()),
    clearPlan: () => Promise.resolve(agentAccessor.get(AgentPlanToken).clear()),
    cancelPlan: (input?: { id?: string }) => Promise.resolve(agentAccessor.get(AgentPlanToken).cancel(input?.id)),
    getTasks: (input?: { activeOnly?: boolean; limit?: number }) =>
      Promise.resolve(agentAccessor.get(AgentTaskToken).list(input?.activeOnly ?? false, input?.limit)),
    stopTask: async (input: { taskId: string; reason?: string }) => {
      const tasks = agentAccessor.get(AgentTaskToken);
      if (input.reason === undefined) await tasks.stopByUser(input.taskId);
      else await tasks.stop(input.taskId, input.reason);
    },
    getTaskOutput: (input: { taskId: string; tail?: number }) =>
      Promise.resolve(agentAccessor.get(AgentTaskToken).readOutput(input.taskId, input.tail)),
    getMcpServers: () => Promise.resolve(agentAccessor.get(AgentMcpToken).list()),
    compact: (input?: { instruction?: string }) =>
      Promise.resolve(agentAccessor.get(AgentCompactionToken).begin({ source: 'manual', instruction: input?.instruction })),
  };
}

export type AgentHandle = ReturnType<typeof createLocalAgentFacade>;

export function createLocalFacade(appAccessor: ServicesAccessor) {
  const sessionAccessor = (sessionId: string): ServicesAccessor => {
    const handle = getLiveSessionById(appAccessor, sessionId);
    if (handle === undefined) throw new LocalFacadeError(`Session not found: ${sessionId}`);
    return handle.accessor;
  };

  return {
    close: async () => {},
    events: {
      on: (event: string, listener: (payload: never) => void) =>
        appAccessor.get(IEventService).subscribe((incoming) => {
          if (incoming.type === event || (event === 'config.sectionChanged' && incoming.type === 'config.changed')) {
            listener(incoming as never);
          }
        }),
    },
    global: {
      flags: { list: () => Promise.resolve(appAccessor.get(IFlagService).explainAll()) },
      files: {
        save: (input: { data: Uint8Array; filename: string; name?: string; mimeType?: string; expiresInSec?: number }) =>
          appAccessor.get(IFileService).save(Readable.from([input.data]), input.filename, {
            name: input.name,
            mimeType: input.mimeType,
            expiresInSec: input.expiresInSec,
          }),
        delete: (fileId: string) => appAccessor.get(IFileService).delete(fileId),
      },
      config: {
        reload: () => appAccessor.get(IConfigService).reload(),
        getAll: () => Promise.resolve(appAccessor.get(IConfigService).getAll()),
        diagnostics: () => Promise.resolve(appAccessor.get(IConfigService).diagnostics()),
        set: (input: { domain: string; patch: unknown; target?: never }) =>
          appAccessor.get(IConfigService).set(input.domain, input.patch, input.target),
        inspect: <T>(domain: string) =>
          Promise.resolve(appAccessor.get(IConfigService).inspect(domain) as { userValue?: T }),
      },
      auth: {
        ensureReady: (modelOverride?: string) => appAccessor.get(IAuthSummaryService).ensureReady(modelOverride),
      },
      kosong: {
        importCustomRegistry: (options: ImportCustomRegistryOptions) =>
          appAccessor.get(IModelsDevImportService).importCustomRegistry(options),
        refreshProviders: (options?: RefreshProviderModelsOptions) =>
          appAccessor.get(IProviderDiscoveryService).refreshProviderModels(options),
      },
      plugins: {
        list: () => appAccessor.get(IPluginService).listPlugins(),
        install: (input: Parameters<IPluginService['installPlugin']>[0] | string) =>
          appAccessor.get(IPluginService).installPlugin(typeof input === 'string' ? { source: input } : input),
        setEnabled: (input: Parameters<IPluginService['setPluginEnabled']>[0]) =>
          appAccessor.get(IPluginService).setPluginEnabled(input),
        setMcpServerEnabled: (input: Parameters<IPluginService['setPluginMcpServerEnabled']>[0]) =>
          appAccessor.get(IPluginService).setPluginMcpServerEnabled(input),
        remove: (id: string) => appAccessor.get(IPluginService).removePlugin({ id }),
        reload: () => appAccessor.get(IPluginService).reloadPlugins(),
        info: (id: string) => appAccessor.get(IPluginService).getPluginInfo({ id }),
        listCommands: () => appAccessor.get(IPluginService).listPluginCommands(),
      },
      workspaces: {
        list: () => Promise.resolve(appAccessor.get(IProjectService).list()),
      },
      sessions: {
        list: (query: Parameters<ISessionIndex['listRecent']>[0]) =>
          appAccessor.get(ISessionIndex).listRecent(query),
      },
    },
    session: (sessionId: string) => ({
      get: () => Promise.resolve(sessionAccessor(sessionId).get(ISessionMetadata).read()),
      setTitle: (title: string) => sessionAccessor(sessionId).get(ISessionMetadata).setTitle(title),
      generateTitle: (opts?: { force?: boolean; source?: 'user_prompts' | 'first_turn' | 'digest' }) =>
        sessionAccessor(sessionId).get(ISessionTitleService).generateTitle(opts),
      update: (patch: SessionMetaPatch) => sessionAccessor(sessionId).get(ISessionMetadata).update(patch),
      close: () => appAccessor.get(ISessionManager).close(sessionId),
      predictNextPrompt: (input: { predictionId: string; expectedTurnId: number }) =>
        sessionAccessor(sessionId).get(ISessionPromptPredictionService).predict(input),
      cancelPromptPrediction: (predictionId: string, reason?: PromptPredictionCancelReason) =>
        Promise.resolve(sessionAccessor(sessionId).get(ISessionPromptPredictionService).cancel(predictionId, reason)),
      agent: (agentId: string) => {
        const handle = sessionAccessor(sessionId).get(IAgentLifecycleService).handleOf(agentId);
        if (handle === undefined) throw new LocalFacadeError(`Agent not found: ${agentId}`);
        return createLocalAgentFacade(handle);
      },
    }),
  };
}

export type LocalFacade = ReturnType<typeof createLocalFacade>;

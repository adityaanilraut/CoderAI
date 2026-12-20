import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import {
  resolveToolPath,
  type WorkspaceConfig,
} from '#/tool/path-access';
import { toInputJsonSchema } from '#/tool/input-schema';
import { literalRulePattern, matchesPathRuleSubject, matchesToolPathRule } from '#/tool/rule-match';
import { IFileEditService, type FileEditFsResolver, type FileEditInput } from '#/app/edit/fileEdit';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { EnvironmentWorkspaceView } from '#/environment/environmentWorkspaceView';
import { IAgentPlanService } from '#/features/plan/plan';
import { acquireOrWhenReady, IAgentEnvironmentService, pinnedGeneration } from '#/agent/environmentBinding/agentEnvironment';
import { ISessionSkillCatalog } from '#/features/skill/session/skillCatalog';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import {
  ToolAccesses,
  type ExecutableToolResult,
  type ToolExecution,
} from '#/tool/toolContract';
import { registerAgentToolService } from '#/agent/toolRegistry/toolContribution';

import { EditInputSchema, IEditTool, type EditInput, type EditItem } from './edit';
import editDescriptionTemplate from './edit.md?raw';

interface ResolvedEditTarget {
  readonly item: EditItem;
  readonly path: string;
  readonly isPlan: boolean;
  readonly planDir?: string;
  readonly planPathClass?: 'posix' | 'win32';
  readonly workspaceTarget?: Awaited<ReturnType<typeof resolveToolPath>>;
}

function normalizeEditItems(args: EditInput): readonly EditItem[] {
  if (args.edits !== undefined && args.edits.length > 0) return args.edits;
  return [{
    path: args.path!,
    old_string: args.old_string!,
    new_string: args.new_string!,
    replace_all: args.replace_all,
  }];
}

function formatEditSummary(files: readonly { displayPath: string; count: number }[]): string {
  return files
    .map((file) => {
      const word = file.count === 1 ? 'occurrence' : 'occurrences';
      return `Replaced ${String(file.count)} ${word} in ${file.displayPath}`;
    })
    .join('\n');
}

export class EditTool implements IEditTool {
  declare readonly _serviceBrand: undefined;
  readonly name = 'Edit' as const;
  readonly description = editDescriptionTemplate;
  readonly parameters: Record<string, unknown> = toInputJsonSchema(EditInputSchema);

  constructor(
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IFileEditService private readonly editor: IFileEditService,
    @IAgentEnvironmentService private readonly environment: IAgentEnvironmentService,
    @ISessionWorkspaceContext private readonly workspaceCtx: ISessionWorkspaceContext,
    @ISessionSkillCatalog private readonly skillCatalog?: ISessionSkillCatalog,
    @IAgentPlanService private readonly planService?: IAgentPlanService,
  ) {}

  private workspaceConfig(view: EnvironmentWorkspaceView): WorkspaceConfig {
    return { workspaceDir: view.workDir, additionalDirs: view.additionalDirs };
  }

  async resolveExecution(args: EditInput): Promise<ToolExecution> {
    const items = normalizeEditItems(args);
    const first = items[0]!;
    const planChecks = await Promise.all(items.map((item) => this.planService?.resolveFile(item.path)));
    const needsWorkspace = planChecks.some((target) => target === undefined);

    let expectedGeneration: string | undefined;
    let workspaceEnv: EnvironmentWorkspaceView['host'] | undefined;
    let workspaceCfg: WorkspaceConfig | undefined;
    const resolved: ResolvedEditTarget[] = [];

    const resolveAll = async (resolutionLease?: Awaited<ReturnType<typeof acquireOrWhenReady>>) => {
      const view = resolutionLease !== undefined
        ? new EnvironmentWorkspaceView(resolutionLease.environment, {
            workDir: this.workspaceCtx.workDir,
            additionalDirs: [
              ...this.workspaceCtx.additionalDirs,
              ...(this.skillCatalog?.catalog.getSkillRoots() ?? []),
            ],
          })
        : undefined;
      if (resolutionLease !== undefined && view !== undefined) {
        expectedGeneration = pinnedGeneration(resolutionLease.environment);
        workspaceEnv = view.host;
        workspaceCfg = this.workspaceConfig(view);
      }
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        const planTarget = planChecks[i];
        if (planTarget !== undefined) {
          resolved.push({
            item,
            path: planTarget.path,
            isPlan: true,
            planDir: planTarget.environmentPath.dirname(planTarget.path),
            planPathClass: planTarget.pathClass,
          });
        } else {
          const target = await resolveToolPath(resolutionLease!.environment.fs!, item.path, {
            env: workspaceEnv!,
            shellPathBridge: view!.shellPathBridge,
            workspace: workspaceCfg!,
            operation: 'write',
          }, this.bootstrap);
          resolved.push({ item, path: target.path, isPlan: false, workspaceTarget: target });
        }
      }
    };

    if (needsWorkspace) {
      const resolutionLease = await acquireOrWhenReady(this.environment, ['fs']);
      try {
        await resolveAll(resolutionLease);
      } finally {
        resolutionLease.dispose();
      }
    } else {
      await resolveAll();
    }

    const uniqueTargets: ResolvedEditTarget[] = [];
    const seenPaths = new Set<string>();
    for (const target of resolved) {
      if (!seenPaths.has(target.path)) {
        seenPaths.add(target.path);
        uniqueTargets.push(target);
      }
    }

    const accesses: ToolAccesses = uniqueTargets.flatMap((target) =>
      target.isPlan
        ? ToolAccesses.readWriteFile(target.path)
        : ToolAccesses.file('readwrite', target.path, { requestedPath: target.workspaceTarget!.requestedPath }),
    );
    const description = uniqueTargets.length === 1
      ? `Editing ${uniqueTargets[0]!.item.path}`
      : `Editing ${String(uniqueTargets.length)} files`;
    const approvalRule = uniqueTargets.length === 1
      ? literalRulePattern(this.name, uniqueTargets[0]!.path)
      : undefined;

    return {
      accesses,
      description,
      display: {
        kind: 'file_io',
        operation: 'edit',
        path: resolved[0]!.path,
        before: first.old_string,
        after: first.new_string,
      },
      approvalRule,
      matchesRule: (ruleArgs, includeRequestedPath) => {
        const matchesTarget = (target: ResolvedEditTarget): boolean =>
          target.isPlan
            ? matchesPathRuleSubject(ruleArgs, target.path, {
                cwd: target.planDir!,
                pathClass: target.planPathClass!,
              })
            : matchesToolPathRule(ruleArgs, target.workspaceTarget!, includeRequestedPath, {
                cwd: workspaceCfg!.workspaceDir,
                pathClass: workspaceEnv!.pathClass,
                homeDir: workspaceEnv!.homeDir,
              });
        return includeRequestedPath === true
          ? uniqueTargets.some(matchesTarget)
          : uniqueTargets.every(matchesTarget);
      },
      execute: async () => {
        const planFsByPath = new Map<string, IHostFileSystem>();
        for (const target of uniqueTargets) {
          if (!target.isPlan) continue;
          const current = await this.planService?.resolveFile(target.path);
          if (current === undefined || current.path !== target.path) {
            return { isError: true, output: 'The active plan changed before execution. Retry the tool call.' };
          }
          planFsByPath.set(target.path, current.fs);
        }
        if (!needsWorkspace) {
          return this.executionBatch(resolved.map(toFileEditInput), (path) => planFsByPath.get(path)!);
        }
        const lease = await acquireOrWhenReady(this.environment, ['fs']);
        try {
          if (expectedGeneration !== undefined && lease.environment.identity.generation !== expectedGeneration) {
            return { isError: true, output: 'Environment changed before execution. Retry the tool call.' };
          }
          for (const target of uniqueTargets) {
            if (!target.isPlan) await target.workspaceTarget!.assertUnchanged(lease.environment.fs!);
          }
          const resolveFs: FileEditFsResolver = planFsByPath.size === 0
            ? lease.environment.fs!
            : (path) => planFsByPath.get(path) ?? lease.environment.fs!;
          return await this.executionBatch(resolved.map(toFileEditInput), resolveFs);
        } finally {
          lease.dispose();
        }
      },
    };
  }

  private async executionBatch(
    inputs: readonly FileEditInput[],
    fs: FileEditFsResolver,
  ): Promise<ExecutableToolResult> {
    const result = await this.editor.editBatch(inputs, fs);
    if (!result.ok) {
      return { isError: true, output: result.error };
    }
    return {
      output: formatEditSummary(result.files),
      note: '<system>Applied; do not re-read.</system>',
    };
  }
}

function toFileEditInput(target: ResolvedEditTarget): FileEditInput {
  return {
    path: target.path,
    displayPath: target.item.path,
    old_string: target.item.old_string,
    new_string: target.item.new_string,
    replace_all: target.item.replace_all ?? false,
  };
}

registerAgentToolService(IEditTool, EditTool, {
  name: 'Edit',
  domain: 'edit',
  userConfigurable: true,
  requiredEnvironmentCapabilities: ['fs'],
});

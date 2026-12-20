import { LifecycleScope } from '#/app/scopes';

import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { unwrapErrorCause } from '#/_base/errors/errors';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';

import { EditService } from './editService';
import {
  type FileEditBatchResult,
  type FileEditFsResolver,
  type FileEditInput,
  type FileEditResult,
  IFileEditService,
} from './fileEdit';
import { TextModel } from './textModel';

export class FileEditService implements IFileEditService {
  declare readonly _serviceBrand: undefined;

  private readonly editor: EditService;

  constructor(@IHostFileSystem private readonly fs: IHostFileSystem) {
    this.editor = new EditService();
  }

  async edit(input: FileEditInput, fs: IHostFileSystem = this.fs): Promise<FileEditResult> {
    const result = await this.editBatch([input], fs);
    if (!result.ok) return result;
    return { ok: true, count: result.files[0]?.count ?? 0 };
  }

  async editBatch(
    inputs: readonly FileEditInput[],
    fs: FileEditFsResolver = this.fs,
  ): Promise<FileEditBatchResult> {
    const resolveFs = typeof fs === 'function' ? fs : () => fs;
    const staged = new Map<
      string,
      { rawContent: string; displayPath: string; count: number; fs: IHostFileSystem }
    >();
    for (let i = 0; i < inputs.length; i += 1) {
      const input = inputs[i]!;
      const prefix = inputs.length > 1 ? `Edit ${String(i + 1)} (${input.displayPath}): ` : '';
      if (input.old_string === input.new_string) {
        return {
          ok: false,
          error: `${prefix}No changes to make: old_string and new_string are exactly the same.`,
        };
      }
      try {
        let entry = staged.get(input.path);
        if (entry === undefined) {
          const targetFs = resolveFs(input.path);
          const raw = await targetFs.readText(input.path, { errors: 'strict', preserveBOM: true });
          entry = { rawContent: raw, displayPath: input.displayPath, count: 0, fs: targetFs };
          staged.set(input.path, entry);
        }
        const model = new TextModel(entry.rawContent);
        const result = this.editor.apply(model, {
          path: input.displayPath,
          old_string: input.old_string,
          new_string: input.new_string,
          replace_all: input.replace_all,
        });
        if (!result.ok) {
          return { ok: false, error: `${prefix}${result.error}` };
        }
        entry.rawContent = result.rawContent;
        entry.count += result.count;
      } catch (error) {
        const code = (unwrapErrorCause(error) as { code?: unknown } | null)?.code;
        if (code === 'EISDIR') {
          return { ok: false, error: `${prefix}${input.displayPath} is not a file.` };
        }
        return {
          ok: false,
          error: `${prefix}${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    const files: { displayPath: string; count: number }[] = [];
    for (const [path, entry] of staged) {
      await entry.fs.writeText(path, entry.rawContent);
      files.push({ displayPath: entry.displayPath, count: entry.count });
    }
    return { ok: true, files };
  }
}

registerScopedService(
  LifecycleScope.App,
  IFileEditService,
  FileEditService,
  ScopeActivation.OnScopeCreated,
  'edit',
);

import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';

export interface FileEditInput {
  readonly path: string;
  readonly displayPath: string;
  readonly old_string: string;
  readonly new_string: string;
  readonly replace_all: boolean;
}

export type FileEditResult =
  | { readonly ok: true; readonly count: number }
  | { readonly ok: false; readonly error: string };

export interface FileEditBatchFileResult {
  readonly displayPath: string;
  readonly count: number;
}

export type FileEditBatchResult =
  | { readonly ok: true; readonly files: readonly FileEditBatchFileResult[] }
  | { readonly ok: false; readonly error: string };

export type FileEditFsResolver = IHostFileSystem | ((path: string) => IHostFileSystem);

export interface IFileEditService {
  readonly _serviceBrand: undefined;

  edit(input: FileEditInput, fs?: IHostFileSystem): Promise<FileEditResult>;
  editBatch(inputs: readonly FileEditInput[], fs?: FileEditFsResolver): Promise<FileEditBatchResult>;
}

export const IFileEditService: ServiceIdentifier<IFileEditService> =
  createDecorator<IFileEditService>('fileEditService');

import { z } from 'zod';

import { createDecorator } from '#/_base/di/instantiation';
import { type AgentTool } from '#/tool/toolContract';

export const GlobInputSchema = z.object({
  pattern: z.string(),
  head_limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  path: z.string().optional(),
  include_ignored: z.boolean().optional(),
  include_dirs: z.boolean().optional(),
});

export type GlobInput = z.infer<typeof GlobInputSchema>;

export const DEFAULT_HEAD_LIMIT = 100;

export const WINDOWS_PATH_HINT =
  '\n\nWindows note: the `path` argument accepts both Windows paths ' +
  '(e.g. `C:\\Users\\foo`) and POSIX-style paths (e.g. `/c/Users/foo`). Matched paths are ' +
  'returned in Windows backslash form; convert them to forward slashes before ' +
  'using them in a Bash command.';

export interface IGlobTool extends AgentTool<GlobInput> { readonly _serviceBrand: undefined }
export const IGlobTool = createDecorator<IGlobTool>('globTool');

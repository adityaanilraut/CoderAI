import { z } from 'zod';

import { createDecorator } from '#/_base/di/instantiation';
import { type AgentTool } from '#/tool/toolContract';

export const WriteInputSchema = z.object({
  path: z.string(),
  content: z.string(),
  mode: z.enum(['overwrite', 'append']).optional(),
});

export const WriteOutputSchema = z.object({
  bytesWritten: z.number().int().nonnegative(),
});

export type WriteInput = z.infer<typeof WriteInputSchema>;
export type WriteOutput = z.infer<typeof WriteOutputSchema>;

export interface IWriteTool extends AgentTool<WriteInput> { readonly _serviceBrand: undefined }
export const IWriteTool = createDecorator<IWriteTool>('writeTool');

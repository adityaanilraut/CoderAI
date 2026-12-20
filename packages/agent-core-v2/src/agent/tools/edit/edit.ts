import { z } from 'zod';

import { createDecorator } from '#/_base/di/instantiation';
import { type AgentTool } from '#/tool/toolContract';

export const EditItemSchema = z.object({
  path: z.string(),
  old_string: z.string().min(1),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
});

export type EditItem = z.infer<typeof EditItemSchema>;

export const EditInputSchema = z
  .object({
    path: z.string().optional(),
    old_string: z.string().min(1).optional(),
    new_string: z.string().optional(),
    replace_all: z.boolean().optional(),
    edits: z.array(EditItemSchema).min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.edits !== undefined) return;
    if (val.path === undefined || val.old_string === undefined || val.new_string === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide either edits:[...] or path, old_string, and new_string.',
      });
    }
  });

export type EditInput = z.infer<typeof EditInputSchema>;

export interface IEditTool extends AgentTool<EditInput> {
  readonly _serviceBrand: undefined;
}
export const IEditTool = createDecorator<IEditTool>('editTool');

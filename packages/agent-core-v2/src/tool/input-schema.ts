import { z } from 'zod';

export interface InputJsonSchemaOptions {
  readonly omit?: readonly string[];
}

export function toInputJsonSchema(
  schema: z.ZodType,
  options?: InputJsonSchemaOptions,
): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
  }) as Record<string, unknown>;
  delete jsonSchema['$schema'];
  if (options?.omit?.length) {
    const props = jsonSchema['properties'];
    if (typeof props === 'object' && props !== null && !Array.isArray(props)) {
      for (const key of options.omit) {
        delete (props as Record<string, unknown>)[key];
      }
    }
    const required = jsonSchema['required'];
    if (Array.isArray(required)) {
      const filtered = required.filter((key) => typeof key !== 'string' || !options.omit!.includes(key));
      if (filtered.length > 0) jsonSchema['required'] = filtered;
      else delete jsonSchema['required'];
    }
  }
  compactAndCloseObjectNodes(jsonSchema);
  if (
    jsonSchema['type'] === undefined &&
    (jsonSchema['anyOf'] !== undefined || jsonSchema['oneOf'] !== undefined)
  ) {
    jsonSchema['type'] = 'object';
  }
  return jsonSchema;
}

function compactAndCloseObjectNodes(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) compactAndCloseObjectNodes(item);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const node = value as Record<string, unknown>;
  if (node['minimum'] === Number.MIN_SAFE_INTEGER) delete node['minimum'];
  if (node['maximum'] === Number.MAX_SAFE_INTEGER) delete node['maximum'];
  if (node['type'] === 'object' && node['additionalProperties'] === undefined) {
    node['additionalProperties'] = false;
  }
  for (const child of Object.values(node)) {
    compactAndCloseObjectNodes(child);
  }
}

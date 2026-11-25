import type { PromptSkillActivation } from '@coderai/sdk';
/** Upstream token boundaries: whitespace before slash, no paths or URLs, deduplicate in input order. */
export function inlineSkillActivations(text: string, skills: ReadonlyMap<string, string | PromptSkillActivation>): PromptSkillActivation[] {
  const seen = new Set<string>();
  const result: PromptSkillActivation[] = [];
  for (const token of text.matchAll(/\s\/(\S+)/g)) {
    const command = token[1]!;
    if (command.includes('/')) continue;
    const skill = skills.get(command) ?? skills.get(`skill:${command}`) ?? (command.startsWith('skill:') ? skills.get(command.slice(6)) : undefined);
    if (!skill) continue;
    const activation = typeof skill === 'string' ? { name: skill } : skill;
    const key = JSON.stringify([activation.name, activation.path]);
    if (seen.has(key)) continue;
    seen.add(key); result.push(activation);
  }
  return result;
}

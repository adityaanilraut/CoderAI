import { basename } from 'node:path';
import type { PromptSkillActivation, SkillSummary } from '@coderai/sdk';

export type SkillCommand = { name: string; description?: string; skillName: string; activation: PromptSkillActivation };

export function skillSourceLabel(skill: SkillSummary): string {
  if (skill.pluginId) return `Plugin ${skill.pluginId}`;
  if (skill.source === 'extra') return skill.workspaceDir ? `Workspace ${skill.workspaceDir}` : `Additional root ${skill.path}`;
  if (skill.source === 'builtin') return 'Built-in';
  return skill.source === 'project' ? 'Project' : 'User';
}

export function availableSkillCommands(skills: readonly SkillSummary[], reserved: ReadonlySet<string>): SkillCommand[] {
  const eligible = skills.filter(skill => (!skill.scopes || skill.scopes.includes('tui')) && (!skill.type || ['prompt', 'inline', 'flow'].includes(skill.type)));
  const bareNames = new Map<string, number>();
  const variants = new Map<string, SkillSummary[]>();
  for (const skill of eligible) {
    const name = skill.name.toLowerCase();
    const bare = skill.pluginId ? name.slice(skill.pluginId.length + 1) : name;
    bareNames.set(bare, (bareNames.get(bare) ?? 0) + 1);
    const group = variants.get(name) ?? [];
    if (!group.some(item => item.path === skill.path)) group.push(skill);
    variants.set(name, group);
  }
  const commandName = (skill: SkillSummary) => skill.source === 'builtin' || skill.isSubSkill ? skill.name : `skill:${skill.name}`;
  const used = new Set([...reserved, ...eligible.map(skill => commandName(skill).toLowerCase())]);
  const commands: SkillCommand[] = [];
  for (const group of variants.values()) {
    const first = group[0]!;
    const command = commandName(first);
    const bare = first.pluginId ? first.name.slice(first.pluginId.length + 1) : first.name;
    const collisions = (bareNames.get(bare.toLowerCase()) ?? 0) > 1;
    const describe = (skill: SkillSummary) => [collisions || group.length > 1 ? skillSourceLabel(skill) : '', skill.description].filter(Boolean).join(' · ');
    if (!reserved.has(command.toLowerCase())) {
      commands.push({ name: command, description: group.length > 1 ? 'Uses skill precedence' : describe(first), skillName: first.name, activation: { name: first.name } });
    }
    if (group.length < 2) continue;
    for (const skill of group) {
      const source = skill.pluginId ?? (skill.source === 'extra' ? basename(skill.workspaceDir ?? '') || 'workspace' : skill.source);
      const suffix = source.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
      const alias = `skill:${skill.name}@${suffix}`;
      let name = alias;
      for (let index = 2; used.has(name.toLowerCase()); index++) name = `${alias}-${index}`;
      used.add(name.toLowerCase());
      commands.push({ name, description: describe(skill), skillName: skill.name, activation: { name: skill.name, path: skill.path } });
    }
  }
  return commands;
}

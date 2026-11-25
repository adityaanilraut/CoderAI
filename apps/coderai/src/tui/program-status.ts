import { createHash } from 'node:crypto';
import type { Event } from '@coderai/sdk';
import type { ProgramStatus } from '@coderai/pi-tui';

type State = ProgramStatus['state'];
type Wait = NonNullable<ProgramStatus['kind']>;
const running = new Set(['running', 'suspended', 'backgrounded', 'pending']);
const failed = new Set(['failed', 'timed_out', 'lost']);

export class SessionProgramStatus {
  private main: State = 'idle';
  private readonly agents = new Map<string, State>();
  private readonly pending = new Map<symbol, { agent: string; kind: Wait }>();
  private readonly reported = new Map<string, string>();

  constructor(private readonly write: (status: ProgramStatus) => void) {}

  reset(): void {
    this.write({ state: 'clear' });
    this.main = 'idle';
    this.agents.clear(); this.pending.clear(); this.reported.clear();
    this.report('main');
  }

  handle(event: Event): void {
    if (event.agentId !== 'main') return;
    if (event.type === 'turn.started') {
      for (const [agent, state] of this.agents) {
        if (state === 'done' || state === 'error') this.clearAgent(agent);
      }
      this.main = 'working';
    } else if (event.type === 'turn.ended') {
      this.main = event.continuation === 'turn' ? 'working' : event.reason === 'failed' ? 'error' : 'done';
    } else return;
    this.report('main');
  }

  updateAgent(agentId: string, status: string): void {
    if (agentId === 'main') return;
    this.agents.set(agentId, running.has(status) ? 'working' : failed.has(status) ? 'error' : 'done');
    this.report(agentId);
    if (this.agents.size > 128) {
      const old = [...this.agents].find(([id, state]) => id !== agentId && (state === 'done' || state === 'error'));
      if (old) this.clearAgent(old[0]);
    }
  }

  wait(agent: string, kind: Wait): () => void {
    const token = Symbol();
    this.pending.set(token, { agent, kind });
    this.report(agent); this.report('main');
    return () => {
      if (!this.pending.delete(token)) return;
      this.report(agent); this.report('main');
    };
  }

  private id(agent: string): string {
    return `agent/${createHash('sha256').update(agent).digest('hex').slice(0, 24)}`;
  }

  private clearAgent(agent: string): void {
    this.agents.delete(agent); this.reported.delete(agent);
    this.write({ id: this.id(agent), state: 'clear' });
  }

  private report(agent: string): void {
    const root = agent === 'main';
    const waits = [...this.pending.values()];
    const wait = waits.find(item => item.agent === agent) ?? (root ? waits[0] : undefined);
    const state = wait ? 'blocked' : root ? this.main : this.agents.get(agent) ?? 'working';
    const key = `${state}:${wait?.kind ?? ''}`;
    if (this.reported.get(agent) === key) return;
    this.reported.set(agent, key);
    this.write({ app: 'coderai', id: root ? undefined : this.id(agent), title: root ? 'CoderAI' : 'Subagent', state, kind: wait?.kind });
  }
}

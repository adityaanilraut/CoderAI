import type { ToolInputDisplay } from '#/tool/toolInputDisplay';

export type ApprovalScope = 'session' | 'project' | 'user';

export type ApprovalDecision = 'approved' | 'rejected' | 'cancelled';

export interface ApprovalRequest {
  readonly id?: string;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly turnId?: number;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly action: string;
  readonly display: ToolInputDisplay;
  readonly persistentScopes?: readonly Exclude<ApprovalScope, 'session'>[];
}

export interface ApprovalResponse {
  readonly decision: ApprovalDecision;
  readonly scope?: ApprovalScope;
  readonly feedback?: string;
  readonly selectedLabel?: string;
}

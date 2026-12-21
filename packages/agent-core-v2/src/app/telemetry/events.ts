export type TelemetryEventName = string;
export type TelemetryEventPayload<K extends TelemetryEventName = TelemetryEventName> =
  Record<string, unknown>;
export type StrictPropertyCheck<_T, E> = Record<string, unknown> & E;

// Minimal type stubs for callers referencing upstream event types.
export type AgentsMdReminderShownEvent = Record<string, unknown>;
export type CompactionFailedEvent = Record<string, unknown>;
export type CompactionFinishedEvent = Record<string, unknown>;
export type ApiErrorEvent = Record<string, unknown>;
export type CacheBreakDetectedEvent = Record<string, unknown>;
export type TurnEndedEvent = Record<string, unknown>;
export type TurnInterruptedEvent = Record<string, unknown>;
export type TurnStartedEvent = Record<string, unknown>;
export type VideoUploadEvent = Record<string, unknown>;
export type ToolCallDedupDetectedEvent = Record<string, unknown>;
export type ToolCallRepeatEvent = Record<string, unknown>;
export type ToolCallTurnRepeatEvent = Record<string, unknown>;
export type ToolCallEvent = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type QuestionAnsweredEvent = any;
export type QuestionDismissedEvent = Record<string, unknown>;
export type PromptCacheProbeEvent = Record<string, unknown>;
export type PluginToggleEvent = Record<string, unknown>;
export type SessionIndexDegradedEvent = any;
export type CronDeletedEvent = Record<string, unknown>;
export type CronScheduledEvent = Record<string, unknown>;
export type GoalBudgetProperties = Record<string, unknown>;
export type NotifyUserNudgeShownEvent = Record<string, unknown>;
export type PlanResolvedEvent = Record<string, unknown>;
export type PlanSubmittedEvent = Record<string, unknown>;
export type PredictionGeneratedEvent = Record<string, unknown>;
export type SwarmModeTransitionEvent = Record<string, unknown>;
export type TodoReminderShownEvent = Record<string, unknown>;
export type TodoListWrittenEvent = Record<string, unknown>;
export type SessionEndedEvent = Record<string, unknown>;
export type SessionTitleGenerationFinishedEvent = Record<string, unknown>;
export type SubagentCreatedEvent = Record<string, unknown>;

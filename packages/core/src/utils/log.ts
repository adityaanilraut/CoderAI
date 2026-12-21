export type LogContext = Record<string, unknown>;

export type LogArgs = [message: string] | [context: LogContext, message: string];

export interface LogImpl {
  debug(...args: LogArgs): void;
  info(...args: LogArgs): void;
  warn(...args: LogArgs): void;
  error(...args: LogArgs): void;
}

const noop = (): void => {};

export const log: LogImpl = { debug: noop, info: noop, warn: noop, error: noop };

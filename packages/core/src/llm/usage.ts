export interface TokenUsage {
  inputOther: number;
  output: number;
  inputCacheRead?: number;
  inputCacheCreation: number;
  reasoningTokens?: number;
  raw?: Record<string, unknown>;
}

export function emptyUsage(): TokenUsage {
  return { inputOther: 0, output: 0, inputCacheCreation: 0 };
}

export function inputTotal(usage: TokenUsage): number | undefined {
  if (
    usage.inputCacheRead === undefined &&
    usage.inputOther === 0 &&
    usage.inputCacheCreation === 0 &&
    usage.output === 0
  ) {
    return undefined;
  }
  return usage.inputOther + (usage.inputCacheRead ?? 0) + usage.inputCacheCreation;
}

export function grandTotal(usage: TokenUsage): number | undefined {
  const input = inputTotal(usage);
  return input === undefined ? undefined : input + usage.output;
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const reasoningTokens =
    a.reasoningTokens === undefined && b.reasoningTokens === undefined
      ? undefined
      : (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  return {
    inputOther: a.inputOther + b.inputOther,
    output: a.output + b.output,
    inputCacheRead:
      a.inputCacheRead === undefined || b.inputCacheRead === undefined
        ? undefined
        : a.inputCacheRead + b.inputCacheRead,
    inputCacheCreation: a.inputCacheCreation + b.inputCacheCreation,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

export function mergeUsagePatch(
  base: TokenUsage | undefined,
  patch: Partial<TokenUsage>,
): TokenUsage {
  const reasoningTokens = patch.reasoningTokens ?? base?.reasoningTokens;
  return {
    inputOther: patch.inputOther ?? base?.inputOther ?? 0,
    output: patch.output ?? base?.output ?? 0,
    inputCacheRead: patch.inputCacheRead ?? base?.inputCacheRead,
    inputCacheCreation: patch.inputCacheCreation ?? base?.inputCacheCreation ?? 0,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

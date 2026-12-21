export { CoderaiHarness } from '#/coderai-harness';
export type { CoderaiHarnessEnvironmentOptions } from '#/coderai-harness';
export { Session } from '#/session';
export {
  createCoderaiHarness,
  SDKRpcClientV2,
  type SDKRpcClientV2Options,
} from '#/sdk-rpc-client-v2';
export { SDKRpcClientBase } from '#/rpc';
export type { ConfigSectionChange } from '#/rpc';

export { RegistryImportError } from '#/catalog';

export {
  ErrorCodes,
  CoderaiError,
  type CoderaiErrorCode,
  type CoderaiErrorInfo,
  type CoderaiErrorOptions,
  type CoderaiErrorPayload,
  CODERAI_ERROR_INFO,
  fromCoderaiErrorPayload,
  isCoderaiError,
  toCoderaiErrorPayload,
} from '#/errors';

export {
  log,
  resolveGlobalLogPath,
} from '#/logging/index';
export { resolveCoderaiHome } from '@coderai/agent-core-v2';
export { sameDir } from '@coderai/agent-core-v2/_base/utils/workdir-slug';
export type { LogContext, LogLevel, LogPayload, Logger } from '#/logging/index';

export { effectiveModelAlias, loadRuntimeConfigSafe } from '#/config/index';
export { resolveConfigPath } from '@coderai/agent-core-v2';
export { limitAgentReplayByTurns } from '#/replay';
export { parseAgentFileText, resolveAgentPath } from '@coderai/agent-core-v2';

export {
  buildImageCompressionCaption,
  buildUnsupportedImageNotice,
  gateImageFormatParts,
  isModelAcceptedImageMime,
  normalizeImageMime,
  parseImageDataUrl,
  persistOriginalImage,
  sessionMediaOriginalsDir,
  IMAGE_BYTE_BUDGET,
  MAX_IMAGE_EDGE_PX,
} from '@coderai/agent-core-v2';
export { compressBase64ForModel, compressImageForModel, ImageLimits } from '#/image';
export type {
  CompressImageOptions,
  CompressImageResult,
  CompressBase64Result,
  ImageCompressionCaptionInput,
  ImageCompressionTelemetry,
} from '#/image';

export type {
  ExperimentalFeatureState,
  ExperimentalFlagMap,
  ExperimentalFlagSource,
  FlagDefinition,
  FlagDefinitionInput,
  FlagId,
  FlagSurface,
} from '#/flag';

export {
  mediaKindForPath,
  buildDaemonFileUrl,
  buildMediaPathTag,
  isDaemonFileUrl,
  matchSingleMediaPathTag,
  parseDaemonFileUrl,
} from '@coderai/agent-core-v2/agent/media/mediaRef';
export type {
  DaemonFileRef,
  MediaKind,
} from '@coderai/agent-core-v2/agent/media/mediaRef';

export * from '#/events';
export type * from '#/types';

export { detectFileType, MEDIA_SNIFF_BYTES } from '@coderai/agent-core-v2/agent/media/file-type';
export { McpServerConfigSchema } from '@coderai/agent-core-v2/mcpCore/config-schema';
export type { UserToolRegistration, UserToolHandler, ToolCallRequest, ToolCallResponse } from '#/interaction';

export type { TurnChanges, TurnFileDiff } from '#/types';

import type { ContentPart } from '@coderai/core/llm/message';
import { DEFAULT_INLINE_IMAGE_BYTE_BUDGET } from '@coderai/core/llm/protocol/kit/media';
import type { ITelemetryService } from '#/app/telemetry/telemetry';

import { sniffImageDimensions } from './file-type';
import {
  buildMalformedImageNotice,
  buildUnsupportedImageNotice,
  decodeBase64Prefix,
  isDataUrl,
  isModelAcceptedImageMime,
  normalizeImageMime,
  parseImageDataUrl,
  resolveEffectiveImageMime,
  unsupportedImageMimeFromUrl,
} from './image-format-policy';

export const MAX_IMAGE_EDGE_PX = 2000;
let configuredMaxImageEdgePx: number | undefined;

export function setConfiguredMaxImageEdgePx(value: number | undefined): void {
  configuredMaxImageEdgePx =
    value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function resolveMaxImageEdgePx(): number {
  return configuredMaxImageEdgePx ?? MAX_IMAGE_EDGE_PX;
}

export const IMAGE_BYTE_BUDGET = DEFAULT_INLINE_IMAGE_BYTE_BUDGET;
export const READ_IMAGE_BYTE_BUDGET = 256 * 1024;
let configuredReadImageByteBudget: number | undefined;

export function setConfiguredReadImageByteBudget(value: number | undefined): void {
  configuredReadImageByteBudget =
    value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function resolveReadImageByteBudget(): number {
  return configuredReadImageByteBudget ?? READ_IMAGE_BYTE_BUDGET;
}

export const MAX_IMAGE_DECODE_BYTES = 64 * 1024 * 1024;

export function isRecodableImage(_bytes: Uint8Array, _mimeType: string): boolean {
  return false;
}

export interface CompressImageOptions {
  readonly maxEdge?: number;
  readonly byteBudget?: number;
  readonly maxDecodeBytes?: number;
  readonly telemetry?: ITelemetryService;
  readonly telemetrySource?: string;
}

export interface CompressImageResult {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly changed: boolean;
  readonly originalByteLength: number;
  readonly finalByteLength: number;
}

export async function compressImageForModel(
  bytes: Uint8Array,
  mimeType: string,
  _options: CompressImageOptions = {},
): Promise<CompressImageResult> {
  const dims = sniffImageDimensions(bytes);
  return {
    data: bytes,
    mimeType,
    width: dims?.width ?? 0,
    height: dims?.height ?? 0,
    originalWidth: dims?.width ?? 0,
    originalHeight: dims?.height ?? 0,
    changed: false,
    originalByteLength: bytes.length,
    finalByteLength: bytes.length,
  };
}

export interface CompressBase64Result {
  readonly base64: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly changed: boolean;
  readonly originalByteLength: number;
  readonly finalByteLength: number;
}

export async function compressBase64ForModel(
  base64: string,
  mimeType: string,
  _options: CompressImageOptions = {},
): Promise<CompressBase64Result> {
  const approxBytes = Math.floor((base64.length * 3) / 4);
  return {
    base64,
    mimeType,
    width: 0,
    height: 0,
    originalWidth: 0,
    originalHeight: 0,
    changed: false,
    originalByteLength: approxBytes,
    finalByteLength: approxBytes,
  };
}

export interface CompressedContentParts {
  readonly parts: ContentPart[];
  readonly captions: readonly string[];
}

export function gateImageFormatParts(
  parts: readonly ContentPart[],
  providerType?: string,
): ContentPart[] {
  const out: ContentPart[] = [];
  for (const part of parts) {
    if (part.type === 'image_url') {
      const parsed = parseImageDataUrl(part.imageUrl.url);
      if (parsed === null) {
        if (isDataUrl(part.imageUrl.url)) {
          out.push({ type: 'text', text: buildMalformedImageNotice(part.imageUrl.url) });
          continue;
        }
        const extMime = unsupportedImageMimeFromUrl(part.imageUrl.url, providerType);
        if (extMime !== null) {
          out.push({
            type: 'text',
            text: buildUnsupportedImageNotice(extMime, part.imageUrl.url, providerType),
          });
          continue;
        }
        out.push(part);
        continue;
      }
      const effectiveMime = resolveEffectiveImageMime(
        parsed.mimeType,
        decodeBase64Prefix(parsed.base64),
      );
      if (!isModelAcceptedImageMime(effectiveMime, providerType)) {
        out.push({
          type: 'text',
          text: buildUnsupportedImageNotice(effectiveMime, undefined, providerType),
        });
        continue;
      }
      const canonicalUrl = `data:${normalizeImageMime(effectiveMime)};base64,${parsed.base64}`;
      if (part.imageUrl.url !== canonicalUrl) {
        out.push({ type: 'image_url', imageUrl: { ...part.imageUrl, url: canonicalUrl } });
        continue;
      }
    }
    out.push(part);
  }
  return out;
}

export async function compressImageContentParts(
  parts: readonly ContentPart[],
  options: CompressImageOptions & {
    readonly annotate?: CompressAnnotateOptions;
    readonly providerType?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<CompressedContentParts> {
  const { providerType, signal } = options;
  signal?.throwIfAborted();
  return { parts: gateImageFormatParts(parts, providerType), captions: [] };
}

export interface CompressAnnotateOptions {
  readonly persistOriginal?: (bytes: Uint8Array, mimeType: string) => Promise<string | null>;
}

export interface ImageCropRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CropImageOptions extends CompressImageOptions {
  readonly annotate?: CompressAnnotateOptions;
  readonly skipResize?: boolean;
}

export interface CropImageSuccess {
  readonly ok: true;
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly changed: boolean;
  readonly originalByteLength: number;
  readonly finalByteLength: number;
  readonly region: ImageCropRegion;
  readonly resized: boolean;
}

export interface CropImageFailure {
  readonly ok: false;
  readonly reason: string;
  readonly message: string;
  readonly error: string;
}

export type CropImageOutcome = CropImageSuccess | CropImageFailure;

export async function cropImageForModel(
  _bytes: Uint8Array,
  _mimeType: string,
  _region: ImageCropRegion,
  _options: CropImageOptions = {},
): Promise<CropImageOutcome> {
  return {
    ok: false,
    reason: 'unsupported',
    message: 'Image cropping was removed in the slimmed CLI build.',
    error: 'Image cropping was removed in the slimmed CLI build.',
  };
}

export interface ImageVariantDescription {
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly mimeType: string;
}

export interface ImageCompressionCaptionInput {
  readonly original: ImageVariantDescription;
  readonly final: ImageVariantDescription;
  readonly originalPath?: string | null;
}

export function buildImageCompressionCaption(input: ImageCompressionCaptionInput): string {
  return `<system>Image: ${formatByteSize(input.original.byteLength)} (${input.original.mimeType}).</system>`;
}

export interface ImageCompressionCaptionExtraction {
  readonly captions: readonly string[];
  readonly text: string;
}

export function extractImageCompressionCaptions(text: string): ImageCompressionCaptionExtraction {
  return { captions: [], text };
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${String(Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

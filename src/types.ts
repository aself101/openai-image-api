/**
 * OpenAI Image API Type Definitions
 *
 * Type definitions for the OpenAI Image API (`/v1/images/generations`,
 * `/v1/images/edits`) as served to the GPT Image model family.
 *
 * Scope decisions recorded here (3.0.0, 2026-09-20):
 * - DALL-E 2/3 were shut down by OpenAI on 2026-05-12 and are not modelled.
 *   The `/v1/images/variations` endpoint only ever accepted `dall-e-2`, so it
 *   is gone with them; likewise `response_format`, `style`, and URL responses.
 * - The Videos API (Sora 2) shuts down 2026-09-24 and is not modelled.
 *
 * Scope decisions recorded here (4.0.0, 2026-12-12):
 * - `gpt-image-1` (shut down 2026-10-23), `gpt-image-1-mini` and
 *   `gpt-image-1.5` (both 2026-12-01) are no longer modelled, on the DALL-E
 *   precedent: a shut-down model leaves the catalogue in the next major. An id
 *   the catalogue does not know can still be sent with `skipValidation`.
 * - `input_fidelity` stays in the request types although no catalogued model
 *   accepts it, so a caller who passes it gets a named client-side rejection
 *   rather than having it silently dropped.
 * - The Responses API image tool and the Videos API stay out of scope.
 */

import type { Logger } from 'winston';

// =============================================================================
// Model Types
// =============================================================================

/**
 * Canonical GPT Image model families. Constraints are keyed by family; dated
 * snapshots resolve to their family via MODEL_ALIASES.
 */
export type ImageModelFamily =
  'gpt-image-2.6-sunburst' | 'gpt-image-2.6-flare' | 'gpt-image-2.5-sunburst' | 'gpt-image-2.5-flare' | 'gpt-image-2';

/** Dated model snapshots accepted by the API. */
export type ImageModelSnapshot =
  'gpt-image-2.5-sunburst-2026-09-08' | 'gpt-image-2.5-flare-2026-09-08' | 'gpt-image-2-2026-04-21';

/** Any model identifier this package will send to the API. */
export type ImageModel = ImageModelFamily | ImageModelSnapshot;

/** Log level options */
export type LogLevel = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR';

// =============================================================================
// Parameter Enumerations
// =============================================================================

/** Rendering quality. `xhigh` and `max` are accepted only by the 2.5 and 2.6 models. */
export type ImageQuality = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Background handling. `transparent` requires `png` or `webp` output. */
export type ImageBackground = 'auto' | 'transparent' | 'opaque';

/**
 * Encoded output format. `gif` (animated) and `svg` (vector) are accepted only
 * by the 2.6 models, and each needs access OpenAI grants separately (the GIF
 * preview; SVG project access). Both arrive base64-encoded in `b64_json` like
 * raster output; decode and save with the matching extension.
 */
export type ImageOutputFormat = 'png' | 'jpeg' | 'webp' | 'gif' | 'svg';

/**
 * How much computation the model spends planning the image, independently of
 * rendering `quality`. Accepted by the 2.6 models; they default to `high`.
 */
export type ImageComplexity = 'low' | 'medium' | 'high';

/** Reasoning effort for the model that authors SVG output */
export type SvgReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * SVG authoring options, valid only with `output_format: 'svg'`.
 *
 * Supply `model` only when your project has SVG model selection enabled;
 * otherwise omit the whole object. The top-level `model` still selects the
 * image model that renders the reference image the SVG is traced from.
 */
export interface SvgOptions {
  /** Author model id (requires SVG model selection on the project) */
  model?: string;
  /** Reasoning settings for the author; omitted uses the author model's default */
  reasoning?: { effort?: SvgReasoningEffort | null } | null;
}

/**
 * An edit input that is not a local file: an image already uploaded to the
 * Files API, or a URL (http(s), or a base64 `data:` URL; markup's reference text says HTTPS). Exactly one of the
 * two fields. A request whose inputs are references is sent as JSON; a
 * request whose inputs are local paths is sent as multipart. The two cannot be
 * mixed in one request.
 */
export type ImageReference = { file_id: string; image_url?: never } | { image_url: string; file_id?: never };

/** One edit input: a local file path (uploaded as multipart) or a reference */
export type EditImageInput = string | ImageReference;

/** Content-moderation strictness */
export type ImageModeration = 'auto' | 'low';

/**
 * How strongly edits preserve input-image detail. Accepted only by the
 * gpt-image-1.x models, all of which are shut down; gpt-image-2, 2.5 and 2.6
 * reject it and always process inputs at high fidelity.
 */
export type InputFidelity = 'high' | 'low';

// =============================================================================
// API Constructor Options
// =============================================================================

/** Configuration options for API class initialization */
export interface APIOptions {
  /** OpenAI API key. If null/undefined, reads from environment */
  apiKey?: string | null;
  /** API base URL (default: https://api.openai.com) */
  baseUrl?: string;
  /**
   * Logging level (default: WARNING). Through 2.x the default was INFO, so
   * every request wrote progress lines to the host process's stdout; a
   * library should not do that unasked. The CLI passes INFO explicitly.
   */
  logLevel?: LogLevel;
  /** Minimum milliseconds between API requests (default: 1000) */
  rateLimitDelay?: number;
  /**
   * Per-request timeout in milliseconds (default: 180000).
   *
   * Image generation is slow: the guide states complex prompts can take up to
   * two minutes, and `max` quality at 4K sizes runs longer. The 30 s default
   * shipped in 2.1.0 aborted ordinary high-quality requests.
   */
  requestTimeout?: number;
  /**
   * Send requests without the client-side constraint check (default: false).
   *
   * The constraint tables are a transcription of OpenAI's reference on a
   * given date. When OpenAI adds a model or loosens a limit, this package
   * refuses the request before the network until a release catches up. Set
   * this to let the API be the judge: unknown model ids and out-of-table
   * parameters are sent as-is and the API's own error comes back.
   */
  skipValidation?: boolean;
}

// =============================================================================
// Image Generation Types
// =============================================================================

/** Parameters shared by generation and edit requests */
export interface CommonImageParams {
  /**
   * Model to use. Default: gpt-image-2.6-flare for generation,
   * gpt-image-2.6-sunburst for edits (the API's own edit default).
   */
  model?: ImageModel;
  /**
   * Image size as `WIDTHxHEIGHT` or `auto`.
   *
   * Every catalogued model: any size with both edges divisible by 16, aspect
   * ratio between 1:3 and 3:1, no edge above 3840 px, and total pixels between
   * 655,360 and 8,294,400, plus the standard sizes. On gpt-image-2 and 2.5,
   * resolutions above 2560x1440 are experimental. With `output_format: 'gif'`
   * the size is per frame: `auto` or any multiple-of-16 `WIDTHxHEIGHT`, within
   * a per-model GIF budget the API enforces.
   */
  size?: string;
  /** Rendering quality (default: auto) */
  quality?: ImageQuality;
  /** Number of images to generate, 1-10 (default: 1) */
  n?: number;
  /** Background handling (default: auto) */
  background?: ImageBackground;
  /** Output encoding (default: png) */
  output_format?: ImageOutputFormat;
  /** Compression 0-100 for jpeg/webp output (default: 100) */
  output_compression?: number;
  /** Moderation strictness (default: auto) */
  moderation?: ImageModeration;
  /** Planning effort, independent of quality (2.6 models; default high) */
  complexity?: ImageComplexity;
  /** GIF frames, 2-16 (default 9). Only with `output_format: 'gif'`. */
  frame_count?: number;
  /**
   * Delay per GIF frame in ms, at least 20 (default 200), rounded to 10 ms.
   * Only with `output_format: 'gif'`.
   */
  frame_duration_ms?: number;
  /** SVG authoring options. Only with `output_format: 'svg'`. */
  svg?: SvgOptions;
  /**
   * Stable, privacy-preserving end-user identifier for safety monitoring, at
   * most 128 characters. Hash a username or email rather than sending it.
   * Takes precedence over `user` when non-empty.
   */
  safety_identifier?: string;
  /**
   * End-user identifier for abuse monitoring.
   * @deprecated OpenAI deprecated `user` on the Image API; use `safety_identifier`.
   * Still sent when given, and the API uses it when `safety_identifier` is empty.
   */
  user?: string;
}

/** Parameters for image generation */
export interface GenerateImageParams extends CommonImageParams {
  /** Text description of desired image (required, max 32,000 characters) */
  prompt: string;
}

/** Parameters for image editing */
export interface EditImageParams extends CommonImageParams {
  /**
   * Input image(s), up to 16: local file paths (sent as multipart) or
   * references to uploaded files / URLs (sent as JSON). Not both in one request.
   */
  image: EditImageInput | EditImageInput[];
  /** Text description of desired edit (required) */
  prompt: string;
  /** Mask image (optional). Transparent areas mark the edit region. Not with `markup`. */
  mask?: EditImageInput;
  /**
   * Markup-guided edit (2.5 and 2.6 models): a transparent PNG annotation layer
   * overlaid on the first input image, the same width and height, showing
   * where the change goes. Describe the change in `prompt`. Not with `mask`.
   */
  markup?: EditImageInput;
  /** Input fidelity. No catalogued model accepts it (gpt-image-1.x only). */
  input_fidelity?: InputFidelity;
}

/** Additional parameters accepted by streaming requests */
export interface StreamParams {
  /**
   * Number of partial images to emit before the final one (0-3, default 0).
   * Each partial image costs an additional 100 image output tokens. The final
   * image may arrive before all requested partials if generation is fast.
   */
  partial_images?: number;
}

/** Parameters for streaming image generation */
export type StreamImageParams = GenerateImageParams & StreamParams;

/** Parameters for streaming image editing */
export type StreamEditImageParams = EditImageParams & StreamParams;

/** Individual image data in API response */
export interface ImageData {
  /** Base64 encoded image data. GPT Image models always return base64. */
  b64_json?: string;
  /** Revised prompt, when the model rewrote the input */
  revised_prompt?: string;
}

/** Token breakdown by modality */
export interface TokenDetails {
  /** Image tokens */
  image_tokens?: number;
  /** Text tokens */
  text_tokens?: number;
}

/** Usage information in API response */
export interface UsageInfo {
  /** Total tokens used */
  total_tokens?: number;
  /** Input tokens used (text prompt plus any input images) */
  input_tokens?: number;
  /** Output tokens used */
  output_tokens?: number;
  /** Input token breakdown */
  input_tokens_details?: TokenDetails;
  /** Output token breakdown */
  output_tokens_details?: TokenDetails;
}

/** Token usage for SVG authoring, reported apart from image rendering usage */
export interface SvgUsage {
  /** Author model that wrote the SVG */
  model: string;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
}

/** Image generation / edit API response */
export interface ImageResponse {
  /** Unix timestamp when response was created */
  created: number;
  /** Array of generated image data */
  data: ImageData[];
  /**
   * Model that served the request. The API may return a dated id: requesting
   * `gpt-image-2` returns `gpt-image-2-2026-04-21`.
   */
  model?: string;
  /** Effective safety identifier: `safety_identifier` if sent, else `user` */
  safety_identifier?: string | null;
  /** Token usage (image rendering) */
  usage?: UsageInfo;
  /** Token usage for SVG authoring, on `output_format: 'svg'` responses */
  svg_usage?: SvgUsage;
  /** Output format used */
  output_format?: ImageOutputFormat;
  /** Quality used */
  quality?: ImageQuality;
  /** Size used */
  size?: string;
  /** Background used */
  background?: ImageBackground;
}

// =============================================================================
// Streaming Event Types
// =============================================================================

/** Fields common to every image streaming event */
interface ImageStreamEventBase {
  /** Base64 encoded image data (partial or final) */
  b64_json: string;
  /** Background setting in effect */
  background?: ImageBackground;
  /** Unix timestamp when the event was created */
  created_at: number;
  /** Output format in effect */
  output_format?: ImageOutputFormat;
  /** Quality setting in effect */
  quality?: ImageQuality;
  /** Size in effect */
  size?: string;
  /** Monotonic position of this event within the stream */
  sequence_number?: number;
}

/** Fields the reference lists on completed events only */
interface ImageStreamCompletedFields {
  /** Token usage for the request */
  usage?: UsageInfo;
  /** Model that served the request (may be a dated id) */
  model?: string;
  /** Effective safety identifier: `safety_identifier` if sent, else `user` */
  safety_identifier?: string | null;
}

/** Partial frame emitted during generation */
export interface ImageGenerationPartialImageEvent extends ImageStreamEventBase {
  type: 'image_generation.partial_image';
  /** 0-based index of this partial frame */
  partial_image_index: number;
}

/** Final image emitted when generation completes */
export interface ImageGenerationCompletedEvent extends ImageStreamEventBase, ImageStreamCompletedFields {
  type: 'image_generation.completed';
}

/** Partial frame emitted during an edit */
export interface ImageEditPartialImageEvent extends ImageStreamEventBase {
  type: 'image_edit.partial_image';
  /** 0-based index of this partial frame */
  partial_image_index: number;
}

/** Final image emitted when an edit completes */
export interface ImageEditCompletedEvent extends ImageStreamEventBase, ImageStreamCompletedFields {
  type: 'image_edit.completed';
}

/** Any event from a streaming generation request */
export type ImageGenerationStreamEvent = ImageGenerationPartialImageEvent | ImageGenerationCompletedEvent;

/** Any event from a streaming edit request */
export type ImageEditStreamEvent = ImageEditPartialImageEvent | ImageEditCompletedEvent;

/** Any image streaming event */
export type ImageStreamEvent = ImageGenerationStreamEvent | ImageEditStreamEvent;

/** Partial-image event of either kind */
export type ImagePartialImageEvent = ImageGenerationPartialImageEvent | ImageEditPartialImageEvent;

/** Callbacks for the convenience streaming wrappers */
export interface StreamHandlers {
  /** Invoked for each partial frame, in index order */
  onPartialImage?: (event: ImagePartialImageEvent) => void | Promise<void>;
}

/** A raw Server-Sent Event as parsed off the wire */
export interface RawSSEEvent {
  /** `event:` field, if present */
  event?: string;
  /** Concatenated `data:` lines */
  data: string;
}

// =============================================================================
// Model Constraints
// =============================================================================

/** Range constraint with min/max values */
export interface RangeConstraint {
  min: number;
  max: number;
}

/**
 * Free-form size rules for models that accept arbitrary WIDTHxHEIGHT strings.
 * Values are those published in the API reference for gpt-image-2 / 2.5.
 */
export interface FlexibleSizeConstraint {
  /** Both edges must be divisible by this */
  multipleOf: number;
  /** Neither edge may exceed this */
  maxEdge: number;
  /** Long edge / short edge may not exceed this */
  maxAspectRatio: number;
  /** Total pixel count bounds */
  pixels: RangeConstraint;
  /** Resolutions with more pixels than this are documented as experimental */
  experimentalAbovePixels: number;
}

/** Values a model is not documented to accept and not documented to refuse */
export interface ProvisionalConstraints {
  /** Complexity levels sent with a warning */
  complexity?: ImageComplexity[];
  /** Output formats sent with a warning */
  outputFormats?: ImageOutputFormat[];
  /** GIF limits applied when a provisional `gif` is sent */
  gif?: GifConstraint;
}

/** GIF output limits a model publishes */
export interface GifConstraint {
  /** Frames per animation */
  frameCount: RangeConstraint;
  /**
   * Smallest per-frame delay in ms. The reference publishes only a minimum
   * (and an encoder cap of 655,350 ms); the guide's table says 20-2000. The
   * looser, reference bound is enforced and the API judges the rest.
   */
  frameDurationMinMs: number;
}

/** Image model parameter constraints */
export interface ImageModelConstraints {
  /**
   * Enumerated valid sizes. For flexible-size models these are the documented
   * standard sizes; any string passing `flexibleSize` is also valid.
   */
  sizes: string[];
  /** Free-form size rules, when the model accepts them */
  flexibleSize?: FlexibleSizeConstraint;
  /** Maximum prompt length in characters */
  promptMaxLength: number;
  /** Valid quality options */
  quality: ImageQuality[];
  /** Range for n parameter */
  n: RangeConstraint;
  /** Whether model supports editing */
  supportsEdit: boolean;
  /** Valid backgrounds */
  backgrounds: ImageBackground[];
  /** Valid output formats */
  outputFormats: ImageOutputFormat[];
  /** Compression range */
  outputCompression: RangeConstraint;
  /** Partial images range */
  partialImages: RangeConstraint;
  /** Valid input fidelity options; undefined means the parameter is rejected */
  inputFidelity?: InputFidelity[];
  /** Valid complexity levels; undefined means the parameter is rejected */
  complexity?: ImageComplexity[];
  /** GIF limits; present exactly when `outputFormats` includes `gif` */
  gif?: GifConstraint;
  /** Whether edits accept a `markup` annotation layer */
  supportsMarkup: boolean;
  /**
   * Values the docs introduce with a newer generation and do not rule out for
   * this model. They are sent with a warning (`ValidationResult.warnings`)
   * rather than refused, until `scripts/probe-live.mjs` settles them.
   */
  provisional?: ProvisionalConstraints;
  /** Maximum image file size in bytes */
  imageMaxSize: number;
  /** Maximum images per edit request */
  editMaxImages: number;
  /** Valid input image formats (extensions without dot) */
  imageFormats: string[];
  /** Valid moderation levels */
  moderation: ImageModeration[];
}

/** Map of image model families to constraints */
export type ImageModelConstraintsMap = {
  [K in ImageModelFamily]: ImageModelConstraints;
};

/** Announced shutdown for a model */
export interface ModelDeprecation {
  /** ISO date the model is removed from the API */
  shutdown: string;
  /** Models OpenAI recommends migrating to, in the order its page lists them */
  replacements: ImageModelFamily[];
  /**
   * The first of `replacements`.
   * @deprecated Since 4.0.0; read `replacements` (OpenAI names two for gpt-image-2). Removed in 5.0.0.
   */
  replacement: ImageModelFamily;
}

// =============================================================================
// Validation Types
// =============================================================================

/** Result of parameter validation */
export interface ValidationResult {
  /** Whether validation passed */
  valid: boolean;
  /** Array of error messages if validation failed */
  errors: string[];
  /**
   * Values sent although this package cannot confirm the model accepts them
   * (see `ImageModelConstraints.provisional`). They never make `valid` false.
   */
  warnings: string[];
}

// =============================================================================
// Utility Types
// =============================================================================

/** CLI spinner interface */
export interface Spinner {
  /** Start the spinner animation */
  start(): Spinner;
  /** Update the spinner message */
  update(message: string): Spinner;
  /** Stop spinner with success message */
  stop(finalMessage?: string): Spinner;
  /** Stop spinner with failure message */
  fail(errorMessage?: string): Spinner;
}

// =============================================================================
// Re-export Logger type for convenience
// =============================================================================

export type { Logger };

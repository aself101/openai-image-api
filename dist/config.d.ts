/**
 * OpenAI Image API Configuration
 *
 * Handles authentication, model constraints, and parameter validation.
 *
 * API key can be provided via (in priority order):
 * 1. Command line flag: --api-key
 * 2. Environment variable: OPENAI_API_KEY
 * 3. Local .env file in current directory
 * 4. Global config: ~/.openai/.env (for global npm installs)
 *
 * To obtain an API key:
 * 1. Visit https://platform.openai.com/
 * 2. Create an account or sign in
 * 3. Navigate to API keys section
 * 4. Generate your API key
 *
 * Constraint values below are transcribed from the Image API reference
 * (developers.openai.com/api/reference/resources/images) and the image
 * generation guide as of 2026-09-20, revised for GPT-Image-2.6 on 2026-12-12.
 * Where the reference is silent the comment says so; do not tighten a
 * constraint the API does not publish. Where the reference and the guide
 * disagree, the comment names both and says which one is enforced.
 */
import type { ImageModel, ImageModelFamily, ImageModelConstraints, ImageModelConstraintsMap, ModelDeprecation, ValidationResult, SvgReasoningEffort, GenerateImageParams, EditImageParams, StreamParams, FlexibleSizeConstraint } from './types.js';
/**
 * Load `.env` files into process.env: the current directory's `.env`, then
 * `~/.openai/.env`. Neither overrides a variable that is already set.
 *
 * Through 2.x this ran unconditionally at import time, so any server that
 * imported the SDK had its process.env probed from whatever `.env` sat in its
 * cwd. It now runs only when a key is actually being looked up (see
 * getOpenAIApiKey) and never when `OPENAI_IMAGE_API_NO_DOTENV` is set — an SDK
 * consumer that manages its own configuration can opt out entirely. Idempotent.
 *
 * @returns True if the load ran (or had already run), false if opted out
 */
export declare function loadEnvConfig(): boolean;
/** OpenAI API base URL; override per instance via APIOptions.baseUrl (HTTPS only) */
export declare const BASE_URL: string;
/** Image API endpoint paths, relative to BASE_URL */
export declare const ENDPOINTS: {
    readonly generate: "/v1/images/generations";
    readonly edit: "/v1/images/edits";
};
/**
 * Default model for generation when none is given.
 *
 * The generations endpoint has no server-side default (the reference says
 * "Specify a model explicitly"), so this package always sends one. Flare is the
 * guide's model "for fast iteration"; Sunburst "for detailed visual work".
 * History: `dall-e-2` until 3.0.0 (shut down 2026-05-12), then
 * `gpt-image-2.5-flare` until 4.0.0.
 */
export declare const DEFAULT_MODEL: ImageModelFamily;
/**
 * Default model for edits when none is given: the edits endpoint's own
 * documented default. Through 3.x edits used DEFAULT_MODEL.
 */
export declare const DEFAULT_EDIT_MODEL: ImageModelFamily;
/** CLI-friendly names to canonical model identifiers */
export declare const MODELS: {
    readonly sunburst: "gpt-image-2.6-sunburst";
    readonly flare: "gpt-image-2.6-flare";
    readonly 'sunburst-2.5': "gpt-image-2.5-sunburst";
    readonly 'flare-2.5': "gpt-image-2.5-flare";
    readonly 'gpt-image-2': "gpt-image-2";
};
/** Dated snapshots resolved to the family whose constraints they share */
export declare const MODEL_ALIASES: Record<string, ImageModelFamily>;
/**
 * Announced shutdowns, from developers.openai.com/api/docs/deprecations.
 * Models listed here still work until the date shown; the API class logs a
 * warning the first time each is used. A model past its date leaves the
 * catalogue in the next major release (gpt-image-1.x went in 4.0.0).
 */
export declare const MODEL_DEPRECATIONS: Partial<Record<ImageModelFamily, ModelDeprecation>>;
/**
 * Per-family parameter constraints, as published in the API reference.
 * Look up by any accepted identifier through getModelConstraints(), which
 * resolves dated snapshots to their family.
 */
export declare const MODEL_CONSTRAINTS: ImageModelConstraintsMap;
/** SVG author reasoning efforts the reference enumerates */
export declare const SVG_REASONING_EFFORTS: readonly SvgReasoningEffort[];
/** Longest `safety_identifier` the API accepts */
export declare const SAFETY_IDENTIFIER_MAX_LENGTH = 128;
/**
 * Retrieve OpenAI API key from environment variables or CLI flag.
 *
 * @param cliApiKey - Optional API key passed via CLI flag (highest priority)
 * @returns The OpenAI API key
 * @throws Error If OPENAI_API_KEY is not found in any location
 */
export declare function getOpenAIApiKey(cliApiKey?: string | null): string;
/**
 * Validate that the API key appears to be in correct format.
 *
 * @param apiKey - The API key string to validate
 * @returns True if API key format appears valid
 */
export declare function validateApiKeyFormat(apiKey: string | null | undefined): boolean;
/**
 * Get the output directory for generated images.
 *
 * @returns Output directory path
 */
export declare function getOutputDir(): string;
/**
 * The one unknown-model message, so the API class, validator and CLI agree.
 *
 * @param model - The identifier that was not recognised
 * @returns Message naming the supported set
 */
export declare function unknownModelMessage(model: string): string;
/**
 * Resolve a model identifier (canonical or dated snapshot) to its family.
 *
 * @param model - Model identifier as the caller supplied it
 * @returns The family, or null if the identifier is not supported
 */
export declare function resolveModelFamily(model: string): ImageModelFamily | null;
/**
 * Whether a string is a model identifier in this package's catalogue.
 *
 * @param model - Identifier to test
 * @returns True for canonical ids and known dated snapshots
 */
export declare function isSupportedModel(model: string): model is ImageModel;
/**
 * Get model constraints for validation and help text.
 *
 * @param model - Model identifier (canonical or snapshot)
 * @returns Model constraints or null if model not found
 */
export declare function getModelConstraints(model: string): ImageModelConstraints | null;
/**
 * Human-readable deprecation notice, tense-aware: "is scheduled for removal"
 * before the shutdown date, "was removed" on or after it. The dates are
 * relayed from OpenAI's deprecations page, not enforced — a request for a
 * removed model is still sent and the API's 404 comes back.
 *
 * @param model - The model identifier as the caller supplied it
 * @param deprecation - The announced shutdown
 * @param now - Reference time (default: now); injectable for tests
 * @returns A one-line notice naming the date and the replacement
 */
export declare function deprecationNotice(model: string, deprecation: ModelDeprecation, now?: Date): string;
/**
 * Get the announced deprecation for a model, if any.
 *
 * @param model - Model identifier (canonical or snapshot)
 * @returns The announced shutdown, or null when none is announced or the model is unknown
 */
export declare function getModelDeprecation(model: string): ModelDeprecation | null;
/**
 * Validate a free-form `WIDTHxHEIGHT` size against a flexible-size rule set.
 *
 * @param size - The requested size string
 * @param rule - The model's flexible-size constraint
 * @returns Error messages; empty when the size is acceptable
 */
export declare function validateFlexibleSize(size: string, rule: FlexibleSizeConstraint): string[];
/**
 * Validate a per-frame GIF size. The guide documents only `auto` or a
 * `WIDTHxHEIGHT` with positive multiple-of-16 edges; the model's GIF pixel
 * budget (frames x frame size x n) is unpublished and left to the API.
 *
 * @param size - The requested frame size
 * @returns Error messages; empty when the size is acceptable
 */
export declare function validateGifFrameSize(size: string): string[];
/**
 * Validate parameters for a specific model.
 *
 * Accepts generation, edit, and streaming parameter shapes; fields a shape does
 * not carry are simply absent and skipped. This is the constraint-table check
 * only — presence of a prompt and the existence of input files are checked by
 * OpenAIImageAPI.validateRequest().
 *
 * @param model - The model identifier
 * @param params - Parameters to validate
 * @param options.streaming - Apply the streaming rules (gif and svg output cannot stream)
 * @returns Validation result with valid flag and errors array
 * @example
 * const { valid, errors } = validateModelParams('gpt-image-2', { size: '2048x1152', quality: 'max' });
 * // valid === false; errors[0] → 'Invalid quality "max" for gpt-image-2. Valid options: auto, low, medium, high'
 */
export declare function validateModelParams(model: string, params: Partial<GenerateImageParams & EditImageParams & StreamParams>, options?: {
    streaming?: boolean;
}): ValidationResult;
//# sourceMappingURL=config.d.ts.map
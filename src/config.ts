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

import dotenv from 'dotenv';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type {
  ImageModel,
  ImageModelFamily,
  ImageModelConstraints,
  ImageModelConstraintsMap,
  ModelDeprecation,
  ValidationResult,
  ImageOutputFormat,
  ImageComplexity,
  SvgReasoningEffort,
  GenerateImageParams,
  EditImageParams,
  StreamParams,
  FlexibleSizeConstraint,
  ProvisionalConstraints,
} from './types.js';

let envLoaded = false;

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
export function loadEnvConfig(): boolean {
  if (process.env.OPENAI_IMAGE_API_NO_DOTENV) return false;
  if (envLoaded) return true;
  envLoaded = true;

  // 1. Local .env in current directory
  dotenv.config();

  // 2. Global config in home directory
  const globalConfigPath: string = join(homedir(), '.openai', '.env');
  if (existsSync(globalConfigPath)) {
    dotenv.config({ path: globalConfigPath });
  }
  return true;
}

/** OpenAI API base URL; override per instance via APIOptions.baseUrl (HTTPS only) */
export const BASE_URL: string = 'https://api.openai.com';

/** Image API endpoint paths, relative to BASE_URL */
export const ENDPOINTS = {
  generate: '/v1/images/generations',
  edit: '/v1/images/edits',
} as const satisfies Record<string, string>;

/**
 * Default model for generation when none is given.
 *
 * The generations endpoint has no server-side default (the reference says
 * "Specify a model explicitly"), so this package always sends one. Flare is the
 * guide's model "for fast iteration"; Sunburst "for detailed visual work".
 * History: `dall-e-2` until 3.0.0 (shut down 2026-05-12), then
 * `gpt-image-2.5-flare` until 4.0.0.
 */
export const DEFAULT_MODEL: ImageModelFamily = 'gpt-image-2.6-flare';

/**
 * Default model for edits when none is given: the edits endpoint's own
 * documented default. Through 3.x edits used DEFAULT_MODEL.
 */
export const DEFAULT_EDIT_MODEL: ImageModelFamily = 'gpt-image-2.6-sunburst';

/** CLI-friendly names to canonical model identifiers */
export const MODELS = {
  sunburst: 'gpt-image-2.6-sunburst',
  flare: 'gpt-image-2.6-flare',
  'sunburst-2.5': 'gpt-image-2.5-sunburst',
  'flare-2.5': 'gpt-image-2.5-flare',
  'gpt-image-2': 'gpt-image-2',
} as const satisfies Record<string, ImageModelFamily>;

/** Dated snapshots resolved to the family whose constraints they share */
export const MODEL_ALIASES: Record<string, ImageModelFamily> = {
  'gpt-image-2.5-sunburst-2026-09-08': 'gpt-image-2.5-sunburst',
  'gpt-image-2.5-flare-2026-09-08': 'gpt-image-2.5-flare',
  'gpt-image-2-2026-04-21': 'gpt-image-2',
};

/**
 * Announced shutdowns, from developers.openai.com/api/docs/deprecations.
 * Models listed here still work until the date shown; the API class logs a
 * warning the first time each is used. A model past its date leaves the
 * catalogue in the next major release (gpt-image-1.x went in 4.0.0).
 */
export const MODEL_DEPRECATIONS: Partial<Record<ImageModelFamily, ModelDeprecation>> = {
  'gpt-image-2': {
    shutdown: '2027-02-10',
    replacements: ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'],
    replacement: 'gpt-image-2.6-sunburst', // deprecated alias of replacements[0]
  },
};

/**
 * Free-form size rules shared by every catalogued model. The reference's size
 * text names gpt-image-2 and the 2.5 models only; the guide states the same
 * rules for "Sunburst and Flare" across 2.5 and 2.6 and calls only 2.5's
 * above-1440p sizes experimental. The guide is followed for 2.6.
 * [VERIFY live: a custom size on each 2.6 model — scripts/probe-live.mjs]
 */
const FLEXIBLE_SIZE: FlexibleSizeConstraint = {
  multipleOf: 16,
  maxEdge: 3840,
  maxAspectRatio: 3,
  pixels: { min: 655_360, max: 8_294_400 },
  experimentalAbovePixels: 2560 * 1440,
};

/** Standard sizes every GPT Image model accepts */
const STANDARD_SIZES = ['1024x1024', '1536x1024', '1024x1536', 'auto'];

/** Constraints common to every GPT Image model */
const GPT_IMAGE_BASE: Omit<
  ImageModelConstraints,
  'sizes' | 'quality' | 'inputFidelity' | 'flexibleSize' | 'supportsMarkup' | 'complexity' | 'gif'
> = {
  promptMaxLength: 32000,
  n: { min: 1, max: 10 },
  supportsEdit: true,
  backgrounds: ['auto', 'transparent', 'opaque'],
  moderation: ['auto', 'low'],
  outputFormats: ['png', 'jpeg', 'webp'],
  outputCompression: { min: 0, max: 100 },
  partialImages: { min: 0, max: 3 },
  imageMaxSize: 50 * 1024 * 1024, // 50MB
  imageFormats: ['png', 'webp', 'jpg', 'jpeg'],
  editMaxImages: 16,
};

/** Quality tiers of the Sunburst/Flare generations */
const EXTENDED_QUALITY: ImageModelConstraints['quality'] = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The 2.6 generation: complexity, GIF and SVG output, markup-guided edits
 * (changelog 2026-11-04; guide "GPT-Image-2.6").
 *
 * `xhigh`/`max` quality: the reference's quality text names the 2.5 models
 * only; the guide says "Sunburst and Flare in GPT-Image-2.6 and GPT-Image-2.5
 * support xhigh and max". The guide is followed.
 * [VERIFY live: quality xhigh on each 2.6 model — scripts/probe-live.mjs]
 *
 * `complexity` belongs to 2.6: the guide and changelog introduce it with
 * 2.6, and the reference does not say which models accept it. On the 2.5
 * models it is provisional (see PROVISIONAL_26_ON_25).
 */
const GPT_IMAGE_26: ImageModelConstraints = {
  ...GPT_IMAGE_BASE,
  sizes: STANDARD_SIZES,
  flexibleSize: FLEXIBLE_SIZE,
  quality: EXTENDED_QUALITY,
  outputFormats: [...GPT_IMAGE_BASE.outputFormats, 'gif', 'svg'],
  complexity: ['low', 'medium', 'high'],
  gif: { frameCount: { min: 2, max: 16 }, frameDurationMinMs: 20 },
  supportsMarkup: true,
  // Rejected by gpt-image-2 (documented) and both 2.5 models (live 400,
  // 2026-09-20); assumed for their successors.
  inputFidelity: undefined,
};

/**
 * 2.6 parameters the docs introduce with 2.6 but never rule out for the 2.5
 * models: `complexity` (the reference does not scope it) and GIF/SVG output
 * (the guide and changelog announce them with 2.6; neither says 2.5 refuses
 * them). Refusing them would tighten a constraint the API does not publish,
 * which the header of this file forbids, so on 2.5 they are sent with a
 * warning and the API answers. Through the 4.0.0 candidate they were hard
 * rejections (tracker 0ae1f817).
 * [VERIFY live: complexity, gif and svg on a 2.5 model — scripts/probe-live.mjs.
 * When the probe settles a value, move it into the table or drop it here.]
 */
const PROVISIONAL_26_ON_25: ProvisionalConstraints = {
  complexity: GPT_IMAGE_26.complexity,
  outputFormats: ['gif', 'svg'],
  gif: GPT_IMAGE_26.gif,
};

/**
 * Per-family parameter constraints, as published in the API reference.
 * Look up by any accepted identifier through getModelConstraints(), which
 * resolves dated snapshots to their family.
 */
export const MODEL_CONSTRAINTS: ImageModelConstraintsMap = {
  'gpt-image-2.6-sunburst': GPT_IMAGE_26,
  'gpt-image-2.6-flare': GPT_IMAGE_26,
  'gpt-image-2.5-sunburst': {
    ...GPT_IMAGE_BASE,
    sizes: STANDARD_SIZES,
    flexibleSize: FLEXIBLE_SIZE,
    quality: EXTENDED_QUALITY,
    // The reference lists input_fidelity on /edits without excluding 2.5, but
    // the live API answers 400 "does not support the 'input_fidelity'
    // parameter" for both 2.5 models (verified 2026-09-20). Documented for
    // gpt-image-2 only; the behaviour extends to its successors.
    inputFidelity: undefined,
    // Changelog 2026-11-04 and the guide: markup works on "supported
    // GPT-Image-2.5 and GPT-Image-2.6 models"; the reference says "Supports
    // GPT Image 2.5".
    supportsMarkup: true,
    provisional: PROVISIONAL_26_ON_25,
  },
  'gpt-image-2.5-flare': {
    ...GPT_IMAGE_BASE,
    sizes: STANDARD_SIZES,
    flexibleSize: FLEXIBLE_SIZE,
    quality: EXTENDED_QUALITY,
    inputFidelity: undefined, // as Sunburst; live-verified 2026-09-20
    supportsMarkup: true, // as Sunburst
    provisional: PROVISIONAL_26_ON_25,
  },
  'gpt-image-2': {
    ...GPT_IMAGE_BASE,
    sizes: STANDARD_SIZES,
    flexibleSize: FLEXIBLE_SIZE,
    quality: ['auto', 'low', 'medium', 'high'],
    // "For gpt-image-2, omit this parameter; the API doesn't allow changing it"
    inputFidelity: undefined,
    supportsMarkup: false,
  },
};

/** SVG author reasoning efforts the reference enumerates */
export const SVG_REASONING_EFFORTS: readonly SvgReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/** Longest `safety_identifier` the API accepts */
export const SAFETY_IDENTIFIER_MAX_LENGTH = 128;

/**
 * Retrieve OpenAI API key from environment variables or CLI flag.
 *
 * @param cliApiKey - Optional API key passed via CLI flag (highest priority)
 * @returns The OpenAI API key
 * @throws Error If OPENAI_API_KEY is not found in any location
 */
export function getOpenAIApiKey(cliApiKey: string | null = null): string {
  // Priority order:
  // 1. CLI flag (if provided)
  // 2. Environment variable (already set by the shell / process manager)
  // 3. .env files, loaded only now that a key is actually needed
  if (cliApiKey) return cliApiKey;
  if (!process.env.OPENAI_API_KEY) loadEnvConfig();
  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    const errorMessage = [
      'OPENAI_API_KEY not found. Provide your API key via one of these methods:',
      '',
      '  1. Environment var:    export OPENAI_API_KEY=YOUR_KEY',
      '  2. In code:            new OpenAIImageAPI({ apiKey: YOUR_KEY })',
      '  3. Local .env file:    OPENAI_API_KEY=YOUR_KEY in ./.env',
      '  4. Global config:      OPENAI_API_KEY=YOUR_KEY in ~/.openai/.env',
      '  5. CLI flag:           openai-img --api-key YOUR_KEY --prompt "..."  (visible in the process list)',
      '',
      'Get your API key at https://platform.openai.com/api-keys',
    ].join('\n');

    throw new Error(errorMessage);
  }

  return apiKey;
}

/**
 * Validate that the API key appears to be in correct format.
 *
 * @param apiKey - The API key string to validate
 * @returns True if API key format appears valid
 */
export function validateApiKeyFormat(apiKey: string | null | undefined): boolean {
  if (!apiKey || typeof apiKey !== 'string') {
    return false;
  }

  // OpenAI API keys:
  // - Legacy format: sk-[alphanumeric characters]
  // - Project format: sk-proj-[alphanumeric characters]
  // Valid characters: A-Z, a-z, 0-9, underscore, hyphen
  const keyPattern = /^sk-(proj-)?[A-Za-z0-9_-]{40,}$/;

  return keyPattern.test(apiKey);
}

/**
 * Get the output directory for generated images.
 *
 * @returns Output directory path
 */
export function getOutputDir(): string {
  return process.env.OPENAI_OUTPUT_DIR || 'datasets/openai';
}

/**
 * The one unknown-model message, so the API class, validator and CLI agree.
 *
 * @param model - The identifier that was not recognised
 * @returns Message naming the supported set
 */
export function unknownModelMessage(model: string): string {
  return `Unknown model "${model}". Supported: ${Object.values(MODELS).join(', ')} (and dated snapshots)`;
}

/**
 * Resolve a model identifier (canonical or dated snapshot) to its family.
 *
 * @param model - Model identifier as the caller supplied it
 * @returns The family, or null if the identifier is not supported
 */
export function resolveModelFamily(model: string): ImageModelFamily | null {
  if (model in MODEL_CONSTRAINTS) {
    return model as ImageModelFamily;
  }
  return MODEL_ALIASES[model] ?? null;
}

/**
 * Whether a string is a model identifier in this package's catalogue.
 *
 * @param model - Identifier to test
 * @returns True for canonical ids and known dated snapshots
 */
export function isSupportedModel(model: string): model is ImageModel {
  return resolveModelFamily(model) !== null;
}

/**
 * Get model constraints for validation and help text.
 *
 * @param model - Model identifier (canonical or snapshot)
 * @returns Model constraints or null if model not found
 */
export function getModelConstraints(model: string): ImageModelConstraints | null {
  const family = resolveModelFamily(model);
  return family ? MODEL_CONSTRAINTS[family] : null;
}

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
export function deprecationNotice(model: string, deprecation: ModelDeprecation, now: Date = new Date()): string {
  const shutdown = new Date(`${deprecation.shutdown}T00:00:00Z`);
  const verb =
    now >= shutdown ? 'was removed from the OpenAI API on' : 'is scheduled for removal from the OpenAI API on';
  return `Model ${model} ${verb} ${deprecation.shutdown}. Migrate to ${deprecation.replacements.join(' or ')}.`;
}

/**
 * Get the announced deprecation for a model, if any.
 *
 * @param model - Model identifier (canonical or snapshot)
 * @returns The announced shutdown, or null when none is announced or the model is unknown
 */
export function getModelDeprecation(model: string): ModelDeprecation | null {
  const family = resolveModelFamily(model);
  return family ? (MODEL_DEPRECATIONS[family] ?? null) : null;
}

/**
 * Validate a free-form `WIDTHxHEIGHT` size against a flexible-size rule set.
 *
 * @param size - The requested size string
 * @param rule - The model's flexible-size constraint
 * @returns Error messages; empty when the size is acceptable
 */
export function validateFlexibleSize(size: string, rule: FlexibleSizeConstraint): string[] {
  const ruleType: string = typeof rule;
  if (ruleType !== 'object' || rule === null || typeof rule.pixels !== 'object') {
    const got = ruleType === 'string' ? `"${rule as unknown as string}"` : ruleType;
    throw new TypeError(
      'validateFlexibleSize(size, rule) expects a FlexibleSizeConstraint as its second argument — ' +
        `pass getModelConstraints(model)?.flexibleSize, not the model id (got ${got})`
    );
  }
  const match = /^(\d+)x(\d+)$/.exec(size);
  const [, widthText, heightText] = match ?? [];
  if (!match || widthText === undefined || heightText === undefined) {
    return [`Size "${size}" must be "auto" or WIDTHxHEIGHT (e.g. 1536x864)`];
  }

  const width = parseInt(widthText, 10);
  const height = parseInt(heightText, 10);
  const errors: string[] = [];

  if (width % rule.multipleOf !== 0 || height % rule.multipleOf !== 0) {
    errors.push(`Size "${size}": width and height must both be multiples of ${rule.multipleOf}`);
  }
  if (width > rule.maxEdge || height > rule.maxEdge) {
    errors.push(`Size "${size}": neither edge may exceed ${rule.maxEdge}px`);
  }

  const long = Math.max(width, height);
  const short = Math.min(width, height);
  if (short === 0 || long / short > rule.maxAspectRatio) {
    errors.push(`Size "${size}": aspect ratio must be between 1:${rule.maxAspectRatio} and ${rule.maxAspectRatio}:1`);
  }

  const pixels = width * height;
  if (pixels < rule.pixels.min || pixels > rule.pixels.max) {
    errors.push(
      `Size "${size}": total pixels (${pixels.toLocaleString()}) must be between ` +
        `${rule.pixels.min.toLocaleString()} and ${rule.pixels.max.toLocaleString()}`
    );
  }

  return errors;
}

/**
 * Validate a per-frame GIF size. The guide documents only `auto` or a
 * `WIDTHxHEIGHT` with positive multiple-of-16 edges; the model's GIF pixel
 * budget (frames x frame size x n) is unpublished and left to the API.
 *
 * @param size - The requested frame size
 * @returns Error messages; empty when the size is acceptable
 */
export function validateGifFrameSize(size: string): string[] {
  if (size === 'auto') return [];
  const match = /^(\d+)x(\d+)$/.exec(size);
  const width = match ? parseInt(match[1] ?? '', 10) : NaN;
  const height = match ? parseInt(match[2] ?? '', 10) : NaN;
  if (!(width > 0 && height > 0 && width % 16 === 0 && height % 16 === 0)) {
    return [`GIF frame size "${size}" must be "auto" or WIDTHxHEIGHT with both edges positive multiples of 16`];
  }
  return [];
}

/** Whether a value is an integer in [min, max] */
function intInRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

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
export function validateModelParams(
  model: string,
  params: Partial<GenerateImageParams & EditImageParams & StreamParams>,
  options: { streaming?: boolean } = {}
): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const constraints = getModelConstraints(model);

  if (!constraints) {
    errors.push(unknownModelMessage(model));
    return { valid: false, errors, warnings };
  }
  const provisional = constraints.provisional;
  const unconfirmed = (what: string): string =>
    `${what} is not documented for ${model}; sending it and letting the API decide (unconfirmed by this package)`;

  // Validate prompt length
  if (params.prompt && params.prompt.length > constraints.promptMaxLength) {
    errors.push(`Prompt exceeds maximum length of ${constraints.promptMaxLength} characters for ${model}`);
  }

  const format: ImageOutputFormat | undefined = params.output_format;

  // Validate size. A GIF size is per frame and follows its own rule; otherwise
  // the enumerated list first, then free-form rules where permitted.
  if (params.size && format === 'gif') {
    errors.push(...validateGifFrameSize(params.size));
  } else if (params.size && !constraints.sizes.includes(params.size)) {
    if (constraints.flexibleSize) {
      errors.push(...validateFlexibleSize(params.size, constraints.flexibleSize));
    } else {
      errors.push(`Invalid size "${params.size}" for ${model}. Valid sizes: ${constraints.sizes.join(', ')}`);
    }
  }

  // Validate quality
  if (params.quality && !constraints.quality.includes(params.quality)) {
    errors.push(`Invalid quality "${params.quality}" for ${model}. Valid options: ${constraints.quality.join(', ')}`);
  }

  // Validate n parameter
  if (params.n !== undefined) {
    const { min, max } = constraints.n;
    if (!Number.isInteger(params.n) || params.n < min || params.n > max) {
      errors.push(`Parameter "n" must be an integer between ${min} and ${max} for ${model}`);
    }
  }

  // Validate background
  if (params.background && !constraints.backgrounds.includes(params.background)) {
    errors.push(
      `Invalid background "${params.background}" for ${model}. Valid options: ${constraints.backgrounds.join(', ')}`
    );
  }

  // Validate output format
  if (params.output_format && !constraints.outputFormats.includes(params.output_format)) {
    if (provisional?.outputFormats?.includes(params.output_format)) {
      warnings.push(unconfirmed(`output_format "${params.output_format}"`));
    } else {
      errors.push(
        `Invalid output_format "${params.output_format}" for ${model}. Valid formats: ${constraints.outputFormats.join(', ')}`
      );
    }
  }

  // "When using transparent, set the output format to png or webp" (reference).
  // An unspecified format is png, the default.
  if (params.background === 'transparent' && format && format !== 'png' && format !== 'webp') {
    errors.push('background "transparent" requires output_format "png" or "webp"');
  }

  // Validate output compression. The reference gives a 0-100 range and no
  // integer rule, so a fractional value passes; null, NaN, Infinity and
  // non-numbers do not (null < 0 and null > 100 are both false, so through the
  // 4.0.0 candidate null passed and crashed the multipart builder).
  if (params.output_compression !== undefined) {
    const { min, max } = constraints.outputCompression;
    const value: unknown = params.output_compression;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      errors.push(`output_compression must be a number between ${min} and ${max}`);
    }
    // The reference scopes this parameter to webp/jpeg, and GIF and SVG output
    // refuse it by name. png is the default, so an unspecified format with
    // compression set is also a png request.
    if (format !== 'jpeg' && format !== 'webp') {
      errors.push('output_compression requires output_format "jpeg" or "webp"');
    }
  }

  // Validate complexity
  if (params.complexity !== undefined) {
    const allowed: ImageComplexity[] | undefined = constraints.complexity ?? provisional?.complexity;
    if (!allowed) {
      errors.push(`complexity is not accepted by ${model}; it is a GPT-Image-2.6 parameter`);
    } else if (!allowed.includes(params.complexity)) {
      errors.push(
        `Invalid complexity "${String(params.complexity)}" for ${model}. Valid options: ${allowed.join(', ')}`
      );
    } else if (!constraints.complexity) {
      warnings.push(unconfirmed('complexity'));
    }
  }

  // GIF output: frame fields only with gif; gif refuses masks and partial
  // images (streaming itself is refused by the API class, which knows the mode)
  if (format === 'gif') {
    const gif = constraints.gif ?? provisional?.gif;
    if (gif && params.frame_count !== undefined) {
      const { min, max } = gif.frameCount;
      if (!intInRange(params.frame_count, min, max)) {
        errors.push(`frame_count must be an integer between ${min} and ${max}`);
      }
    }
    if (gif && params.frame_duration_ms !== undefined) {
      if (!Number.isInteger(params.frame_duration_ms) || params.frame_duration_ms < gif.frameDurationMinMs) {
        errors.push(`frame_duration_ms must be an integer of at least ${gif.frameDurationMinMs}`);
      }
    }
    if (params.mask) errors.push('GIF output does not support a mask');
    if (params.partial_images !== undefined) errors.push('GIF output does not support partial_images');
    if (options.streaming) errors.push('GIF output does not support streaming');
  } else {
    if (params.frame_count !== undefined) errors.push('frame_count is only valid with output_format "gif"');
    if (params.frame_duration_ms !== undefined) {
      errors.push('frame_duration_ms is only valid with output_format "gif"');
    }
  }

  // SVG output: one image, no partial images; the svg object only with svg
  if (format === 'svg') {
    if (params.n !== undefined && params.n !== 1) errors.push('SVG output requires n=1');
    if (params.partial_images !== undefined) errors.push('SVG output does not support partial_images');
    if (options.streaming) errors.push('SVG output does not support streaming');
  } else if (params.svg !== undefined) {
    errors.push('svg options are only valid with output_format "svg"');
  }
  if (params.svg !== undefined) {
    const svg: unknown = params.svg;
    if (typeof svg !== 'object' || svg === null) {
      errors.push('svg must be an object { model?, reasoning? }');
    } else {
      const { model: author, reasoning } = params.svg;
      if (author !== undefined && (typeof author !== 'string' || author.length === 0)) {
        errors.push('svg.model must be a non-empty string');
      }
      const effort = reasoning?.effort;
      if (effort !== undefined && effort !== null && !SVG_REASONING_EFFORTS.includes(effort)) {
        errors.push(
          `Invalid svg.reasoning.effort "${String(effort)}". Valid options: ${SVG_REASONING_EFFORTS.join(', ')}`
        );
      }
    }
  }

  // Markup-guided edits. An empty or null mask/markup is absent, as it was
  // for mask through 3.x.
  if (params.markup) {
    if (!constraints.supportsMarkup) {
      errors.push(`markup is not accepted by ${model}; markup-guided edits need a 2.5 or 2.6 model`);
    }
    if (params.mask) errors.push('markup cannot be combined with mask');
  }

  // safety_identifier: at most 128 characters
  if (params.safety_identifier !== undefined) {
    if (typeof params.safety_identifier !== 'string') {
      errors.push('safety_identifier must be a string');
    } else if (params.safety_identifier.length > SAFETY_IDENTIFIER_MAX_LENGTH) {
      errors.push(
        `safety_identifier is ${params.safety_identifier.length} characters; the limit is ${SAFETY_IDENTIFIER_MAX_LENGTH}`
      );
    }
  }

  // Validate moderation
  if (params.moderation && !constraints.moderation.includes(params.moderation)) {
    errors.push(
      `Invalid moderation "${params.moderation}" for ${model}. Valid options: ${constraints.moderation.join(', ')}`
    );
  }

  // Validate input fidelity (edits)
  if (params.input_fidelity !== undefined) {
    if (!constraints.inputFidelity) {
      errors.push(`input_fidelity is not accepted by ${model}; it processes inputs at high fidelity automatically`);
    } else if (!constraints.inputFidelity.includes(params.input_fidelity)) {
      errors.push(
        `Invalid input_fidelity "${params.input_fidelity}" for ${model}. Valid options: ${constraints.inputFidelity.join(', ')}`
      );
    }
  }

  // Validate partial images (streaming)
  if (params.partial_images !== undefined) {
    const { min, max } = constraints.partialImages;
    if (!Number.isInteger(params.partial_images) || params.partial_images < min || params.partial_images > max) {
      errors.push(`partial_images must be an integer between ${min} and ${max}`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

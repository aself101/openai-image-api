/**
 * OpenAI Image Generation - CLI core
 *
 * Everything the `openai-img` binary does, minus process.argv and
 * process.exit, so it can be imported and unit-tested. `src/cli.ts` is the thin
 * bin entry that wires those two in.
 *
 * Command-line tool for generating and editing images with OpenAI's GPT Image
 * models (gpt-image-2.6-sunburst, gpt-image-2.6-flare, gpt-image-2.5-sunburst,
 * gpt-image-2.5-flare, and gpt-image-2, deprecated).
 *
 * Usage:
 *   openai-img --prompt "a cat"                              # default: gpt-image-2.6-flare
 *   openai-img --sunburst --prompt "a cat" --quality high --complexity low
 *   openai-img --prompt "a lantern swaying" --output-format gif --frame-count 9
 *   openai-img --prompt "a bakery logo" --output-format svg
 *   openai-img --edit --image photo.png --prompt "add a hat"  # edits default: gpt-image-2.6-sunburst
 *   openai-img --edit --image kitchen.webp --markup circle.png --prompt "make the circled vase blue"
 *   openai-img --edit --image file_id:file-abc123 --prompt "add snow"
 *   openai-img --stream --partial-images 2 --prompt "a river of feathers"
 *   openai-img --model gpt-image-2.5-flare-2026-09-08 --prompt "pinned snapshot"
 */

import { Command } from 'commander';
import path from 'path';
import { OpenAIImageAPI, OpenAIImageAPIError } from './api.js';
import { runCostCli } from './cost-cli.js';
import {
  LOG_LEVELS,
  QUALITIES,
  BACKGROUNDS,
  MODERATIONS,
  OUTPUT_FORMATS,
  INPUT_FIDELITIES,
  COMPLEXITIES,
  SVG_EFFORTS,
  oneOf,
  optString,
  optInt,
  stringList,
} from './cli-options.js';
import {
  generateTimestampedFilename,
  writeToFile,
  ensureDirectory,
  setLogLevel,
  createSpinner,
  logger,
  decodeBase64Image,
  validateOutputPath,
  getErrorMessage,
} from './utils.js';
import {
  getOutputDir,
  getModelConstraints,
  isSupportedModel,
  unknownModelMessage,
  MODELS,
  MODEL_DEPRECATIONS,
  DEFAULT_MODEL,
  DEFAULT_EDIT_MODEL,
} from './config.js';
import type {
  ImageModel,
  ImageQuality,
  ImageBackground,
  ImageOutputFormat,
  ImageModeration,
  InputFidelity,
  ImageComplexity,
  SvgReasoningEffort,
  EditImageInput,
  LogLevel,
  ImagePartialImageEvent,
  ImageResponse,
  StreamImageParams,
  StreamEditImageParams,
} from './types.js';

/**
 * Format an error for the terminal. When the message was sanitized
 * (NODE_ENV=production) the API's own reason is still on apiMessage; a CI
 * runner needs that line to tell a moderation block from a bad size.
 */
export function describeError(error: unknown): string {
  const message = getErrorMessage(error);
  if (error instanceof OpenAIImageAPIError) {
    const extra: string[] = [];
    if (error.apiMessage && !message.includes(error.apiMessage)) extra.push(`API: ${error.apiMessage}`);
    if (error.code) extra.push(`code: ${error.code}`);
    if (error.type && error.status !== undefined) extra.push(`type: ${error.type}`);
    return extra.length ? `${message} (${extra.join('; ')})` : message;
  }
  return message;
}

/** CLI Options interface */
export interface CLIOptions {
  // Model selection
  model?: string;
  sunburst?: boolean;
  flare?: boolean;
  sunburst25?: boolean;
  flare25?: boolean;
  gptImage2?: boolean;

  // Operation mode
  edit?: boolean;
  stream?: boolean;
  partialImages?: number;
  /** commander's --no-validate sets `validate: false`; default true */
  validate: boolean;

  // Common parameters
  prompt: string[];
  image: string[];
  mask?: string;
  markup?: string;
  size?: string;
  quality?: ImageQuality;
  n?: number;
  /** @deprecated by OpenAI; prefer safetyIdentifier */
  user?: string;
  safetyIdentifier?: string;
  background?: ImageBackground;
  moderation?: ImageModeration;
  outputFormat?: ImageOutputFormat;
  outputCompression?: number;
  inputFidelity?: InputFidelity;
  complexity?: ImageComplexity;
  frameCount?: number;
  frameDurationMs?: number;
  svgModel?: string;
  svgEffort?: SvgReasoningEffort;

  // API and output
  apiKey?: string;
  outputDir?: string;
  logLevel: LogLevel;
  dryRun?: boolean;
  examples?: boolean;
}

/**
 * Validate commander's untyped option bag into CLIOptions field by field.
 */
export function readOptions(raw: Record<string, unknown>): CLIOptions {
  const logLevel = oneOf(
    typeof raw.logLevel === 'string' ? raw.logLevel.toUpperCase() : raw.logLevel,
    LOG_LEVELS,
    '--log-level'
  );
  return {
    model: optString(raw.model, '--model'),
    sunburst: Boolean(raw.sunburst),
    flare: Boolean(raw.flare),
    sunburst25: Boolean(raw.sunburst25),
    flare25: Boolean(raw.flare25),
    gptImage2: Boolean(raw.gptImage2),
    edit: Boolean(raw.edit),
    stream: Boolean(raw.stream),
    validate: raw.validate !== false,
    partialImages: optInt(raw.partialImages, '--partial-images'),
    prompt: stringList(raw.prompt, '--prompt'),
    image: stringList(raw.image, '--image'),
    mask: optString(raw.mask, '--mask'),
    markup: optString(raw.markup, '--markup'),
    size: optString(raw.size, '--size'),
    quality: oneOf(raw.quality, QUALITIES, '--quality'),
    n: optInt(raw.n, '--n'),
    user: optString(raw.user, '--user'),
    safetyIdentifier: optString(raw.safetyIdentifier, '--safety-identifier'),
    complexity: oneOf(raw.complexity, COMPLEXITIES, '--complexity'),
    frameCount: optInt(raw.frameCount, '--frame-count'),
    frameDurationMs: optInt(raw.frameDurationMs, '--frame-duration-ms'),
    svgModel: optString(raw.svgModel, '--svg-model'),
    svgEffort: oneOf(raw.svgEffort, SVG_EFFORTS, '--svg-effort'),
    background: oneOf(raw.background, BACKGROUNDS, '--background'),
    moderation: oneOf(raw.moderation, MODERATIONS, '--moderation'),
    outputFormat: oneOf(raw.outputFormat, OUTPUT_FORMATS, '--output-format'),
    outputCompression: optInt(raw.outputCompression, '--output-compression'),
    inputFidelity: oneOf(raw.inputFidelity, INPUT_FIDELITIES, '--input-fidelity'),
    apiKey: optString(raw.apiKey, '--api-key'),
    outputDir: optString(raw.outputDir, '--output-dir'),
    logLevel: logLevel ?? 'INFO',
    dryRun: Boolean(raw.dryRun),
    examples: Boolean(raw.examples),
  };
}

/**
 * Display usage examples.
 */
export function showExamples(): void {
  console.log(`
${'='.repeat(70)}
OPENAI IMAGE GENERATION - USAGE EXAMPLES
${'='.repeat(70)}

1. Default model (gpt-image-2.6-flare) - basic text-to-image
   $ openai-img --prompt "a serene mountain landscape at sunset"

2. Sunburst - precise, high-quality render; less planning for a simple scene
   $ openai-img --sunburst \\
       --prompt "photorealistic portrait of an astronaut" \\
       --size 1024x1536 \\
       --quality high \\
       --complexity low

3. Flexible sizes - 2K landscape
   $ openai-img --sunburst-25 \\
       --prompt "wide cinematic desert vista" \\
       --size 2048x1152 \\
       --quality high

3a. Animated GIF (2.6; needs GIF preview access)
   $ openai-img --prompt "a monkey lifts a glowing lantern, blinks, lowers it; loops" \\
       --output-format gif --frame-count 9 --frame-duration-ms 200

3b. SVG (2.6; needs project access; n must be 1)
   $ openai-img --prompt "a flat bakery logo, two-line wordmark" --output-format svg

4. Transparent background (png or webp only)
   $ openai-img --flare \\
       --prompt "a cute robot character" \\
       --background transparent \\
       --output-format png

5. Compressed webp output
   $ openai-img --flare \\
       --prompt "abstract digital art" \\
       --output-format webp \\
       --output-compression 85 \\
       --quality medium

6. Streaming with partial images
   $ openai-img --stream --partial-images 2 \\
       --prompt "a river made of white owl feathers, winter landscape"

7. Image editing with a mask (edits default to gpt-image-2.6-sunburst)
   $ openai-img --edit \\
       --image photo.png \\
       --mask mask.png \\
       --prompt "add snow and winter atmosphere"

7a. Markup-guided edit (2.5 / 2.6): a transparent PNG overlay, same size as
    the first image, marking where the change goes. Not with --mask.
   $ openai-img --edit \\
       --image kitchen.webp \\
       --markup circle-overlay.png \\
       --prompt "recolor the circled vase cobalt blue; remove the circle"

7b. Inputs by URL or Files API id (sent as JSON; not mixed with local paths)
   $ openai-img --edit \\
       --image https://example.com/source.png \\
       --image file_id:file-abc123 \\
       --prompt "combine these"

8. Multi-image editing (up to 16 inputs)
   $ openai-img --sunburst --edit \\
       --image image1.png \\
       --image image2.png \\
       --image image3.png \\
       --prompt "combine these into a collage"

9. Batch generation with multiple prompts
   $ openai-img \\
       --prompt "a red apple" \\
       --prompt "a green pear" \\
       --prompt "a yellow banana"

10. Low moderation
    $ openai-img --flare \\
        --prompt "surreal artistic scene" \\
        --moderation low

11. Save to custom directory
    $ openai-img \\
        --prompt "sunset over ocean" \\
        --output-dir ./my-images

12. Pin a dated snapshot
    $ openai-img --model gpt-image-2.5-flare-2026-09-08 \\
        --prompt "reproducible render"

${'='.repeat(70)}
MODEL COMPARISON
${'='.repeat(70)}

gpt-image-2.6-sunburst (--sunburst; edit default):
  - Sizes: 1024x1024, 1536x1024, 1024x1536, auto, or any WxH (see below)
  - Quality: auto, low, medium, high, xhigh, max
  - Complexity: low, medium, high (default high)
  - Output: png, jpeg, webp, gif, svg; markup-guided edits
  - Best for: detailed visual work

gpt-image-2.6-flare (--flare; generate default):
  - As Sunburst
  - Best for: fast iteration

gpt-image-2.5-sunburst (--sunburst-25), gpt-image-2.5-flare (--flare-25):
  - Sizes and quality as 2.6; png, jpeg, webp; markup-guided edits

gpt-image-2 (--gpt-image-2, deprecated):
  - Sizes as above; quality auto, low, medium, high
  - Shutdown ${MODEL_DEPRECATIONS['gpt-image-2']?.shutdown}; migrate to ${MODEL_DEPRECATIONS['gpt-image-2']?.replacements.join(' or ')}

gpt-image-1, 1-mini and 1.5 are shut down and no longer catalogued.

Newer than this release? Pass --model <id> --no-validate to send an id or
parameter the catalogue does not know; the API's own answer comes back.

Flexible size rules:
  - Width and height multiples of 16
  - Aspect ratio between 1:3 and 3:1
  - No edge above 3840px; total pixels 655,360 - 8,294,400
  - Above 2560x1440 is experimental on gpt-image-2 and 2.5
  - GIF: size is per frame, auto or any multiple-of-16 WxH

${'='.repeat(70)}
`);
}

/**
 * Resolve the model from flags. `--model` wins over shortcut flags. With no
 * flag, generation uses DEFAULT_MODEL and --edit uses DEFAULT_EDIT_MODEL.
 */
export function resolveModel(options: CLIOptions): ImageModel {
  if (options.model) {
    if (!isSupportedModel(options.model)) {
      if (options.validate) {
        throw new Error(`${unknownModelMessage(options.model)}\n  (pass --no-validate to send it to the API anyway)`);
      }
      // The API class logs the "not in this package's catalogue" warning when
      // the request is built; warning here too printed it twice.
      // SAFETY: --no-validate is the caller's explicit choice to let the API judge the id
      return options.model as ImageModel;
    }
    return options.model;
  }
  if (options.sunburst) return MODELS.sunburst;
  if (options.flare) return MODELS.flare;
  if (options.sunburst25) return MODELS['sunburst-2.5'];
  if (options.flare25) return MODELS['flare-2.5'];
  if (options.gptImage2) return MODELS['gpt-image-2'];
  return options.edit ? DEFAULT_EDIT_MODEL : DEFAULT_MODEL;
}

/**
 * One edit-input URL as it may be logged or persisted. A `data:` URL is
 * replaced by its media type and length (it can be 20 MB of base64). An
 * http(s) URL keeps its origin and path and loses its credentials, query and
 * fragment, where presigned URLs carry their signatures. Anything else is not
 * logged at all. Leading whitespace is ignored, so `" data:..."` is still a
 * data URL here.
 */
function redactUrl(raw: string): string {
  const url = raw.trim();
  if (/^data:/i.test(url)) {
    const mediaType = /^data:([^;,]*)/i.exec(url)?.[1] || 'unknown';
    return `data:${mediaType} (${url.length.toLocaleString()} chars, not logged)`;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `(unparseable URL, ${url.length.toLocaleString()} chars, not logged)`;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return `(${parsed.protocol} URL, not logged)`;
  }
  const removed = [
    parsed.username || parsed.password ? 'credentials' : '',
    parsed.search ? 'query' : '',
    parsed.hash ? 'fragment' : '',
  ].filter(Boolean);
  const kept = `${parsed.origin}${parsed.pathname}`;
  return removed.length > 0 ? `${kept} (${removed.join(', ')} removed)` : kept;
}

/**
 * A copy of request parameters fit to log or persist: every `image_url` in an
 * edit input goes through redactUrl. Through 3.x parameters held only paths;
 * the 4.0.0 candidate summarised `data:` URLs but wrote presigned https URLs
 * in full to the dry-run log and the metadata sidecar (tracker 83235785).
 *
 * @param params - Request parameters as sent
 * @returns The same parameters with input URLs redacted; the input is not modified
 */
export function redactInputUrls<T extends object>(params: T): T {
  const redact = (input: unknown): unknown => {
    const url = (input as { image_url?: unknown } | null)?.image_url;
    return typeof url === 'string' ? { image_url: redactUrl(url) } : input;
  };
  const out: Record<string, unknown> = { ...(params as Record<string, unknown>) };
  for (const key of ['image', 'mask', 'markup']) {
    const value = out[key];
    if (value === undefined) continue;
    out[key] = Array.isArray(value) ? value.map(redact) : redact(value);
  }
  return out as T;
}

/**
 * Run exactly the pre-flight a real request would run — key, prompt, constraint
 * table, and for edits every input file opened and header-checked — without
 * sending anything. Through 2.1.1 the dry-run path never validated; through
 * 3.0.0-rc it ran only the constraint table, so a missing prompt or a
 * nonexistent --image passed dry-run and failed the real call.
 */
export async function dryRun(job: RequestJob, validate: boolean): Promise<void> {
  await job.api.validateRequest(job.params, { streaming: job.stream });
  logger.info(
    validate
      ? 'Dry run - request validated successfully:'
      : 'Dry run - constraint check skipped (--no-validate); inputs verified; parameters as they would be sent:'
  );
  logger.info(JSON.stringify(redactInputUrls(job.params), null, 2));
}

/**
 * Persist images and a metadata sidecar for one completed request.
 */
export async function persistResult(
  api: OpenAIImageAPI,
  response: ImageResponse,
  outputDir: string,
  model: ImageModel,
  operation: 'generate' | 'edit',
  baseFilename: string,
  parameters: StreamImageParams | StreamEditImageParams,
  requestedFormat: string | undefined,
  partialPaths: string[]
): Promise<{ savedPaths: string[]; metadataPath: string }> {
  const outputFormat = requestedFormat ?? response.output_format ?? 'png';

  const savedPaths = await api.saveImages(response, outputDir, baseFilename, outputFormat);

  const metadataPath = path.join(outputDir, `${baseFilename}_metadata.json`);
  await writeToFile(
    {
      model,
      operation,
      timestamp: new Date().toISOString(),
      parameters: redactInputUrls(parameters),
      response: {
        created: response.created,
        images: savedPaths,
        partial_images: partialPaths.length > 0 ? partialPaths : undefined,
        model: response.model,
        safety_identifier: response.safety_identifier,
        usage: response.usage,
        svg_usage: response.svg_usage,
        output_format: response.output_format,
        quality: response.quality,
        size: response.size,
        background: response.background,
      },
    },
    metadataPath
  );

  return { savedPaths, metadataPath };
}

/**
 * Filename stem for one request. Computed once so partial frames, the final
 * image, and the metadata sidecar share a timestamp and sort together.
 */
export function requestStem(prompt: string, tag: string): string {
  return generateTimestampedFilename(prompt, tag, 'png').replace(/\.png$/, '');
}

/**
 * Build an onPartialImage handler that writes each frame beside the final image.
 */
export function partialImageWriter(outputDir: string, stem: string, format: string, sink: string[]) {
  return async (event: ImagePartialImageEvent): Promise<void> => {
    const filepath = path.join(outputDir, `${stem}_partial_${event.partial_image_index}.${format}`);
    await decodeBase64Image(event.b64_json, filepath);
    sink.push(filepath);
    logger.info(`  partial image ${event.partial_image_index} → ${filepath}`);
  };
}

/** One request's worth of inputs, shared by the edit and generate paths */
export type RequestJob = {
  api: OpenAIImageAPI;
  model: ImageModel;
  prompt: string;
  outputDir: string;
  stream: boolean;
  outputFormat: ImageOutputFormat | undefined;
} & ({ operation: 'generate'; params: StreamImageParams } | { operation: 'edit'; params: StreamEditImageParams });

/**
 * Execute one generate or edit request end to end: spinner, (streaming) call,
 * partial-frame capture, persistence, and the success summary. Throws on
 * failure after stopping the spinner; the caller decides whether to continue.
 */
export async function runRequest(job: RequestJob): Promise<void> {
  const { api, model, operation, prompt, outputDir, stream, outputFormat } = job;
  const tag = operation === 'edit' ? `${model}-edit` : model;
  const stem = requestStem(prompt, tag);
  const partialPaths: string[] = [];
  const spinner = createSpinner(operation === 'edit' ? 'Editing image' : 'Generating image').start();

  try {
    const handlers = { onPartialImage: partialImageWriter(outputDir, stem, outputFormat ?? 'png', partialPaths) };
    let response: ImageResponse;
    if (job.operation === 'edit') {
      response = stream
        ? await api.generateImageEditStream(job.params, handlers)
        : await api.generateImageEdit(job.params);
    } else {
      response = stream ? await api.generateImageStream(job.params, handlers) : await api.generateImage(job.params);
    }

    spinner.stop(operation === 'edit' ? 'Image edit complete' : 'Image generation complete');

    const { savedPaths, metadataPath } = await persistResult(
      api,
      response,
      outputDir,
      model,
      operation,
      stem,
      job.params,
      outputFormat,
      partialPaths
    );

    // GIF and SVG payloads are assumed to arrive in b64_json from the docs
    // alone. If they arrive elsewhere, saveImages skips every entry; a billed
    // request that saved nothing is a failure, not "Generated 0 image(s)"
    // (tracker 31517396). The sidecar is already written, so the usage is kept.
    const format = outputFormat ?? response.output_format;
    if (savedPaths.length === 0 && (format === 'gif' || format === 'svg')) {
      throw new Error(
        `The API returned no ${format} image data (no b64_json), so nothing was saved; the request may still be billed. Response metadata: ${metadataPath}`
      );
    }

    logger.info(`\n✓ Success! Generated ${savedPaths.length} ${operation === 'edit' ? 'edited ' : ''}image(s):`);
    savedPaths.forEach((p: string) => logger.info(`  - ${p}`));
    logger.info(`  - ${metadataPath}`);
  } catch (error) {
    spinner.fail(`${operation === 'edit' ? 'Edit' : 'Generation'} failed: ${describeError(error)}`);
    throw error;
  }
}

/**
 * Build the commander program. `version` is injected by the bin entry, which
 * is the only place that knows where package.json is.
 */
export function buildProgram(version: string): Command {
  const program = new Command();
  program
    .name('openai-img')
    .description(
      'OpenAI Image Generation CLI - GPT Image models. Subcommand `openai-img cost --help`: reconcile organization image usage with costs (admin key).'
    )
    .version(version);

  // Model selection
  program
    .option('--model <id>', 'Model identifier (canonical or dated snapshot); overrides shortcut flags')
    .option('--sunburst', `Use ${MODELS.sunburst} (detailed visual work; edit default)`)
    .option('--flare', `Use ${MODELS.flare} (fast iteration; generate default)`)
    .option('--sunburst-25', `Use ${MODELS['sunburst-2.5']}`)
    .option('--flare-25', `Use ${MODELS['flare-2.5']}`)
    .option('--gpt-image-2', `Use gpt-image-2 (deprecated, shutdown ${MODEL_DEPRECATIONS['gpt-image-2']?.shutdown})`);

  // Operation mode
  program
    .option('--edit', 'Edit existing image(s) with prompt')
    .option('--stream', 'Stream the response, saving partial images as they arrive')
    .option('--partial-images <n>', 'Number of partial images to stream, 0-3 (requires --stream)', parseInt)
    .option(
      '--no-validate',
      'Skip the client-side constraint check and let the API judge (for models or limits newer than this release)'
    );

  // Common parameters
  program
    .option(
      '--prompt <text>',
      'Text prompt (can specify multiple for batch generation)',
      (value: string, previous: string[]) => {
        return previous ? [...previous, value] : [value];
      },
      [] as string[]
    )
    .option(
      '--image <path|url|file_id:ID>',
      'Input image for --edit: a local path, an http(s):// or data: URL, or file_id:<Files API id> (repeat for up to 16)',
      (value: string, previous: string[]) => {
        return previous ? [...previous, value] : [value];
      },
      [] as string[]
    )
    .option('--mask <path|url|file_id:ID>', 'Mask image for --edit (as --image)')
    .option(
      '--markup <path|url|file_id:ID>',
      'Markup layer for --edit: transparent PNG over the first image (2.5/2.6; not with --mask)'
    )
    .option('--size <size>', 'Image size: WIDTHxHEIGHT or auto (e.g. 1024x1024, 2048x1152); per frame for gif')
    .option('--quality <quality>', 'Quality: auto, low, medium, high; xhigh, max on 2.5 and 2.6')
    .option(
      '--complexity <level>',
      'Planning effort: low, medium, high (2.6, default high; unconfirmed on 2.5, sent with a warning)'
    )
    .option('--n <number>', 'Number of images to generate (1-10)', parseInt)
    .option('--background <bg>', 'Background: auto, transparent, or opaque')
    .option('--moderation <level>', 'Moderation: auto or low')
    .option(
      '--output-format <format>',
      'Output format: png, jpeg, webp; gif or svg on 2.6 (unconfirmed on 2.5, sent with a warning)'
    )
    .option('--output-compression <percent>', 'Compression 0-100 (jpeg/webp only)', parseInt)
    .option('--frame-count <n>', 'GIF frames, 2-16 (default 9)', parseInt)
    .option('--frame-duration-ms <ms>', 'GIF delay per frame, at least 20 (default 200)', parseInt)
    .option('--svg-model <id>', 'SVG author model (only if your project has SVG model selection)')
    .option('--svg-effort <level>', 'SVG author reasoning: none, minimal, low, medium, high, xhigh, max')
    .option('--input-fidelity <level>', 'Input fidelity for --edit: high or low (no catalogued model accepts it)')
    .option('--safety-identifier <id>', 'Stable end-user id for safety monitoring, max 128 chars (hash it)')
    .option('--user <id>', 'Deprecated by OpenAI: use --safety-identifier');

  // API and output configuration
  program
    .option(
      '--api-key <key>',
      'OpenAI API key (overrides environment variable). Visible to other users of a shared host via the process list; prefer OPENAI_API_KEY or ~/.openai/.env there'
    )
    .option('--output-dir <path>', 'Output directory for generated images')
    .option('--log-level <level>', 'Log level: DEBUG, INFO, WARNING, ERROR', 'INFO')
    .option('--dry-run', 'Validate parameters without making API call')
    .option('--examples', 'Show usage examples');
  return program;
}

/**
 * Run the CLI against an argv. Returns the process exit code instead of
 * calling process.exit, so tests can drive it in-process.
 *
 * @param argv - Full argv including the node and script entries
 * @param version - Package version for --version
 * @returns Exit code: 0 on success, 1 on any failure
 */
export async function runCli(argv: string[], version: string): Promise<number> {
  // Subcommands route before the generation parser sees the flags
  if (argv[2] === 'cost') return runCostCli(argv, version);

  const program = buildProgram(version);
  program.parse(argv);

  let options: CLIOptions;
  try {
    options = readOptions(program.opts());
  } catch (error) {
    logger.error(`\n✗ Error: ${getErrorMessage(error)}\n`);
    return 1;
  }

  try {
    if (options.examples) {
      showExamples();
      return 0;
    }
    if (argv.slice(2).length === 0) {
      program.outputHelp();
      return 0;
    }

    setLogLevel(options.logLevel);

    const { model, operation } = validateOptions(options);

    // The deprecation notice is logged once by the API class when the request
    // (or dry-run) is prepared; logging it here too printed it twice.
    if (options.apiKey) {
      logger.warn('--api-key is visible in the process list on shared hosts; prefer OPENAI_API_KEY or ~/.openai/.env');
    }

    const api = new OpenAIImageAPI({
      apiKey: options.apiKey,
      logLevel: options.logLevel,
      skipValidation: !options.validate,
    });

    const outputDir = await resolveOutputDir(options, model);
    logger.info(`Using model: ${model}`);
    logger.info(`Operation: ${operation}${options.stream ? ' (streaming)' : ''}`);
    logger.info(`Output directory: ${outputDir}`);

    const jobs = buildJobs(options, { api, model, operation, outputDir });
    return await runBatch(jobs, options);
  } catch (error) {
    logger.error(`\n✗ Error: ${describeError(error)}\n`);
    return 1;
  }
}

/**
 * Cross-flag checks that commander cannot express. Returns the resolved model
 * and operation.
 *
 * @throws Error On a flag combination the CLI cannot act on
 */
export function validateOptions(options: CLIOptions): { model: ImageModel; operation: 'generate' | 'edit' } {
  const model = resolveModel(options);
  const operation: 'generate' | 'edit' = options.edit ? 'edit' : 'generate';
  const constraints = getModelConstraints(model);

  if (operation === 'edit' && constraints && !constraints.supportsEdit) {
    throw new Error(`Model ${model} does not support image editing`);
  }
  if (options.partialImages !== undefined && !options.stream) {
    throw new Error('--partial-images requires --stream');
  }
  if (options.prompt.length === 0) {
    throw new Error('--prompt is required');
  }
  if (operation === 'edit' && options.image.length === 0) {
    throw new Error('--image is required for --edit');
  }
  if (operation !== 'edit' && (options.mask !== undefined || options.markup !== undefined)) {
    throw new Error(`${options.mask !== undefined ? '--mask' : '--markup'} requires --edit`);
  }
  return { model, operation };
}

/**
 * Resolve and create the output directory. A user-supplied path is checked for
 * traversal; the default is `<OPENAI_OUTPUT_DIR|datasets/openai>/<model>`.
 */
export async function resolveOutputDir(options: CLIOptions, model: ImageModel): Promise<string> {
  const outputDir = options.outputDir ? validateOutputPath(options.outputDir) : path.join(getOutputDir(), model);
  await ensureDirectory(outputDir);
  return outputDir;
}

/** Prefix that marks an --image/--mask/--markup value as a Files API id */
export const FILE_ID_PREFIX = 'file_id:';

/**
 * Read one --image/--mask/--markup value: `file_id:<id>` is a Files API
 * reference; a value beginning `https://`, `http://` or `data:` is a URL
 * reference; anything else is a local path. A local file whose name really
 * starts with one of those prefixes can be passed as `./<name>`.
 *
 * @param value - The flag value
 * @returns A path or a reference
 */
export function parseEditInput(value: string): EditImageInput {
  if (value.startsWith(FILE_ID_PREFIX)) return { file_id: value.slice(FILE_ID_PREFIX.length) };
  if (/^(https?:\/\/|data:)/i.test(value)) return { image_url: value };
  return value;
}

/**
 * Turn parsed options into one job per prompt. Edits take the first prompt
 * only; generation batches over every prompt.
 */
export function buildJobs(
  options: CLIOptions,
  ctx: { api: OpenAIImageAPI; model: ImageModel; operation: 'generate' | 'edit'; outputDir: string }
): RequestJob[] {
  const { api, model, operation, outputDir } = ctx;
  const common = {
    model,
    size: options.size,
    quality: options.quality,
    n: options.n,
    background: options.background,
    moderation: options.moderation,
    output_format: options.outputFormat,
    output_compression: options.outputCompression,
    complexity: options.complexity,
    frame_count: options.frameCount,
    frame_duration_ms: options.frameDurationMs,
    svg:
      options.svgModel !== undefined || options.svgEffort !== undefined
        ? {
            ...(options.svgModel !== undefined ? { model: options.svgModel } : {}),
            ...(options.svgEffort !== undefined ? { reasoning: { effort: options.svgEffort } } : {}),
          }
        : undefined,
    safety_identifier: options.safetyIdentifier,
    user: options.user,
    partial_images: options.stream ? options.partialImages : undefined,
  };
  // options.prompt is non-empty (validateOptions), so slice(0, 1) is one item
  const prompts = operation === 'edit' ? options.prompt.slice(0, 1) : options.prompt;
  const inputs = options.image.map(parseEditInput);
  const editImage: EditImageInput | EditImageInput[] =
    inputs.length === 1 && inputs[0] !== undefined ? inputs[0] : inputs;
  const mask = options.mask !== undefined ? parseEditInput(options.mask) : undefined;
  const markup = options.markup !== undefined ? parseEditInput(options.markup) : undefined;
  const base = { api, model, outputDir, stream: Boolean(options.stream), outputFormat: options.outputFormat };

  return prompts.map((prompt): RequestJob =>
    operation === 'edit'
      ? {
          ...base,
          prompt,
          operation,
          params: { ...common, image: editImage, prompt, mask, markup, input_fidelity: options.inputFidelity },
        }
      : { ...base, prompt, operation, params: { ...common, prompt } }
  );
}

/**
 * Run every job in order, continuing past failures when there is more than
 * one. Returns the exit code: 1 if any job failed (the failures are listed),
 * 0 otherwise. Dry runs validate and print instead of calling the API.
 */
export async function runBatch(jobs: RequestJob[], options: CLIOptions): Promise<number> {
  const failed: string[] = [];

  for (const [i, job] of jobs.entries()) {
    const promptNum = jobs.length > 1 ? ` [${i + 1}/${jobs.length}]` : '';
    logger.info(`\n${'='.repeat(60)}`);
    logger.info(
      job.operation === 'edit'
        ? `Editing ${options.image.length} image(s) with prompt: "${job.prompt.substring(0, 50)}..."`
        : `Processing prompt${promptNum}: "${job.prompt.substring(0, 60)}..."`
    );
    logger.info(`${'='.repeat(60)}`);

    if (options.dryRun) {
      await dryRun(job, options.validate);
      continue;
    }

    try {
      await runRequest(job);
    } catch (error) {
      // A batch keeps going past one failed prompt; a single request surfaces it
      if (jobs.length > 1) {
        failed.push(job.prompt);
        logger.error('Continuing with next prompt...');
      } else {
        throw error;
      }
    }
  }

  // A batch with any failure exits non-zero so scripted callers see it;
  // the summary names what did not render.
  if (failed.length > 0) {
    logger.error(`\n✗ ${failed.length} of ${jobs.length} prompt(s) failed:`);
    failed.forEach((p) => logger.error(`  - "${p.substring(0, 60)}"`));
    logger.error('');
    return 1;
  }

  logger.info('\n✓ All operations completed successfully!\n');
  return 0;
}

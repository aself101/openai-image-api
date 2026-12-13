# OpenAI Image Generation, Editing & Cost Assessment

[![npm version](https://img.shields.io/npm/v/openai-image-api.svg)](https://www.npmjs.com/package/openai-image-api)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js Version](https://img.shields.io/node/v/openai-image-api)](https://nodejs.org)
[![Tests](https://img.shields.io/badge/tests-351%20passing-brightgreen)](test/)

A Node.js wrapper for the [OpenAI Image API](https://developers.openai.com/api/reference/resources/images) — `/v1/images/generations` and `/v1/images/edits` — for the GPT Image model family: **GPT Image 2.6** (Sunburst, Flare), **GPT Image 2.5** (Sunburst, Flare), and the deprecated **GPT Image 2**. Generate and edit images — including animated GIF and SVG output, markup-guided edits, and edits from Files API ids or URLs — with streaming partial-image delivery, via CLI or programmatic API — and reconcile what those images cost with `openai-img cost`, which joins the organization usage and costs endpoints per day, scope and model.

This service follows the data-collection architecture pattern with organized data storage, logging, parameter validation, and CLI orchestration. Written in **TypeScript** with full type definitions included. Requires **Node.js 18 or newer**.

> **Upgrading from 3.x?** 4.0.0 defaults to GPT Image 2.6, drops the shut-down gpt-image-1.x models, and deprecates two public fields: `ModelDeprecation.replacement` (kept until 5.0.0; read `replacements`) and the request field `user` (OpenAI's deprecation; send `safety_identifier`). See [Migrating from 3.x](#migrating-from-3x). From 2.x, also read [Migrating from 2.x](#migrating-from-2x).

## Quick Start

### CLI Usage

```bash
# Install globally
npm install -g openai-image-api

export OPENAI_API_KEY="your-api-key-here"

# Generate an image (default model: gpt-image-2.6-flare)
openai-img --prompt "a serene mountain landscape"

# Stream partial frames while it renders
openai-img --stream --partial-images 2 --prompt "a river made of owl feathers"

# Edit an image (edits default to gpt-image-2.6-sunburst)
openai-img --edit --image photo.png --prompt "make the sky stormy"

# Animated GIF, or SVG (2.6; each needs access OpenAI grants separately)
openai-img --prompt "a lantern swinging, seamless loop" --output-format gif --frame-count 9
openai-img --prompt "a flat bakery logo" --output-format svg
```

### Programmatic Usage

```typescript
import { createHash } from 'node:crypto';
import { OpenAIImageAPI } from 'openai-image-api';

const api = new OpenAIImageAPI();

// A stable id for your end user, hashed so OpenAI never sees the raw value
const hashedUserId = createHash('sha256').update('user-1234').digest('hex');

// Buffered generation
const result = await api.generateImage({
  prompt: 'a serene mountain landscape',
  model: 'gpt-image-2.6-flare',
  quality: 'high',
  size: '1536x1024',
  safety_identifier: hashedUserId, // replaces the deprecated `user`
});
await api.saveImages(result, './out', 'mountains'); // → ./out/mountains.png

// Streaming generation with partial frames
const streamed = await api.generateImageStream(
  { prompt: 'a river made of owl feathers', partial_images: 2 },
  { onPartialImage: (e) => console.log(`partial ${e.partial_image_index} arrived`) }
);
await api.saveImages(streamed, './out', 'river');
```

## Table of Contents

- [Overview](#overview)
- [Models](#models)
- [Authentication Setup](#authentication-setup)
- [Installation](#installation)
- [TypeScript Support](#typescript-support)
- [CLI Usage](#cli-usage)
- [API Methods](#api-methods)
- [Streaming](#streaming)
- [Examples](#examples)
- [Cost Assessment](#cost-assessment)
- [Data Organization](#data-organization)
- [Testing](#testing)
- [Error Handling](#error-handling)
- [Troubleshooting](#troubleshooting)
- [Migrating from 3.x](#migrating-from-3x)
- [Migrating from 2.x](#migrating-from-2x)

## Overview

The package wraps the two Image API endpoints, and — with an admin key — the three organization endpoints that say what the images cost:

| Endpoint                                 | Class / method                                          | Streaming variant                                 |
| ---------------------------------------- | ------------------------------------------------------- | ------------------------------------------------- |
| `POST /v1/images/generations`            | `OpenAIImageAPI.generateImage()`                        | `streamImage()` / `generateImageStream()`         |
| `POST /v1/images/edits`                  | `OpenAIImageAPI.generateImageEdit()`                    | `streamImageEdit()` / `generateImageEditStream()` |
| `GET /v1/organization/usage/completions` | `OpenAIAdminAPI.listCompletionsUsage()`                 | —                                                 |
| `GET /v1/organization/usage/images`      | `OpenAIAdminAPI.listImagesUsage()`                      | —                                                 |
| `GET /v1/organization/costs`             | `OpenAIAdminAPI.listCosts()`                            | —                                                 |
| all three, joined                        | `OpenAIAdminAPI.assessImageCosts()` / `openai-img cost` | —                                                 |

Every request is validated client-side against the model's published constraints (sizes, quality tiers, formats, `n`, `partial_images`, `complexity`, GIF frame limits, SVG and markup rules, `safety_identifier` length, `input_fidelity`) before any network call, so a bad parameter fails fast with a specific message rather than a generic 400.

**The constraint tables are a transcription of OpenAI's reference as of 2026-09-20, revised for GPT Image 2.6 on 2026-12-12.** Where the reference and the image generation guide disagree, `src/config.ts` names both and says which it follows; `npm run probe:live` (below, [Testing](#testing)) asks the live API. That cuts both ways: when OpenAI _tightens_ a limit the request goes out and the API's own 400 comes back; when OpenAI _loosens_ one, or ships a model this release does not know, the validator says no before the network. For that case pass `skipValidation: true` (library) or `--no-validate` (CLI): the request is sent as-is and the API is the judge. `--dry-run` reports what this package would reject, not what the API would.

The Responses API `image_generation` _tool_ (multi-turn conversational editing) is a different surface and is not wrapped here.

## Models

| Model                                  | Sizes               | Quality                                    | Output formats                  | Notes                                      |
| -------------------------------------- | ------------------- | ------------------------------------------ | ------------------------------- | ------------------------------------------ |
| `gpt-image-2.6-sunburst` **(edits)**   | standard + flexible | `auto` `low` `medium` `high` `xhigh` `max` | `png` `jpeg` `webp` `gif` `svg` | Detailed visual work; `complexity`, markup |
| `gpt-image-2.6-flare` **(generation)** | standard + flexible | `auto` `low` `medium` `high` `xhigh` `max` | `png` `jpeg` `webp` `gif` `svg` | Fast iteration; `complexity`, markup       |
| `gpt-image-2.5-sunburst`               | standard + flexible | `auto` `low` `medium` `high` `xhigh` `max` | `png` `jpeg` `webp`             | Markup                                     |
| `gpt-image-2.5-flare`                  | standard + flexible | `auto` `low` `medium` `high` `xhigh` `max` | `png` `jpeg` `webp`             | Markup                                     |
| `gpt-image-2`                          | standard + flexible | `auto` `low` `medium` `high`               | `png` `jpeg` `webp`             | **Shutdown 2027-02-10**; migrate to 2.6    |

**Defaults.** Generation uses `gpt-image-2.6-flare` (the generations endpoint has no server default; this package always sends a model). Edits use `gpt-image-2.6-sunburst`, the edits endpoint's own documented default.

**Standard sizes:** `1024x1024`, `1536x1024`, `1024x1536`, `auto`.

**Flexible sizes** (every catalogued model): any `WIDTHxHEIGHT` where both edges are multiples of 16, the aspect ratio is between 1:3 and 3:1, neither edge exceeds 3840 px, and total pixels fall between 655,360 and 8,294,400. On gpt-image-2 and 2.5, resolutions above 2560x1440 are documented as experimental. Examples: `1536x864`, `2048x1152`, `3840x2160`.

**Where the docs disagree, for 2.6.** The API reference lists flexible sizes and the `xhigh`/`max` quality levels for gpt-image-2 and 2.5 only; the image generation guide extends both to "Sunburst and Flare in GPT-Image-2.6". This package follows the guide, so it does not refuse them on 2.6. If the API does, its own 400 comes back. Check with `npm run probe:live`.

**Common parameters (all models):** `n` 1–10 · `background` `auto|transparent|opaque` (`transparent` needs `png` or `webp`) · `output_compression` 0–100 (jpeg/webp only) · `moderation` `auto|low` · `safety_identifier` up to 128 characters · prompt up to 32,000 characters · up to 16 input images per edit.

**`complexity`** (`low|medium|high`, 2.6 only, default `high`) sets how much the model plans before rendering, independently of `quality`. Lower suits focused edits; higher helps dense text and complex layouts, and can add latency and unwanted changes. No separate fee.

**Animated GIF** (`output_format: 'gif'`, 2.6 only, needs OpenAI's GIF preview access): `frame_count` 2–16 (default 9), `frame_duration_ms` at least 20 (default 200, rounded to 10 ms). `size` is per frame: `auto` or any multiple-of-16 `WIDTHxHEIGHT`; the model's GIF pixel budget (frames × frame size × `n`) is enforced by the API, not here. No streaming, partial images, mask, or `output_compression`. The guide's table caps `frame_duration_ms` at 2000 while the reference publishes only the minimum; the package enforces the minimum, and the live API accepted 2500 ms (2026-12-13).

**SVG** (`output_format: 'svg'`, 2.6 only, needs project access): `n` must be 1; no streaming, partial images, or `output_compression`. The API renders a reference image (its `quality` and `complexity` apply) and an author model traces it. If your project has SVG model selection, `svg.model` is required on generations and edits alike: the live API answers 400 "SVG generation requires 'svg.model'" without it (2026-12-13). Its value is a model id your key can use; `svg: { model: 'gpt-6.2-sol' }` worked live. Without model selection, omit `svg` entirely. An `svg` with an effort but no `model` fits neither case and is refused before sending; one that is empty (`{}`, a null effort) is treated as absent. `svg.reasoning.effort` is `none` through `max`; on edits it travels as the multipart key `svg[reasoning][effort]`, which the live API accepted. The response carries a separate `svg_usage`. `b64_json` decodes to UTF-8 XML; `saveImages()` writes it as `.svg`.

**Not on 2.5: `complexity`, GIF and SVG.** OpenAI introduces them with 2.6 and does not say whether 2.5 accepts them; the live API refuses all three on gpt-image-2.5-flare ("Complexity 'low' is not supported for this image model", "GIF output is not enabled for the model", "SVG output is not supported for this model"; 2026-12-13), so the 2.5 models and gpt-image-2 refuse them client-side.

**Markup-guided edits** (2.5 and 2.6): `markup` is a transparent PNG annotation layer, the same width and height as the first input image, marking where the change goes; describe the change in `prompt`. It applies to the first image; further images are references. Not combinable with `mask`. The guide caps the first input image and the markup layer at 16,777,216 pixels each and the markup file at 50 MB; the package does not check the pixel cap (it would mean decoding the image), so an oversized layer comes back as the API's 400. A local markup file that is not a PNG is refused before upload.

**Edit inputs by reference.** `image`, `mask` and `markup` each accept a local path _or_ `{ file_id }` (Files API) _or_ `{ image_url }` (an `http(s)://` URL or a base64 `data:` URL, up to 20,971,520 characters; markup's reference text says HTTPS, so prefer it). Local paths are uploaded as multipart; references are sent as JSON and fetched by the API. One request cannot mix the two — OpenAI's edit body is one or the other — so upload local files first, or inline them as `data:` URLs.

**`safety_identifier`** replaces `user`, which OpenAI has deprecated on the Image API. `user` is still sent when given, with a one-time warning; a non-empty `safety_identifier` takes precedence over it. Hash a username or email rather than sending it.

**`input_fidelity`** is accepted by no catalogued model: gpt-image-2, 2.5 and 2.6 always process inputs at high fidelity. The API reference documents this for gpt-image-2; the 2.5 behaviour was confirmed against the live API on 2026-09-20; for 2.6 it is assumed from its predecessors, pending `npm run probe:live`. It stays in the request types so a caller who passes it gets a named rejection instead of a silently dropped field.

**Dated snapshots** — `gpt-image-2.5-sunburst-2026-09-08`, `gpt-image-2.5-flare-2026-09-08`, `gpt-image-2-2026-04-21` — are accepted anywhere a model is, via `--model <id>` on the CLI or `model:` in code, and validate with their family's constraints.

**Deprecated models** still work until their shutdown dates. The API class logs a warning (once per model per instance) when one is used. The dates are relayed, not enforced — after the date the notice changes tense and the request still goes out, coming back as the API's 404. A model past its date leaves the catalogue in the next major release: `gpt-image-1` (shut down 2026-10-23), `gpt-image-1-mini` and `gpt-image-1.5` (2026-12-01) went in 4.0.0. An id the catalogue does not know can still be sent with `skipValidation`. Source: [OpenAI deprecations](https://developers.openai.com/api/docs/deprecations).

## Authentication Setup

### 1. Get Your API Key

1. Visit [https://platform.openai.com/](https://platform.openai.com/)
2. Create an account or sign in
3. Navigate to API keys section
4. Generate your API key
5. Copy your API key

### 2. Configure Your API Key

You can provide your API key in multiple ways (listed in priority order):

#### Option A: CLI Flag (Highest Priority)

```bash
openai-img --api-key YOUR_API_KEY --prompt "a cat"
```

On a shared host the flag is visible to other users through the process list for the life of the run; the CLI prints a warning. Prefer Option B or D there.

#### Option B: Environment Variable

```bash
# Add to your ~/.bashrc, ~/.zshrc, or equivalent
export OPENAI_API_KEY=your_actual_api_key_here

# Or use it for a single command
OPENAI_API_KEY=your_key openai-img --prompt "a cat"
```

#### Option C: Local .env File

```bash
# In your project directory
echo "OPENAI_API_KEY=your_actual_api_key_here" > .env
```

#### Option D: Global Config

```bash
# Create config directory
mkdir -p ~/.openai

# Add your API key
echo "OPENAI_API_KEY=your_actual_api_key_here" > ~/.openai/.env
```

**Security Note:** Never commit `.env` files or expose your API key publicly.

**Library consumers:** `.env` files are read only when a key is actually being looked up (no `apiKey` passed and `OPENAI_API_KEY` unset) — not at import time as in 2.x — and never when `OPENAI_IMAGE_API_NO_DOTENV` is set. A server that manages its own configuration can set that variable and the SDK will not touch the filesystem for credentials.

### 3. Organization Verification

OpenAI may require [API Organization Verification](https://help.openai.com/en/articles/10910291-api-organization-verification) before GPT Image models can be used. Without it you'll receive a 400-level error.

1. Go to your [OpenAI Organization Settings](https://platform.openai.com/settings/organization/general)
2. Complete the verification process (government ID + selfie)
3. Wait for approval (typically a few business days)

## Installation

### Option 1: Install from npm (Recommended)

```bash
# Install globally for CLI usage
npm install -g openai-image-api

# Or install locally in your project
npm install openai-image-api
```

### Option 2: Install from source

```bash
git clone https://github.com/aself101/openai-image-api.git
cd openai-image-api
npm install
npm run build
```

## TypeScript Support

This package is written in TypeScript and includes full type definitions. All types are exported.

### Importing Types

Every type is re-exported from the main entry; `openai-image-api/types` also works.

```typescript
import {
  OpenAIImageAPI,
  type GenerateImageParams,
  type EditImageParams,
  type StreamImageParams,
  type StreamEditImageParams,
  type ImageResponse,
  type ImageModel,
  type ImageQuality,
  type ImageComplexity,
  type ImageReference, // { file_id } | { image_url } edit input
  type SvgOptions,
  type SvgUsage,
  type ImageGenerationStreamEvent,
  type ImageEditStreamEvent,
  type APIOptions,
} from 'openai-image-api';

// Constraints and helpers
import {
  MODEL_CONSTRAINTS, // per-family sizes/quality/limits
  MODEL_DEPRECATIONS, // shutdown date and replacements (gpt-image-2)
  MODEL_ALIASES, // dated snapshot → family
  MODELS, // CLI short names → model ids
  DEFAULT_MODEL, // 'gpt-image-2.6-flare' (generation)
  DEFAULT_EDIT_MODEL, // 'gpt-image-2.6-sunburst' (edits)
  validateModelParams, // the pre-flight validator the API class runs
  validateFlexibleSize, // WIDTHxHEIGHT rules for still images
  validateGifFrameSize, // per-frame GIF size rule
  getModelConstraints,
  getModelDeprecation,
  resolveModelFamily,
  isSupportedModel,
  getOpenAIApiKey, // CLI flag → env resolution used by the constructor
  validateApiKeyFormat, // shape check only; does not call the API
  getOutputDir, // OPENAI_OUTPUT_DIR or 'datasets/openai'
} from 'openai-image-api/config';

// File and stream helpers used by the CLI, exported for reuse
import {
  decodeBase64Image, // write a b64 payload to disk (creates directories)
  validateImagePath, // magic-byte check: PNG/JPEG/WebP/GIF
  validateOutputPath, // reject '..' traversal, optionally pin to a base dir
  generateTimestampedFilename,
  sanitizeForFilename,
  parseSSEStream, // raw SSE → { event, data } async generator
  getErrorMessage, // message from an `unknown` catch value
} from 'openai-image-api/utils';
```

`ensureDirectory`, `writeToFile`, `readStreamToString`, `promptToFilename`, `createSpinner`, `setLogLevel`, `logger`, and `getErrorCode` are also exported from `./utils` — small internals the CLI uses; they carry JSDoc but no compatibility promise beyond the current major.

### Project Structure

```text
openai-image-api/
├── src/                    # Published alongside dist/ so source maps resolve
│   ├── api.ts              # OpenAIImageAPI class (buffered + streaming)
│   ├── config.ts           # Model constraints, deprecations, validation
│   ├── utils.ts            # File I/O, image header checks, SSE parser
│   ├── cli-core.ts         # CLI logic (testable in-process)
│   ├── cli-options.ts      # Option coercion helpers shared by both CLIs
│   ├── cost.ts             # Cost assessment algorithm (pure)
│   ├── admin-api.ts        # OpenAIAdminAPI: paginated usage / costs client
│   ├── cost-cli.ts         # `openai-img cost` subcommand
│   ├── errors.ts           # OpenAIImageAPIError
│   ├── cli.ts              # CLI bin entry (argv / exit wiring)
│   └── types.ts            # Type definitions
├── scripts/check-reference.mjs  # Diff config against OpenAI's published reference
├── dist/                   # Compiled JavaScript (committed for npm)
├── test/                   # Vitest suites
└── tsconfig.json
```

### Building from Source

```bash
npm install
npm run build          # tsc → dist/
npm run build:watch
```

## CLI Usage

### Basic Command Structure

```bash
openai-img [model] [operation] --prompt "..." [options]
```

### Model Selection

The default is `gpt-image-2.6-flare`, and `gpt-image-2.6-sunburst` with `--edit`. Override with a shortcut flag or `--model`:

```bash
--flare                 # gpt-image-2.6-flare (generation default)
--sunburst              # gpt-image-2.6-sunburst (edit default)
--flare-25              # gpt-image-2.5-flare
--sunburst-25           # gpt-image-2.5-sunburst
--gpt-image-2           # gpt-image-2 (deprecated, shutdown 2027-02-10)
--model <id>            # any supported id, including dated snapshots; wins over shortcuts
```

### Operation Mode

```bash
# Default: generate
openai-img --prompt "a cat"

# Edit one or more images (repeat --image up to 16 times)
openai-img --edit --image a.png --image b.png --prompt "combine into a collage"

# Markup-guided edit: a transparent PNG, same size as the first image, circling the target
openai-img --edit --image kitchen.webp --markup circle.png --prompt "make the circled vase blue; remove the circle"

# Inputs already uploaded, or at a URL (sent as JSON; not mixed with local paths)
openai-img --edit --image file_id:file-abc123 --image https://example.com/b.png --prompt "combine"

# Stream, saving partial frames beside the final image
openai-img --stream --partial-images 2 --prompt "a cat"
```

### Options

| Option                       | Description                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `--prompt <text>`            | Text prompt (repeat for batch generation)                                                        |
| `--image <input>`            | Input image for `--edit` (repeatable): a path, an `http(s)://` or `data:` URL, or `file_id:<id>` |
| `--mask <input>`             | Mask image for `--edit` (same forms)                                                             |
| `--markup <input>`           | Markup layer for `--edit` (same forms; 2.5/2.6; not with `--mask`)                               |
| `--size <size>`              | `WIDTHxHEIGHT` or `auto` (per frame for gif)                                                     |
| `--quality <q>`              | `auto`, `low`, `medium`, `high`; `xhigh`, `max` on 2.5 and 2.6                                   |
| `--complexity <level>`       | `low`, `medium`, `high` — 2.6 only (default `high`)                                              |
| `--n <number>`               | Images per request, 1–10                                                                         |
| `--background <bg>`          | `auto`, `transparent`, `opaque`                                                                  |
| `--output-format <f>`        | `png`, `jpeg`, `webp`; `gif`, `svg` on 2.6                                                       |
| `--output-compression <pct>` | 0–100, jpeg/webp only                                                                            |
| `--frame-count <n>`          | GIF frames, 2–16 (default 9)                                                                     |
| `--frame-duration-ms <ms>`   | GIF delay per frame, ≥ 20 (default 200)                                                          |
| `--svg-model <id>`           | SVG author model (only with SVG model selection)                                                 |
| `--svg-effort <level>`       | SVG author reasoning, `none` … `max`                                                             |
| `--moderation <level>`       | `auto`, `low`                                                                                    |
| `--input-fidelity <level>`   | `high`, `low` — accepted by no catalogued model                                                  |
| `--stream`                   | Stream the response (not with gif or svg)                                                        |
| `--partial-images <n>`       | 0–3 partial frames (requires `--stream`)                                                         |
| `--no-validate`              | Skip the client-side constraint check; accepts any `--model` id                                  |
| `--safety-identifier <id>`   | Stable end-user id for safety monitoring, ≤ 128 chars (hash it)                                  |
| `--user <id>`                | Deprecated by OpenAI; use `--safety-identifier`                                                  |
| `--api-key <key>`            | Override environment key                                                                         |
| `--output-dir <path>`        | Output directory (default `datasets/openai/<model>`)                                             |
| `--log-level <level>`        | `DEBUG`, `INFO`, `WARNING`, `ERROR`                                                              |
| `--dry-run`                  | Validate parameters without calling the API                                                      |
| `--examples`                 | Show usage examples                                                                              |

A value for `--image`, `--mask` or `--markup` that begins `file_id:` is a Files API id; one that begins `https://`, `http://` or `data:` is a URL. Anything else is a local path; a local file whose name begins with one of those prefixes can be passed as `./<name>`.

`--dry-run` runs the full pre-flight a real request runs — API key present, prompt present, constraint table, and for edits every local input file opened and header-checked (references are shape-checked only) — without sending anything. It reports the rejection _this package_ would issue, not what the API would say. With `--no-validate` the constraint table is skipped but files are still verified. The same check is available in code as `api.validateRequest(params)`.

## API Methods

All methods live on `OpenAIImageAPI`.

### `new OpenAIImageAPI(options?)`

```typescript
const api = new OpenAIImageAPI({
  apiKey: 'sk-...', // default: OPENAI_API_KEY
  baseUrl: 'https://...', // default: https://api.openai.com (HTTPS enforced)
  logLevel: 'WARNING', // DEBUG | INFO | WARNING | ERROR — default WARNING; 2.x defaulted to INFO
  rateLimitDelay: 1000, // ms between requests (serialized across concurrent calls)
  requestTimeout: 180000, // ms; image generation can take minutes at high quality
  skipValidation: false, // true: send unknown models / out-of-table params, let the API judge
});
```

The numeric options must be finite: `requestTimeout` ≥ 1 ms (axios reads 0 as "no timeout"), `rateLimitDelay` ≥ 0. Anything else, `NaN` included, throws a `configuration_error` from the constructor. `OpenAIAdminAPI` applies the same rule to `requestTimeout` and to `maxAttempts` (an integer ≥ 1).

> **`logLevel` in 3.0.0 and earlier:** `'WARNING'` — the documented value and, from 3.0.0, the default — silently muted _every_ log line, errors included (winston has no `warning` level). Fixed in 3.1.0: levels are mapped correctly, and an unrecognised level name now throws instead of muting. If you relied on `WARNING` meaning "quiet", it now means "warnings and errors", which is what it always said. `OpenAIAdminAPI` takes the same option.

### `validateRequest(params, { streaming? }): Promise<ImageModel>`

Runs every check a request would run — key, prompt, constraint table (unless `skipValidation`), and for edits every local input file opened, size- and header-checked, and every reference shape-checked — and rejects with the same `OpenAIImageAPIError` the request would, without sending anything. This is what `--dry-run` calls.

### `generateImage(params): Promise<ImageResponse>`

```typescript
const result = await api.generateImage({
  prompt: 'a cat', // required, ≤ 32,000 chars
  model: 'gpt-image-2.6-flare', // default
  size: '1536x1024',
  quality: 'high',
  complexity: 'medium', // 2.6 only; default high
  n: 1,
  background: 'auto',
  output_format: 'png', // or jpeg, webp; gif or svg on 2.6
  output_compression: 80, // jpeg/webp only
  moderation: 'auto',
  safety_identifier: 'sha256-of-user-id', // ≤ 128 chars; replaces the deprecated `user`
  // GIF: output_format: 'gif', frame_count: 9, frame_duration_ms: 200
  // SVG: output_format: 'svg', svg: { model: 'author-id', reasoning: { effort: 'low' } } (svg optional)
});
// result.data[i].b64_json, result.model (may be a dated id), result.usage, result.svg_usage (svg only),
// result.safety_identifier, result.output_format, result.quality, result.size, result.background
```

### `generateImageEdit(params): Promise<ImageResponse>`

```typescript
const result = await api.generateImageEdit({
  image: ['a.png', 'b.png'], // up to 16: paths, or { file_id } / { image_url } references
  prompt: 'combine these',
  model: 'gpt-image-2.6-sunburst', // default for edits
  mask: 'mask.png', // optional; not with markup
  // markup: 'circle.png', // 2.5/2.6: transparent PNG over the first image; not with mask
  // ...plus every generateImage option except prompt handling
});

// The same inputs by reference: sent as JSON, fetched by the API
await api.generateImageEdit({
  image: [{ file_id: 'file-abc123' }, { image_url: 'https://example.com/b.png' }],
  mask: { image_url: 'data:image/png;base64,...' },
  prompt: 'replace the background with a snowy mountain scene',
});
```

Local images are sent as multipart `image[]` parts; the mask as `mask`, the markup layer as `markup`. Every local input file is opened once, checked for size (≤ 50 MB) and image magic bytes (PNG/JPEG/WebP), and uploaded from that same open handle — the bytes checked are the bytes sent, so a path swapped between check and upload is not picked up. Files are opened after the rate-limit wait, not held across it.

### `streamImage(params): AsyncGenerator<ImageGenerationStreamEvent>`

Yields `image_generation.partial_image` events (0–`partial_images` of them) followed by one `image_generation.completed` event. See [Streaming](#streaming).

### `generateImageStream(params, handlers?): Promise<ImageResponse>`

Wraps `streamImage`: calls `handlers.onPartialImage(event)` for each partial frame and resolves to the completed image in the same shape `generateImage` returns, so `saveImages` works on either.

### `streamImageEdit(params)` / `generateImageEditStream(params, handlers?)`

Edit counterparts; events are `image_edit.partial_image` / `image_edit.completed`.

### `saveImages(response, outputDir, baseFilename, format?): Promise<string[]>`

Decodes each `b64_json` entry to `<outputDir>/<baseFilename>.<format>` (numbered `_1`, `_2`… when `n > 1`). `format` defaults to `response.output_format`, then `png` — so GIF output lands as `.gif` and SVG output as `.svg` (UTF-8 XML).

Path inputs are checked before writing: `outputDir` may not contain a `..` segment and `baseFilename` must be a single path component (no `/`, `\`, `..`). A server forwarding end-user input here cannot be steered outside `outputDir`; to write elsewhere, validate your own path and call `decodeBase64Image` directly.

## Streaming

Streaming uses `stream: true` on the same endpoints; the API answers with Server-Sent Events. This package parses them and exposes both an async generator and a callback wrapper.

```typescript
import fs from 'fs';
import { OpenAIImageAPI } from 'openai-image-api';

const api = new OpenAIImageAPI();

for await (const event of api.streamImage({ prompt: 'a storm', partial_images: 3 })) {
  if (event.type === 'image_generation.partial_image') {
    fs.writeFileSync(`partial-${event.partial_image_index}.png`, Buffer.from(event.b64_json, 'base64'));
  } else {
    fs.writeFileSync('final.png', Buffer.from(event.b64_json, 'base64'));
    console.log(event.usage);
  }
}
```

Things the API documents that are worth knowing before relying on partials:

- Each partial frame costs an additional 100 image output tokens.
- **You may receive fewer partials than requested, or none** — "the final image may be sent before the full number of partial images are generated if the full image is generated more quickly." On 2026-12-13 the API sent **no** partial-image events at all in any stream we opened: raw SSE requests asking for 2 partials at `low` and `medium` on gpt-image-2.6-flare and at `low` on gpt-image-2.5-flare, and for 3 at `high` on gpt-image-2.6-flare, each carried only the completed event (so this package did not drop them), and the battery's streamed generations and edits (2.6, `low`, 1–2 requested) received none either; in the 2026-09-20 testing, `low` at 1024x1024 often delivered none and `medium` one of two. The completed image still arrives. Write consumers that treat partials as optional.
- Partial and final payloads are large (a `medium` 1024x1024 PNG is ~3 MB of base64 per event); the parser buffers per event, not per line.

## Examples

### Example 1: Highest quality Sunburst render

```bash
openai-img --sunburst --prompt "photorealistic portrait of an astronaut" --size 1024x1536 --quality max
```

### Example 2: 4K landscape with 2.5 Sunburst

```bash
openai-img --sunburst-25 --prompt "wide cinematic desert vista" --size 3840x2160 --quality high
```

### Example 3: Transparent background as WebP

```bash
openai-img --prompt "a cute robot character, sticker style" --background transparent --output-format webp
```

### Example 4: Streaming with partial frames

```bash
openai-img --stream --partial-images 2 --quality medium --prompt "a lighthouse in a storm"
# → ..._partial_0.png (if delivered), ..._lighthouse.png, ..._metadata.json
```

### Example 5: Multi-image edit

```bash
openai-img --edit --image lotion.png --image soap.png --image candle.png \
  --prompt "arrange these in a gift basket"
```

### Example 5a: Markup-guided edit

```bash
# circle.png: a transparent PNG the size of kitchen.webp, with a red circle round the vase
openai-img --flare --edit --image kitchen.webp --markup circle.png --quality medium \
  --prompt "Recolor the circled vase cobalt blue. Keep everything else. Remove the circle."
```

### Example 5b: Animated GIF and SVG (2.6)

```bash
openai-img --sunburst --output-format gif --frame-count 9 --frame-duration-ms 200 \
  --prompt "a monkey lifts a glowing lantern, blinks, lowers it; returns to the start pose"
# → ..._a_monkey.gif

openai-img --flare --output-format svg --prompt "a bakery logo: a loaf above a two-line wordmark"
# → ..._a_bakery_logo.svg; the metadata sidecar carries svg_usage
```

### Example 6: Batch generation

```bash
openai-img --prompt "a red apple" --prompt "a green pear" --prompt "a yellow banana"
```

### Example 7: Programmatic edit with streaming

```typescript
import fs from 'fs';
import { OpenAIImageAPI } from 'openai-image-api';

const api = new OpenAIImageAPI({ logLevel: 'WARNING' });

const edited = await api.generateImageEditStream(
  {
    image: 'photo.png',
    prompt: 'make it look like autumn',
    model: 'gpt-image-2.6-sunburst',
    partial_images: 1,
  },
  {
    onPartialImage: async (e) => {
      await fs.promises.writeFile(`preview-${e.partial_image_index}.png`, Buffer.from(e.b64_json, 'base64'));
    },
  }
);

const [path] = await api.saveImages(edited, './out', 'autumn');
console.log(path, edited.usage);
```

## Cost Assessment

`openai-img cost` reconciles your organization's **image-model usage** with its **costs**, per UTC day, per scope (project × API key) and per model. It needs an **admin key** (`sk-admin-…`, Organization → Admin keys) in `OPENAI_ADMIN_KEY` — a different credential from the project key the image commands use.

```bash
export OPENAI_ADMIN_KEY="sk-admin-..."
openai-img cost --start 7d                                    # last seven UTC days through today
openai-img cost --start 2026-09-01 --end 2026-09-08           # end is exclusive; both snap to UTC midnight
openai-img cost --start 30d --project-id proj_abc --api-key-id key_123   # scope filters, repeatable
openai-img cost --start 7d --json --output costs.json         # full report as JSON, also written to a file
openai-img cost --start 7d --admin-key sk-admin-... --log-level DEBUG    # key on the command line (visible in ps), verbose
```

Options: `--start <time>` (required), `--end <time>` (default: end of the current UTC day), `--project-id <id>`, `--api-key-id <id>`, `--json`, `--output <path>`, `--admin-key <key>`, `--log-level DEBUG|INFO|WARNING|ERROR` (default `INFO`). Times are Unix seconds, ISO-8601, `today`, `yesterday`, or `<N>d`.

```text
day          scope / model                 requests  out img tk    image cost  unclassified     all-API   avg/req  attribution / components
2026-09-20   proj=proj_… key=key_…               11       26392  0.897799 usd             -  0.897799 usd  0.081618  exact_scope_reconciliation
               gpt-image-1 [family]               1        4160  0.166505 usd                              0.166505  img-out 0.1664 txt-in 0.000105
               gpt-image-2.5-flare                5        2183   0.06587 usd                              0.013174  img-out 0.06549 txt-in 0.00038
```

```typescript
import { OpenAIAdminAPI } from 'openai-image-api';

const end_time = Math.ceil(Date.now() / 1000 / 86400) * 86400; // end of today, UTC
const start_time = end_time - 7 * 86400;

const admin = new OpenAIAdminAPI(); // reads OPENAI_ADMIN_KEY
const report = await admin.assessImageCosts({ start_time, end_time }, { project_ids: ['proj_abc'] });
for (const row of report.rows) {
  for (const m of row.models) {
    console.log(
      row.period_start_iso.slice(0, 10),
      row.project_id,
      m.model,
      m.requests,
      m.cost.total,
      m.tokens_reconcile
    );
  }
}
console.log(report.totals.by_model); // [{ family, currency, requests, output_image_tokens, image_cost }]
```

**Where the numbers come from.** Three organization endpoints, one query each, every page fetched before anything is computed:

- `GET /v1/organization/usage/completions` grouped by project, API key and **model** — GPT Image activity lives here (`num_model_requests`, `input_image_tokens`, `output_image_tokens`, …). Non-image models are dropped and counted.
- `GET /v1/organization/usage/images` — DALL-E-era `image.generation/edit/variation` activity. Empty for an organization that only uses GPT Image; still read.
- `GET /v1/organization/costs` grouped by project, API key and **line item**, with no line-item filter so unmatched spend stays visible.

**How rows are classified and joined.** A cost row is **image spend** when its `quantity_unit` is `images`, or its `line_item` parses as `<model> <image|text>, <input|cached input|output>` and the model is an image model (`gpt-image-*`, `dall-e-*`). That structured line item — `gpt-image-2.5-flare image, output`, quantity in tokens — is what OpenAI emits today (observed 2026-09-21), and it names the model, so **model-level cost is reported**: within a day and scope, cost rows join usage rows by model id: exactly, then by family across a `-YYYY-MM-DD` snapshot suffix, labelled `[family]`. The family join is many-to-one, because OpenAI can bill dated snapshots under the base id: `gpt-image-2.5-flare-2026-09-08` usage was billed as `gpt-image-2.5-flare` on 2026-12-13. It applies only when the family has exactly one cost model; otherwise the usage stays `activity_only`. Usage token counts are compared with the cost-side `quantity` component by component (`tokens_reconcile`). Everything the parser does not recognise is **unclassified** and stays visible; cost that merely lands on the same day as activity is never attributed to it.

**What a row carries.** `attribution_level` (`exact_scope_reconciliation` → `image_line_item_reconciliation` → `shared_scope_estimate` → `unattributed`), `partial` (the day runs past the requested end), `classified_image_cost` / `unclassified_cost` / `total_cost` (all API products at that scope), `average_cost_per_request` and `average_cost_per_image` (exact scope only), `excluded_foreign_currency` (rows in another currency, excluded atomically from every total), `models[]` with per-component cost and token counts, the raw `line_items`, an `image_breakdown`, `warnings`, and `provenance` back to the source pages. Amounts are parsed from their decimal text (the API sends 34 significant digits) into integers at 12 decimal places; currencies are never mixed.

**Costs lag usage.** The current UTC day shows activity within minutes and cost hours later; a model with usage and no cost is `activity_only` with a re-run notice, never $0. Both endpoints bucket at UTC midnight, so the CLI snaps `--start` down and `--end` up and prints the effective range.

**Building blocks.** From `openai-image-api/cost`: `assessImageCosts(imagePages, completionPages, costPages, range)` — the pure algorithm (this one, plus `OpenAIAdminAPI` and every cost type, is also on the main entry); `normalizeCompletions` / `normalizeImages` / `normalizeCosts` — page sets to typed rows (they refuse a page set with a gap); `parseLineItem`, `classifyCostRow`, `modelFamily`, `isImageModel`; `toScaled` / `formatAmount` / `AMOUNT_SCALE` — exact money. From `openai-image-api/admin`: `OpenAIAdminAPI` with `listCompletionsUsage`, `listImagesUsage`, `listCosts` (all pages, retried on 429/5xx with backoff, amounts kept as text), `assessImageCosts`, and the `USAGE_LIMITS` / `COSTS_LIMITS` bounds. Spec and the dated revision that records the live findings: `docs/openai-image-cost-assessment-spec.md`; endpoint references in `docs/reference/`.

## Data Organization

Generated images and metadata are organized by model:

```text
datasets/
└── openai/
    ├── gpt-image-2.6-flare/
    │   ├── 2026-12-12_22-37-00_gpt-image-2.6-flare_a_lighthouse_partial_0.png
    │   ├── 2026-12-12_22-37-00_gpt-image-2.6-flare_a_lighthouse.png
    │   ├── 2026-12-12_22-37-00_gpt-image-2.6-flare_a_lighthouse_metadata.json
    │   └── ...
    ├── gpt-image-2.6-sunburst/
    │   └── 2026-12-12_22-38-19_gpt-image-2.6-sunburst-edit_make_the_fox_blue.png
    └── gpt-image-2/
        └── ...
```

Partial frames, the final image, and the metadata sidecar for one request share a stem — `YYYY-MM-DD_HH-MM-SS-mmm_<4 hex>_<model>_<prompt>` — so they sort together and two processes rendering the same prompt in the same millisecond do not overwrite each other. Prompt text keeps letters and digits in any script (a Japanese prompt keeps its characters); everything else becomes `_`; Windows-reserved stems (`con`, `nul`, `com1`…) get a trailing `_`. `saveImages()` does not sanitize the `baseFilename` you pass beyond requiring it to be a single path component.

The metadata sidecar stores the prompt and any `--safety-identifier` / `--user` id in plaintext (OpenAI recommends hashing the identifier before sending it). Sharing or backing up an output directory shares the prompts.

**Metadata Format:**

```json
{
  "model": "gpt-image-2.6-flare",
  "operation": "generate",
  "timestamp": "2026-12-12T22:37:11.223Z",
  "parameters": {
    "model": "gpt-image-2.6-flare",
    "size": "1024x1024",
    "quality": "medium",
    "partial_images": 2,
    "prompt": "a detailed watercolor of a lighthouse in a storm"
  },
  "response": {
    "created": 1789943831,
    "images": ["datasets/openai/gpt-image-2.6-flare/..._a_lighthouse.png"],
    "partial_images": ["datasets/openai/gpt-image-2.6-flare/..._a_lighthouse_partial_0.png"],
    "model": "gpt-image-2.6-flare",
    "usage": {
      "input_tokens": 15,
      "input_tokens_details": { "image_tokens": 0, "text_tokens": 15 },
      "output_tokens": 516,
      "output_tokens_details": { "image_tokens": 516, "text_tokens": 0 },
      "total_tokens": 531
    },
    "output_format": "png",
    "quality": "medium",
    "size": "1024x1024",
    "background": "opaque"
  }
}
```

## Testing

```bash
npm test                # run all tests
npm run test:watch
npm run test:ui
npm run test:coverage
npm run lint            # eslint (type-aware) — also run in CI
npm run format:check    # prettier
npm run verify          # lint + format + type-check (src and tests) + build + test, what CI runs
npm run check:reference # diff config against OpenAI's published reference (network; free)
npm run probe:live      # ask the live API the questions the docs leave open (network; spends money)
```

The suite has 356 tests across seven files:

- **config** — model catalogue and deprecation table (date, replacements, tense), flexible-size rules (multiples of 16, aspect ratio, pixel bounds), per-model quality gating, `input_fidelity` rejection, 2.6 rules (`complexity`, GIF frame bounds and per-frame size, SVG `n=1` and options, markup scope and mask exclusion, `safety_identifier` length), cross-field rules (transparent needs png/webp, compression needs jpeg/webp), snapshot resolution.
- **api** — request payloads per model family, generation and edit defaults, deprecation warning once per model, `user` deprecation notice, the new fields in JSON and multipart bodies (`svg[...]` bracket keys), JSON edits by `file_id` / `image_url` (buffered and streamed), path/reference mixing refused, reference shape and URL checks (and what `skipValidation` relaxes), non-PNG markup refused, gif/svg refused on streams, complexity/gif/svg refused on 2.5, `svg` without `svg.model` refused on both endpoints (empty `svg` absent), null/non-finite `output_compression` refused and edit inputs closed when the body cannot be built, every optional field asserted on JSON and multipart edit bodies (mask part included), `maxRedirects: 0`, gif/svg `saveImages`, streaming (SSE reassembly across chunk boundaries, event ordering, callback wrapper, error-body recovery from a failed stream, terminal error events), edit pre-flight, `saveImages`, security (HTTPS enforcement, non-finite numeric options refused, key redaction, production error sanitisation, rate limiting).
- **utils** — file I/O, filename generation, image magic-byte validation, path traversal, error-message extraction, SSE parser edge cases (CRLF, multi-line data, comments, trailing event, 200 kB payloads).
- **cli-core** — in-process tests of the CLI logic (`src/cli-core.ts`): option parsing and enum checks, model resolution (edit default), cross-flag validation, `file_id:` / URL input parsing, job construction (markup, svg, gif fields), input-URL redaction for the dry-run log and sidecar (`data:` summarised; http(s) credentials, query and fragment removed), a GIF/SVG job that saved nothing failing after its sidecar is written, `runCli` exit codes for dry runs and batch failures.
- **cost** — exact decimal parsing (34-digit wire amounts, `0E-6176`, half-up at the 13th place), line-item parsing and classification, completions/images/costs normalization, page-gap detection, the live 2026-09-20 fixture (5 requests / 2183 tokens ↔ $0.06549), token mismatch, family match across a snapshot suffix, one-sided models, component sums, unclassified spend, atomic foreign-currency exclusion, scope isolation, DALL-E-era images path, partial days, ordering, provenance; admin client pagination, shape check, retry/backoff (429/5xx retried, 400 not), auth errors, amount-text preservation.
- **cost-cli** — time parsing, UTC-day range snapping, text rendering (model lines, family totals, partial marker, lag footer), routed failure paths, `--json` / `--output` with every log line on stderr; the admin response transform keeping a non-JSON error body's status.
- **cli** — subprocess smoke tests against the built `dist/cli.js`: `--dry-run` validation failures exit non-zero with the validator's message, `--model` rejects removed ids, invalid enum flags are refused before any request, gif dry-runs, reference edits without local files, the deprecation notice printed once.

Network calls are mocked. `npm run probe:live` (`scripts/probe-live.mjs`) is the live counterpart for the 2.6 surface: one small request per claim the tables take from the docs without having seen the API answer — 2.6 models, `complexity` scope, `xhigh`/`max` and custom sizes on 2.6, GIF and SVG output, the GIF frame-duration ceiling, `safety_identifier` length, markup on 2.5 and 2.6, markup with a mask, JSON edits by data URL, and the edits endpoint's default model. Every request goes out with `skipValidation`, so the package's own rules do not stand in the way; rows marked `DECIDES` settle an open question for `src/config.ts`. About 17 billable images (the script's own estimate), almost all at `low` quality; last run 2026-12-13, every row as expected or decided. Live verification of streaming, editing, and the `input_fidelity` behaviour was performed against the real API on 2026-09-20 and again from the published 3.0.0 tarball on 2026-09-21; `openai-img cost` was run live on 2026-09-21 against an organization with GPT Image spend (7 model-rows across four families, every one reconciling usage tokens to cost quantity). None of that is part of `npm test`. `npm run battery:live` (`scripts/battery-live.mjs`) is the end-to-end counterpart: every route — buffered and streamed generations on each catalogued model and a snapshot id, multipart and JSON edits (mask, markup, data URL, Files API `file_id`, optional https URL), GIF, SVG (with `--svg-model <id>`), the 2.5 refusals, a bad key, and the CLI including `cost --json` — sent with validation on and parameters set, each response checked for image count, echoed fields and the saved file's format. About 25 images, mostly `low`; `--plan` lists the rows without sending, and `--budget` (default $15) stops on a running upper-bound estimate. A stream that delivers fewer partial images than requested is a `WARN`, not a failure (see [Streaming](#streaming)). Last full run, 2026-12-13, against this tree with `--svg-model gpt-6.2-sol`: 24 PASS, 4 WARN (no partials delivered), 1 DECIDES (`svg[reasoning][effort]` accepted), 1 SKIPPED (no `--image-url`), estimated ≤ $0.87.

## Error Handling

Every failure thrown by `OpenAIImageAPI` methods is an `OpenAIImageAPIError` (exported from the main entry) — API responses, client-side rejections, input-file checks, and stream failures alike. The `message` is the stable human-readable vocabulary below; the fields let you branch without parsing it:

```typescript
import { OpenAIImageAPI, OpenAIImageAPIError } from 'openai-image-api'; // also: openai-image-api/errors
// openai-image-api/errors also exports apiErrorBody(err): the parsed { message, code, type } of an OpenAI
// error response, or undefined — the helper the package uses to fill code/type/apiMessage below.

try {
  await api.generateImage({ prompt });
} catch (err) {
  if (err instanceof OpenAIImageAPIError) {
    err.status; // HTTP status when the API answered; undefined for client-side rejections
    err.code; // API error.code — the stable discriminator
    err.type; // API error.type (e.g. 'image_generation_user_error': fix the input, do not retry unchanged)
    // or the package's own: 'validation_error' | 'input_error' | 'configuration_error' | 'stream_error'
    err.apiMessage; // the API's own message — deliberately exempt from NODE_ENV=production sanitization
    // (it is addressed to the key holder and names the rejected parameter or policy, not
    // internals); do not forward it to end users unreviewed
    err.cause; // the original axios error (or the underlying fs error for input_error)
  }
}
```

The constructor throws an `OpenAIImageAPIError` with `type: 'configuration_error'` for a non-HTTPS `baseUrl`, so one `instanceof` covers construction too.

| Error                                                                       | Meaning                                                                                                  |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `Authentication failed. Please check your API key.`                         | 401                                                                                                      |
| `Bad request: <API message>`                                                | 400 — the API's own message is passed through (sanitised to a generic string when `NODE_ENV=production`) |
| `Rate limit exceeded. Please try again later.`                              | 429                                                                                                      |
| `OpenAI service error. Please try again later.`                             | 500 / 502 / 503                                                                                          |
| `Parameter validation failed:\n  - ...`                                     | Rejected client-side before any request; lists every failing rule (`type: 'validation_error'`)           |
| `Streaming requests generate a single image; omit n or set it to 1`         | This package's streaming wrappers return one image; `n > 1` on a stream is refused                       |
| `Image file not found: <path>` / `File does not appear to be a valid image` | Edit input failed the pre-upload check                                                                   |
| `Unknown model "<id>". Supported: ...`                                      | Model id not in the catalogue (DALL-E ids land here)                                                     |
| `Stream error: <message>`                                                   | The API sent a terminal `error` event mid-stream (`type: 'stream_error'`)                                |
| `Edit inputs must be all local file paths ... or all ... references`        | An edit mixed paths with `{ file_id }` / `{ image_url }`; one body form per request                      |
| `Markup must be a transparent PNG: ...`                                     | A local `markup` file is JPEG or WebP (`type: 'input_error'`)                                            |
| `GIF output does not support streaming` / `SVG output ...`                  | gif and svg are buffered-only                                                                            |
| `Stream ended without an image_generation.completed event`                  | Connection closed early                                                                                  |
| `Unexpected response shape from <endpoint>`                                 | 200 without a `data[]` array                                                                             |

Example validation failure:

```text
Error: Parameter validation failed:
  - Size "1000x1000": width and height must both be multiples of 16
  - Invalid quality "max" for gpt-image-2. Valid options: auto, low, medium, high
```

## Troubleshooting

### API Key Not Found

Set `OPENAI_API_KEY` via one of the four methods in [Authentication Setup](#authentication-setup).

### `does not support the 'input_fidelity' parameter`

You're editing with gpt-image-2, a 2.5 or a 2.6 model. Drop `--input-fidelity`; these models always use high fidelity. The client-side validator catches this before the request when the model is known.

### CI runner shows `Bad request: Invalid request parameters`

`NODE_ENV=production` sanitizes `message`. The CLI appends the API's own reason in parentheses (`API: ...; code: ...`) and the library keeps it on `err.apiMessage`.

### The API accepts something this package rejects

The constraint tables date from 2026-09-20, revised for 2.6 on 2026-12-12. Pass `--no-validate` / `skipValidation: true` and file an issue with the API's response so the table can be updated.

### `openai-img cost` says Authentication failed

The usage endpoints take an **admin** key (`sk-admin-…`), not a project key. Create one under Organization → Admin keys and set `OPENAI_ADMIN_KEY`.

### Requests time out

Default timeout is 180 s. `max` quality at large sizes can exceed that; raise `requestTimeout` in `APIOptions`.

### Organization Not Verified

A 400 mentioning verification means your org must complete [API Organization Verification](https://help.openai.com/en/articles/10910291-api-organization-verification).

### Model returns 404

`dall-e-2`, `dall-e-3` (since 2026-05-12), `gpt-image-1` (2026-10-23), `gpt-image-1.5` / `gpt-image-1-mini` (2026-12-01) are removed from the API, and `gpt-image-2` follows on 2027-02-10. Migrate to `gpt-image-2.6-sunburst` or `gpt-image-2.6-flare`.

### GIF or SVG output is refused with 403 or 400

Both need access OpenAI grants separately from the model: GIF is in preview per model, SVG needs project access (and `svg.model` only when your project has SVG model selection). The package validates the request shape; whether your project may use the format is the API's answer.

## Migrating from 3.x

4.0.0 is a breaking release, driven by OpenAI's GPT Image 2.6 release (2026-11-04) and the shutdown of the gpt-image-1.x models.

| Change                                                                                                                                                   | Why                                                     | What to do                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `gpt-image-1`, `gpt-image-1-mini`, `gpt-image-1.5` removed from the catalogue and types; `--gpt-image-1`, `--gpt-image-15`, `--gpt-image-1-mini` removed | Shut down 2026-10-23 / 2026-12-01; requests already 404 | Use a 2.6 model. An id can still be sent with `skipValidation` / `--no-validate` |
| Default generation model `gpt-image-2.5-flare` → `gpt-image-2.6-flare`                                                                                   | 2.6 is OpenAI's current generation                      | Pin `model: 'gpt-image-2.5-flare'` (or `--flare-25`) to keep the old model       |
| Default edit model `gpt-image-2.5-flare` → `gpt-image-2.6-sunburst`                                                                                      | The edits endpoint's own documented default             | Pin a model to keep the old one                                                  |
| Default output directory follows the default model (`datasets/openai/gpt-image-2.6-*`)                                                                   | as above                                                | Pass `--output-dir` to keep writing into an existing folder                      |
| `--image` / `--mask` / `--markup` values beginning `file_id:`, `http(s)://` or `data:` are references                                                    | Edits by reference                                      | Pass a local file with such a name as `./<name>`                                 |
| `--sunburst` / `--flare` → the 2.6 models; `MODELS.sunburst` / `.flare` likewise                                                                         | as above                                                | `--sunburst-25` / `--flare-25`, `MODELS['sunburst-2.5']` / `['flare-2.5']`       |
| `ModelDeprecation.replacements: ImageModelFamily[]` added; `replacement` deprecated (its first element; removed in 5.0.0)                                | OpenAI names two replacements for gpt-image-2           | Read `replacements`                                                              |
| `EditImageParams.image` / `mask` widen to `EditImageInput` (path or reference)                                                                           | Edits by `file_id` / `image_url`                        | Code that reads these fields back must handle the object form                    |
| `ImageOutputFormat` gains `gif`, `svg`; `ImageModelConstraints` gains `supportsMarkup` (required), `complexity`, `gif`                                   | 2.6 features                                            | Exhaustive `switch`es over these need the new cases                              |
| `maxRedirects: 0` on every request                                                                                                                       | Never carry the API key across a redirect               | A `baseUrl` gateway that redirects must be given its final URL                   |
| An `svg` object without `svg.model` is refused on edits too (generations already refused it)                                                             | The live API requires `svg.model` on both               | Send `svg: { model }` with model selection; otherwise omit `svg`                 |
| `openai-img cost` writes its log lines to stderr                                                                                                         | stdout is the report: `--json` output is now pipeable   | Redirect stderr if you captured both streams                                     |
| `gpt-image-2` is deprecated (shutdown 2027-02-10)                                                                                                        | OpenAI deprecations page                                | Migrate to 2.6; the API class warns once per instance                            |
| `user` is deprecated                                                                                                                                     | OpenAI deprecated it on the Image API                   | Send `safety_identifier` (≤ 128 chars, hashed)                                   |

Cost note: every 2.x image model has the same per-token prices — image output $30, image input $8, text input $5 per million tokens ([pricing](https://developers.openai.com/api/docs/pricing), read 2026-12-13) — so what changes is how many tokens a request uses. **The edit default is the change most likely to raise a bill:** an edit sent with no `model` and no `quality` moved from `gpt-image-2.5-flare` to `gpt-image-2.6-sunburst`, and in the live battery that same 1024×1024 edit used **962 output tokens on 2.6-sunburst against 229 on 2.5-flare** (about $0.029 against $0.007 of output; input 1,047 tokens on both; the same counts on two runs, 2026-12-13). Generations moved from 2.5-flare to 2.6-flare: at `low` 1024×1024 the battery saw 824 output tokens on 2.6 against 196 on 2.5. `complexity` also defaults to `high` on 2.6. Pin `model` (and `quality`) to keep 3.x costs, or compare `usage` on a sample before switching a batch.

Also new, non-breaking: `complexity`, GIF and SVG output, markup-guided edits, `safety_identifier`, edits by reference (JSON), the `model` / `safety_identifier` / `svg_usage` response fields, and the CLI flags for each. The CLI prints a deprecation notice once (it printed it twice through 3.x).

## Migrating from 2.x

3.0.0 is a breaking release. Everything removed was removed because OpenAI shut down or scheduled shutdown of the underlying API:

| Removed                                                                                                                                                                              | Why                                                 | Replacement                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- | ---------------------------------------------------------- |
| `dall-e-2`, `dall-e-3` models                                                                                                                                                        | Shut down 2026-05-12                                | `gpt-image-2.5-flare` (new default) or any GPT Image model |
| `generateImageVariation()`, `--variation`                                                                                                                                            | `/v1/images/variations` was DALL-E-2-only           | Use an edit with a descriptive prompt                      |
| `response_format`, `style`, `url` in responses                                                                                                                                       | DALL-E-only fields; GPT Image always returns base64 | `data[i].b64_json`                                         |
| `OpenAIVideoAPI`, `openai-image-api/video-api`, `--video`, `--sora-2`, `--sora-2-pro`, `--remix-video`, `--list-videos`, `--delete-video`, `--seconds`, `--input-image`, `--variant` | Videos API and Sora 2 shut down 2026-09-24          | —                                                          |
| `--dalle-2`, `--dalle-3` flags                                                                                                                                                       | as above                                            | `--flare`, `--sunburst`, `--gpt-image-2`, `--model <id>`   |
| 30 s request timeout                                                                                                                                                                 | Too short for image generation                      | 180 s default, `requestTimeout` option                     |

Other behaviour changes:

- **Default model** is `gpt-image-2.5-flare`, not `dall-e-2`. Cost note: `dall-e-2` had been returning 404 since 2026-05-12, so no working 2.x default is being upgraded — but a pipeline that pinned `openai-image-api@2` and switches to 3 with no `--quality` flag now pays GPT Image 2.5 `auto`-quality token rates (see [pricing](https://developers.openai.com/api/docs/pricing#image-generation)). Set `--quality low` for drafts.
- **`gpt-image-1.5` now actually works.** In 2.1.x its options were gated on `model === 'gpt-image-1'`, so 1.5 requests carried `response_format` (a 400) and silently dropped `background`/`output_format`/`moderation`/`input_fidelity`. All GPT Image models now share one code path.
- **Streaming exists.** The 2.1.0 changelog announced partial-image streaming; only a constraints entry shipped. `streamImage`, `generateImageStream`, `streamImageEdit`, `generateImageEditStream`, and `--stream` are new in 3.0.0.
- **`--dry-run` validates.** Previously it printed parameters and declared them valid without checking.
- **`saveImages` `format` is optional** and defaults to the response's `output_format`.
- **Output directories** are named by the full model id (`datasets/openai/gpt-image-2.5-flare/`), not a shortened alias.
- New client-side rules: `background: transparent` with `output_format: jpeg` and `output_compression` without jpeg/webp are rejected before the request; edit inputs are magic-byte checked before upload.
- **Batch exit code.** A `--prompt` batch with any failed prompt now exits 1 and lists the failures; 2.x printed the success banner and exited 0 even when every prompt failed.
- **Rate limiting** is serialized across concurrent calls on one instance; 2.x spaced only sequential callers.
- Errors are `OpenAIImageAPIError` instances with `status`/`code`/`type`/`apiMessage`/`cause`; messages are unchanged.
- **Library log level defaults to `WARNING`** (was `INFO`): `new OpenAIImageAPI()` no longer writes a progress line to stdout on every request. Pass `logLevel: 'INFO'` to restore. The CLIs are unchanged (`--log-level`, default INFO). Note that in 3.0.0 itself `WARNING` muted everything — see the `logLevel` note under [API Methods](#api-methods).
- **Bounded buffers.** Buffered responses are capped at 256 MiB (`maxContentLength`/`maxBodyLength`) and a single SSE event at 128 MiB; both are far above any real image and exist so a hostile or broken upstream cannot exhaust memory.
- Removed utilities: `validateImageUrl`, `downloadImage`, `imageToBase64`, `validateImageFile`, `pause` (`openai-image-api/utils`). The first three served DALL-E URL responses; the package no longer fetches anything but the API itself. `RequestOptions` and `ImageFileConstraints` types are gone with them.

## Releasing

Releases are published by hand; CI (`.github/workflows/ci.yml`) gates every push and pull request but never publishes.

```bash
npm run verify                       # lint, format, type-check src + tests, build, test
npm run check:reference              # config still matches OpenAI's published reference
# edit CHANGELOG.md: move [Unreleased] under a new version heading with today's date
npm version <major|minor|patch> -m "chore(release): %s"   # bumps package.json, commits, tags v<version>
git push origin main --follow-tags   # wait for CI to go green on the release commit
npm publish                          # prompts for the npm one-time password
gh release create v<version> --notes-from-tag  # optional
```

`prepublishOnly` runs `npm run check:release` and then rebuilds `dist/`. The check refuses to publish when the CHANGELOG has no heading for `package.json`'s version, when `[Unreleased]` still holds entries, when the committed `dist/` differs from a fresh build, or when `npm pack` would ship anything besides `dist/`, `src/`, `README.md`, `LICENSE` and `package.json`. `npm run check:release -- --control` proves it can fail. Publish after CI is green on the pushed release commit, not before: a tag that fails CI after the tarball is on npm cannot be un-published cleanly.

## Additional Resources

- [OpenAI Image API Reference](https://developers.openai.com/api/reference/resources/images)
- [Image Generation Guide](https://developers.openai.com/api/docs/guides/image-generation)
- [Model Deprecations](https://developers.openai.com/api/docs/deprecations)
- [OpenAI Platform](https://platform.openai.com/)

## Related Packages

This package is part of the img-gen ecosystem. Check out these other AI generation services:

- [`ideogram-api`](https://github.com/aself101/ideogram-api) - Ideogram API wrapper for image generation, editing, remixing, and manipulation
- [`bfl-api`](https://github.com/aself101/bfl-api) - Black Forest Labs API wrapper for FLUX and Kontext models
- [`stability-ai-api`](https://github.com/aself101/stability-ai-api) - Stability AI API wrapper for Stable Diffusion 3.5 and image upscaling
- [`google-genai-api`](https://github.com/aself101/google-genai-api) - Google Generative AI (Imagen) wrapper

---

**Disclaimer:** This project is an independent community wrapper and is not affiliated with OpenAI.

## License

This project is licensed under the MIT License - see the LICENSE file for details.

/**
 * OpenAI Image API Wrapper
 *
 * Main API wrapper class for interacting with OpenAI's Image API using the
 * GPT Image model family (gpt-image-2.6-sunburst, gpt-image-2.6-flare,
 * gpt-image-2.5-sunburst, gpt-image-2.5-flare, and gpt-image-2).
 *
 * All generation methods follow a consistent pattern:
 * 1. Verify API key is set
 * 2. Validate parameters against the model's published constraints
 * 3. Build request payload (JSON for generations; for edits, multipart when
 *    the inputs are local files, JSON when they are file ids or URLs)
 * 4. Submit request — buffered, or streamed as Server-Sent Events
 * 5. Return response with base64 image data
 *
 * @example
 * const api = new OpenAIImageAPI();
 * const result = await api.generateImage({
 *   prompt: 'a cat',
 *   model: 'gpt-image-2.6-flare',
 *   size: '1536x1024',
 *   quality: 'high',
 * });
 * await api.saveImages(result, './out', 'cat');
 */

import axios, { type AxiosResponse } from 'axios';
import FormData from 'form-data';
import path from 'path';
import { Readable } from 'stream';
import {
  getOpenAIApiKey,
  BASE_URL,
  ENDPOINTS,
  DEFAULT_MODEL,
  DEFAULT_EDIT_MODEL,
  validateModelParams,
  getModelConstraints,
  getModelDeprecation,
  deprecationNotice,
} from './config.js';
import { OpenAIImageAPIError, apiErrorBody } from './errors.js';
import {
  decodeBase64Image,
  parseSSEStream,
  readStreamToString,
  openValidatedImage,
  closeValidatedImage,
  validateOutputPath,
  assertSafeBaseFilename,
  getErrorMessage,
  createPackageLogger,
  assertHttpsBaseUrl,
  assertNumberOption,
  redactKey,
  type ValidatedImage,
} from './utils.js';
import type {
  APIOptions,
  GenerateImageParams,
  EditImageParams,
  StreamImageParams,
  StreamEditImageParams,
  StreamHandlers,
  ImageModel,
  ImageResponse,
  ImageGenerationStreamEvent,
  ImageEditStreamEvent,
  ImageStreamEvent,
  ImageGenerationCompletedEvent,
  ImageEditCompletedEvent,
  ImageReference,
  EditImageInput,
  Logger,
} from './types.js';

// Re-export every public type so `import { OpenAIImageAPI, type ImageModel } from 'openai-image-api'`
// works from the main entry; the `./types` subpath remains available.
export type * from './types.js';
export { OpenAIImageAPIError } from './errors.js';
export { OpenAIAdminAPI } from './admin-api.js';
export { assessImageCosts } from './cost.js';
export type * from './cost.js';

/**
 * A request body, discriminated so the header builder cannot be handed a JSON
 * object while told it is multipart (or the reverse).
 */
type RequestBody = { kind: 'json'; data: Record<string, unknown> } | { kind: 'multipart'; form: FormData };

/** Inputs an edit request will upload, opened and validated */
interface EditInputs {
  images: ValidatedImage[];
  mask?: ValidatedImage;
  markup?: ValidatedImage;
}

/**
 * How an edit's inputs travel. Local paths go multipart (the bytes are
 * uploaded); references go JSON (the API fetches them). OpenAI's edit body is
 * one or the other, so a request mixing the two is refused before sending.
 */
type EditPlan =
  | { kind: 'multipart'; images: string[]; mask?: string; markup?: string }
  | { kind: 'json'; images: ImageReference[]; mask?: ImageReference; markup?: ImageReference };

/** Longest `image_url` the reference accepts (`maxLength` on every reference field) */
const IMAGE_URL_MAX_LENGTH = 20_971_520;

/**
 * Schemes an `image_url` may use. The reference asks for "a fully qualified URL
 * or base64-encoded data URL" on image and mask inputs (markup's text says
 * HTTPS); http is not excluded, so it is not refused here. The API fetches the
 * URL, not this package.
 */
const IMAGE_URL_SCHEMES = new Set(['https:', 'http:', 'data:']);

/**
 * Check one reference's shape: exactly one of `file_id` / `image_url`, as a
 * non-empty string. Returns an error message, or null when well-formed.
 */
function referenceShapeError(ref: unknown, label: string): string | null {
  if (typeof ref !== 'object' || ref === null) return `${label} must be a file path or { file_id } / { image_url }`;
  const { file_id: fileId, image_url: imageUrl } = ref as { file_id?: unknown; image_url?: unknown };
  const hasFile = fileId !== undefined;
  const hasUrl = imageUrl !== undefined;
  if (hasFile === hasUrl) return `${label} must have exactly one of file_id or image_url`;
  const value = hasFile ? fileId : imageUrl;
  if (typeof value !== 'string' || value.length === 0) {
    return `${label}.${hasFile ? 'file_id' : 'image_url'} must be a non-empty string`;
  }
  return null;
}

/** Check an `image_url` against the reference's published rules; null when acceptable */
function imageUrlError(url: string, label: string): string | null {
  if (url.length > IMAGE_URL_MAX_LENGTH) {
    return `${label}.image_url is ${url.length.toLocaleString()} characters; the limit is ${IMAGE_URL_MAX_LENGTH.toLocaleString()}`;
  }
  let scheme: string;
  try {
    scheme = new URL(url).protocol;
  } catch {
    return `${label}.image_url is not a fully qualified URL or data URL`;
  }
  if (!IMAGE_URL_SCHEMES.has(scheme)) {
    return `${label}.image_url must be an http(s):// URL or a base64 data: URL (got ${scheme})`;
  }
  return null;
}

/** Narrow parsed SSE JSON to an object carrying a string `type` discriminator */
function isTypedEvent(value: unknown): value is { type: string } {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

/**
 * Narrow a typed event to an image-bearing event: the one field every
 * partial/completed event must carry for the consumer to do anything with it.
 */
function isImageEvent(value: { type: string }): value is { type: string; b64_json: string } {
  return typeof (value as { b64_json?: unknown }).b64_json === 'string';
}

/**
 * Read the message off a terminal `error` stream event. The Image API's
 * streaming error shape is not in the reference we hold; both the nested
 * `{ error: { message } }` and the flat `{ message }` (the Responses-API
 * streaming convention) forms are accepted. [VERIFY against a live error event]
 */
function streamErrorMessage(value: { type: string }): string {
  const v = value as { error?: { message?: unknown }; message?: unknown };
  if (typeof v.error?.message === 'string') return v.error.message;
  if (typeof v.message === 'string') return v.message;
  return 'unknown error';
}

/** Default per-request timeout; see APIOptions.requestTimeout for rationale */
const DEFAULT_REQUEST_TIMEOUT = 180_000;

/**
 * Ceiling on a buffered (non-streaming) response body. Ten `max`-quality 4K
 * images as base64 fit well inside this; it exists so a hostile or broken
 * upstream cannot make axios buffer without limit.
 */
const MAX_RESPONSE_BYTES = 256 * 1024 * 1024;

/**
 * Redirects are never followed. The OpenAI API does not redirect, and
 * follow-redirects has carried the Authorization header across a cross-origin
 * redirect (fixed in 1.16.1); with a gateway baseUrl that redirects, a followed
 * redirect could hand the API key to another host. A 3xx is returned as an
 * error carrying its status instead.
 */
const MAX_REDIRECTS = 0;

/**
 * Wrapper class for the OpenAI Image API.
 *
 * Provides methods to generate and edit images with GPT Image models, with
 * buffered and streaming (partial-image) variants of each.
 */
export class OpenAIImageAPI {
  private logger: Logger;
  private apiKey: string;
  private baseUrl: string;
  private rateLimitDelay: number;
  private requestTimeout: number;
  private skipValidation: boolean;
  private lastRequestTime: number;
  /**
   * Serializes rate-limit waits. Without it, concurrent callers on one
   * instance all read the same lastRequestTime, sleep the same delay, and fire
   * together — the burst the limiter exists to prevent.
   */
  private rateLimitQueue: Promise<void>;
  /** Models already warned about, so a batch does not repeat the notice */
  private deprecationWarned: Set<string>;
  /** Whether the `user` deprecation notice has been logged on this instance */
  private userParamWarned: boolean;

  /**
   * Initialize OpenAIImageAPI instance.
   *
   * @param options - Configuration options
   * @param options.apiKey - OpenAI API key. If null, reads from environment.
   * @param options.baseUrl - API base URL (default: https://api.openai.com)
   * @param options.logLevel - Logging level (DEBUG, INFO, WARNING, ERROR). Default WARNING: a library
   *   should not write progress lines to a host's stdout unasked. The CLI sets INFO explicitly.
   * @param options.rateLimitDelay - Minimum milliseconds between API requests (default: 1000)
   * @param options.requestTimeout - Per-request timeout in milliseconds (default: 180000)
   * @param options.skipValidation - Send requests without the client-side constraint check (default: false)
   */
  constructor({
    apiKey = null,
    baseUrl = BASE_URL,
    logLevel = 'WARNING',
    rateLimitDelay = 1000,
    requestTimeout = DEFAULT_REQUEST_TIMEOUT,
    skipValidation = false,
  }: APIOptions = {}) {
    this.logger = createPackageLogger(logLevel);

    try {
      assertHttpsBaseUrl(baseUrl);
      assertNumberOption('rateLimitDelay', rateLimitDelay, 0);
      assertNumberOption('requestTimeout', requestTimeout, 1);
    } catch (error) {
      throw new OpenAIImageAPIError(getErrorMessage(error), { type: 'configuration_error' });
    }

    // Set API key
    this.apiKey = apiKey || getOpenAIApiKey();
    this.baseUrl = baseUrl;

    // Rate limiting and timeouts
    this.rateLimitDelay = rateLimitDelay;
    this.requestTimeout = requestTimeout;
    this.skipValidation = skipValidation;
    this.lastRequestTime = 0;
    this.rateLimitQueue = Promise.resolve();
    this.deprecationWarned = new Set();
    this.userParamWarned = false;

    this.logger.info('OpenAIImageAPI initialized successfully');
  }

  /**
   * Verify that API key is set.
   *
   * @throws Error If API key is not set
   */
  private _verifyApiKey(): void {
    if (!this.apiKey) {
      throw new OpenAIImageAPIError(
        'API key not set. Please provide apiKey during initialization ' + 'or set OPENAI_API_KEY environment variable.',
        { type: 'configuration_error' }
      );
    }
  }

  /**
   * Redact API key for logging purposes.
   *
   * @param apiKey - API key to redact
   * @returns Redacted API key showing only last 4 characters
   */
  private _redactApiKey(apiKey: string): string {
    return redactKey(apiKey);
  }

  /**
   * Log a one-time warning when a model with an announced shutdown is used.
   */
  private _warnIfDeprecated(model: string): void {
    const deprecation = getModelDeprecation(model);
    if (!deprecation || this.deprecationWarned.has(model)) return;
    this.deprecationWarned.add(model);
    this.logger.warn(deprecationNotice(model, deprecation));
  }

  /**
   * Log a one-time notice when the deprecated `user` parameter is sent. It is
   * still sent: the API keeps accepting it and falls back to it when
   * `safety_identifier` is empty.
   */
  private _warnIfUserParam(params: { user?: string; safety_identifier?: string }): void {
    if (!params.user || this.userParamWarned) return;
    this.userParamWarned = true;
    this.logger.warn(
      params.safety_identifier
        ? '`user` is deprecated and ignored when `safety_identifier` is set; drop `user`'
        : '`user` is deprecated by OpenAI; send the same identifier as `safety_identifier`'
    );
  }

  /**
   * Sanitize error message for production use.
   *
   * @param error - Error object
   * @param status - HTTP status code
   * @returns Sanitized error message
   */
  private _sanitizeErrorMessage(error: unknown, status: number): string {
    // In production, return generic messages to avoid information disclosure
    if (process.env.NODE_ENV === 'production') {
      const genericMessages: Record<number, string> = {
        400: 'Invalid request parameters',
        401: 'Authentication failed',
        403: 'Access forbidden',
        404: 'Resource not found',
        429: 'Rate limit exceeded',
        500: 'Service error',
        502: 'Service temporarily unavailable',
        503: 'Service temporarily unavailable',
      };

      return genericMessages[status] || 'An error occurred';
    }

    // In development, return detailed error messages
    return apiErrorBody(error)?.message || getErrorMessage(error) || 'Unknown error';
  }

  /**
   * Translate an axios failure into the package's error vocabulary.
   *
   * @param error - Whatever axios rejected with
   * @throws Error Always
   */
  private _throwApiError(error: unknown): never {
    // Errors already in our vocabulary (e.g. a terminal stream event) pass through
    if (error instanceof OpenAIImageAPIError) throw error;

    this.logger.error(`API request failed: ${getErrorMessage(error)}`);

    const response = (error as { response?: { status: number } } | null)?.response;
    if (response) {
      const status = response.status;
      const body = apiErrorBody(error);
      // The raw API message is always logged at debug so a sanitized production
      // message can still be traced by the operator holding the logs.
      if (body?.message) {
        this.logger.debug(
          `API error body: status=${status} type=${body.type ?? '-'} code=${body.code ?? '-'} message=${body.message}`
        );
      }
      const sanitizedMessage = this._sanitizeErrorMessage(error, status);
      const details = { status, code: body?.code, type: body?.type, apiMessage: body?.message, cause: error };

      if (status === 401) {
        throw new OpenAIImageAPIError('Authentication failed. Please check your API key.', details);
      } else if (status === 400) {
        throw new OpenAIImageAPIError(`Bad request: ${sanitizedMessage}`, details);
      } else if (status === 429) {
        throw new OpenAIImageAPIError('Rate limit exceeded. Please try again later.', details);
      } else if (status === 500 || status === 502 || status === 503) {
        throw new OpenAIImageAPIError('OpenAI service error. Please try again later.', details);
      } else {
        throw new OpenAIImageAPIError(`API error (${status}): ${sanitizedMessage}`, details);
      }
    }

    // No HTTP response: point at the knob or check most likely to resolve it
    const code = (error as { code?: unknown } | null)?.code;
    const hint =
      code === 'ECONNABORTED' || /timeout/i.test(getErrorMessage(error))
        ? ` (the request exceeded requestTimeout=${this.requestTimeout}ms; raise it in APIOptions for high-quality or large renders)`
        : code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN'
          ? ` (could not reach ${this.baseUrl}; check network access and any baseUrl override)`
          : '';
    throw new OpenAIImageAPIError(`Request failed: ${getErrorMessage(error)}${hint}`, { cause: error });
  }

  /**
   * Enforce the minimum delay between requests, then stamp this one.
   */
  private _rateLimit(): Promise<void> {
    const turn = this.rateLimitQueue.then(async () => {
      const timeSinceLastRequest = Date.now() - this.lastRequestTime;

      if (this.lastRequestTime > 0 && timeSinceLastRequest < this.rateLimitDelay) {
        const delay = this.rateLimitDelay - timeSinceLastRequest;
        this.logger.debug(`Rate limit: waiting ${delay}ms before next request`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }

      this.lastRequestTime = Date.now();
    });
    // The chain must never reject or every later caller would be stuck
    this.rateLimitQueue = turn.catch(() => undefined);
    return turn;
  }

  /**
   * Build request headers; multipart bodies supply their own Content-Type
   * (with boundary) via form-data.
   */
  private _headers(body: RequestBody): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (body.kind === 'multipart') {
      Object.assign(headers, body.form.getHeaders());
    } else {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  /**
   * Make a buffered HTTP request to the OpenAI API.
   *
   * @param method - HTTP method (GET, POST)
   * @param endpoint - API endpoint path
   * @param body - Request body, or null for GET
   * @param options.rateLimited - The caller already awaited _rateLimit() (edits
   *   do, so input files are opened after the sleep rather than held across it)
   * @returns JSON response from API
   */
  private async _makeRequest(
    method: string,
    endpoint: string,
    body: RequestBody | null = null,
    options: { rateLimited?: boolean } = {}
  ): Promise<ImageResponse> {
    if (!options.rateLimited) await this._rateLimit();

    const url = `${this.baseUrl}${endpoint}`;
    const headers = this._headers(body ?? { kind: 'json', data: {} });
    const data = body === null ? undefined : body.kind === 'json' ? body.data : body.form;

    this.logger.debug(`API request: ${method} ${endpoint}`, {
      headers: { ...headers, Authorization: `Bearer ${this._redactApiKey(this.apiKey)}` },
    });

    try {
      let response: AxiosResponse<ImageResponse>;

      const limits = {
        maxContentLength: MAX_RESPONSE_BYTES,
        maxBodyLength: MAX_RESPONSE_BYTES,
        maxRedirects: MAX_REDIRECTS,
      };
      if (method.toUpperCase() === 'GET') {
        response = await axios.get(url, { headers, timeout: this.requestTimeout, ...limits });
      } else if (method.toUpperCase() === 'POST') {
        response = await axios.post(url, data, { headers, timeout: this.requestTimeout, ...limits });
      } else {
        throw new Error(`Unsupported HTTP method: ${method}`);
      }

      this.logger.debug(`API request successful: ${method} ${endpoint}`);
      const body: unknown = response.data;
      if (typeof body !== 'object' || body === null || !Array.isArray((body as { data?: unknown }).data)) {
        throw new OpenAIImageAPIError(
          `Unexpected response shape from ${endpoint}: expected an object with a data[] array`,
          { status: response.status }
        );
      }
      return body as ImageResponse;
    } catch (error) {
      this._throwApiError(error);
    }
  }

  /**
   * Make a streaming POST to the OpenAI API and yield parsed SSE events.
   *
   * On a non-2xx status axios rejects with `response.data` as a Readable; the
   * body is drained and parsed so the API's own error message reaches the
   * caller instead of `[object Object]`.
   *
   * @param endpoint - API endpoint path
   * @param body - Request body
   * @param options.rateLimited - The caller already awaited _rateLimit()
   */
  private async *_makeStreamRequest<E extends ImageStreamEvent>(
    endpoint: string,
    body: RequestBody,
    options: { rateLimited?: boolean } = {}
  ): AsyncGenerator<E> {
    if (!options.rateLimited) await this._rateLimit();

    const url = `${this.baseUrl}${endpoint}`;
    const headers = { ...this._headers(body), Accept: 'text/event-stream' };
    const data = body.kind === 'json' ? body.data : body.form;

    this.logger.debug(`API stream request: POST ${endpoint}`, {
      headers: { ...headers, Authorization: `Bearer ${this._redactApiKey(this.apiKey)}` },
    });

    let stream: Readable;
    try {
      const response: AxiosResponse<Readable> = await axios.post(url, data, {
        headers,
        timeout: this.requestTimeout,
        responseType: 'stream',
        maxRedirects: MAX_REDIRECTS,
      });
      stream = response.data;
    } catch (error) {
      // Recover the JSON error body from the stream so the message is useful
      const response = (error as { response?: { status: number; data?: unknown } } | null)?.response;
      if (response && response.data instanceof Readable) {
        let text = '';
        try {
          text = await readStreamToString(response.data);
          response.data = JSON.parse(text);
        } catch (parseError) {
          this.logger.debug(`Stream error body was not JSON (${getErrorMessage(parseError)}): ${text.slice(0, 500)}`);
          response.data = undefined;
        }
      }
      this._throwApiError(error);
    }

    // Mid-body failures (idle timeout, connection reset) surface from the
    // iterator, not from axios.post, so they are routed through the same
    // translation as pre-headers failures.
    try {
      for await (const raw of parseSSEStream(stream)) {
        if (!raw.data) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.data);
        } catch {
          this.logger.warn(`Skipping unparseable stream event (${raw.event ?? 'no event name'})`);
          continue;
        }
        if (!isTypedEvent(parsed)) {
          this.logger.warn(`Skipping stream event without a type field (${raw.event ?? 'no event name'})`);
          continue;
        }
        // The API may surface an error as a terminal event rather than a status
        if (parsed.type === 'error') {
          throw new OpenAIImageAPIError(`Stream error: ${streamErrorMessage(parsed)}`, { type: 'stream_error' });
        }
        if (!isImageEvent(parsed)) {
          this.logger.warn(`Skipping ${parsed.type} event without b64_json`);
          continue;
        }
        // SAFETY: narrowed on `type` and `b64_json`, the two fields consumers
        // branch on; the remaining documented fields are trusted, the same
        // trust the non-streaming path places in axios's parsed JSON body.
        yield parsed as E;
      }
    } catch (error) {
      this._throwApiError(error);
    } finally {
      // Whether the loop completed, threw, or the consumer broke out early,
      // release the socket rather than leaving the response half-read.
      if (!stream.destroyed) stream.destroy();
    }
  }

  /**
   * Build the JSON payload for a generation request.
   */
  private _buildGeneratePayload(params: StreamImageParams & { stream?: boolean }): Record<string, unknown> {
    const {
      prompt,
      model = DEFAULT_MODEL,
      size,
      quality,
      n,
      background,
      output_format,
      output_compression,
      moderation,
      partial_images,
      stream,
    } = params;

    const payload: Record<string, unknown> = { prompt, model };
    if (n !== undefined) payload.n = n;
    if (size) payload.size = size;
    if (quality) payload.quality = quality;
    if (background) payload.background = background;
    if (output_format) payload.output_format = output_format;
    if (output_compression !== undefined) payload.output_compression = output_compression;
    if (moderation) payload.moderation = moderation;
    Object.assign(payload, this._sharedOptionalFields(params));
    // partial_images is meaningful only on a streaming request; a buffered
    // call that carries it (JS caller, spread object) would be a likely 400
    if (stream) {
      payload.stream = true;
      if (partial_images !== undefined) payload.partial_images = partial_images;
    }
    return payload;
  }

  /**
   * The 2.6-era optional fields, shared by the generation payload and the JSON
   * edit payload: present when set, absent otherwise.
   */
  private _sharedOptionalFields(params: StreamImageParams | StreamEditImageParams): Record<string, unknown> {
    const { complexity, frame_count, frame_duration_ms, svg, safety_identifier, user } = params;
    const fields: Record<string, unknown> = {};
    if (complexity) fields.complexity = complexity;
    if (frame_count !== undefined) fields.frame_count = frame_count;
    if (frame_duration_ms !== undefined) fields.frame_duration_ms = frame_duration_ms;
    // svg is compacted to the keys actually set, so a JSON body and a multipart
    // form carry the same thing: multipart cannot express `{}` or a null, and
    // "when model selection is disabled, omit this object" (reference).
    const effort = svg?.reasoning?.effort;
    const compactSvg = {
      ...(svg?.model !== undefined ? { model: svg.model } : {}),
      ...(effort !== undefined && effort !== null ? { reasoning: { effort } } : {}),
    };
    if (Object.keys(compactSvg).length > 0) fields.svg = compactSvg;
    if (safety_identifier) fields.safety_identifier = safety_identifier;
    if (user) fields.user = user;
    return fields;
  }

  /**
   * Append fields to a multipart form, flattening nested objects into bracket
   * keys (`svg[reasoning][effort]`). The guide names `svg[model]` for multipart;
   * deeper keys follow the same convention, and the live API accepted
   * `svg[reasoning][effort]` on an edit (scripts/battery-live.mjs row
   * edit-multipart-svg-effort, 2026-12-13).
   */
  private _appendFormFields(form: FormData, fields: Record<string, unknown>, prefix?: string): void {
    for (const [key, value] of Object.entries(fields)) {
      const name = prefix ? `${prefix}[${key}]` : key;
      if (value === undefined || value === null) continue;
      if (typeof value === 'object') {
        this._appendFormFields(form, value as Record<string, unknown>, name);
      } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        form.append(name, String(value));
      }
    }
  }

  /**
   * Build the JSON body for an edit whose inputs are references. Same fields
   * as the multipart form; inputs travel as `images` / `mask` / `markup`
   * objects, which is the reference's JSON shape.
   */
  private _buildEditJson(
    params: StreamEditImageParams & { stream?: boolean },
    plan: Extract<EditPlan, { kind: 'json' }>
  ): Record<string, unknown> {
    const { prompt, model = DEFAULT_EDIT_MODEL, size, n, quality, input_fidelity, background } = params;
    const { output_format, output_compression, moderation, partial_images, stream } = params;
    const payload: Record<string, unknown> = { images: plan.images, prompt, model };
    if (plan.mask) payload.mask = plan.mask;
    if (plan.markup) payload.markup = plan.markup;
    if (n !== undefined) payload.n = n;
    if (size) payload.size = size;
    if (quality) payload.quality = quality;
    if (input_fidelity) payload.input_fidelity = input_fidelity;
    if (background) payload.background = background;
    if (output_format) payload.output_format = output_format;
    if (output_compression !== undefined) payload.output_compression = output_compression;
    if (moderation) payload.moderation = moderation;
    Object.assign(payload, this._sharedOptionalFields(params));
    if (stream) {
      payload.stream = true;
      if (partial_images !== undefined) payload.partial_images = partial_images;
    }
    return payload;
  }

  /**
   * Build the multipart form for an edit request from inputs already opened
   * and validated. Each part streams from the validated handle (the same
   * descriptor whose header was checked), with an explicit filename, content
   * type and length so form-data derives nothing from the path.
   *
   * Images are appended under `image[]` for every GPT Image model — the
   * reference's own curl examples use that key with gpt-image-2.6-flare.
   */
  private _buildEditForm(params: StreamEditImageParams & { stream?: boolean }, inputs: EditInputs): FormData {
    const {
      prompt,
      model = DEFAULT_EDIT_MODEL,
      size,
      n,
      quality,
      input_fidelity,
      background,
      output_format,
      output_compression,
      moderation,
      partial_images,
      stream,
    } = params;

    const formData = new FormData();
    const part = (img: ValidatedImage) => ({
      filename: img.filename,
      contentType: img.mimeType,
      knownLength: img.size,
    });
    for (const img of inputs.images) {
      formData.append('image[]', img.handle.createReadStream({ autoClose: true }), part(img));
    }

    formData.append('prompt', prompt);
    formData.append('model', model);
    if (n !== undefined) formData.append('n', n.toString());
    if (size) formData.append('size', size);
    if (quality) formData.append('quality', quality);
    if (inputs.mask) {
      formData.append('mask', inputs.mask.handle.createReadStream({ autoClose: true }), part(inputs.mask));
    }
    if (inputs.markup) {
      formData.append('markup', inputs.markup.handle.createReadStream({ autoClose: true }), part(inputs.markup));
    }
    if (input_fidelity) formData.append('input_fidelity', input_fidelity);
    if (background) formData.append('background', background);
    if (output_format) formData.append('output_format', output_format);
    if (output_compression !== undefined) formData.append('output_compression', output_compression.toString());
    if (moderation) formData.append('moderation', moderation);
    this._appendFormFields(formData, this._sharedOptionalFields(params));
    if (stream) {
      formData.append('stream', 'true');
      if (partial_images !== undefined) formData.append('partial_images', partial_images.toString());
    }
    return formData;
  }

  /** Throw a client-side rejection in the package's error vocabulary */
  private _reject(message: string, type: 'validation_error' | 'input_error', cause?: unknown): never {
    throw new OpenAIImageAPIError(message, { type, cause });
  }

  /**
   * Run the constraint check unless the caller opted out. In skip mode the
   * request is sent as-is and the API's own answer is what the caller gets.
   */
  private _validate(model: string, params: StreamImageParams | StreamEditImageParams, streaming: boolean): void {
    if (streaming && params.n !== undefined && params.n !== 1) {
      // This package's streaming wrappers return on the first completed event;
      // a multi-image stream would bill images this code never surfaces.
      this._reject('Streaming requests generate a single image; omit n or set it to 1', 'validation_error');
    }
    if (this.skipValidation) {
      if (!getModelConstraints(model)) {
        this.logger.warn(`Model ${model} is not in this package's catalogue; sending unvalidated (validation skipped)`);
      }
      return;
    }
    const validation = validateModelParams(model, params, { streaming });
    if (!validation.valid) {
      const hint =
        validation.errors.length === 1 && validation.errors[0]?.startsWith('Unknown model')
          ? '\n  (pass skipValidation: true to send it to the API anyway)'
          : '';
      this._reject(`Parameter validation failed:\n  - ${validation.errors.join('\n  - ')}${hint}`, 'validation_error');
    }
  }

  /**
   * Refuse an svg object that would be sent without svg.model. The reference
   * allows two shapes on both endpoints: "When model selection is enabled,
   * supply svg.model. When model selection is disabled, omit this object."
   * An effort-only svg fits neither. Live, generations and edits both answer
   * 400 "SVG generation requires 'svg.model'" (scripts/battery-live.mjs,
   * 2026-12-13); until then edits let it through. An svg that compacts to
   * nothing (`{}`, a null effort) is absent, as an empty mask is.
   */
  private _requireSvgModel(params: StreamImageParams | StreamEditImageParams): void {
    // With another output format, validateModelParams names the real problem
    // ("svg options are only valid with output_format svg")
    if (this.skipValidation || params.output_format !== 'svg') return;
    const sent = this._sharedOptionalFields(params).svg as { model?: unknown } | undefined;
    if (sent && sent.model === undefined) {
      this._reject(
        'svg needs svg.model (projects with SVG model selection); without model selection, omit svg entirely',
        'validation_error'
      );
    }
  }

  /**
   * Shared pre-flight for generation requests.
   */
  private _prepareGenerate(params: StreamImageParams, streaming: boolean = false): ImageModel {
    this._verifyApiKey();
    const model = params.model ?? DEFAULT_MODEL;

    if (!params.prompt) {
      this._reject('Prompt is required', 'validation_error');
    }
    this._requireSvgModel(params);

    // Before validation, so a rejected request on a deprecated model still
    // names the shutdown and the replacements
    this._warnIfDeprecated(model);
    this._validate(model, params, streaming);
    this._warnIfUserParam(params);
    return model;
  }

  /**
   * Shared pre-flight for edit requests: parameter checks only, no filesystem.
   * Returns the model and how the inputs will travel.
   */
  private _prepareEdit(
    params: StreamEditImageParams,
    streaming: boolean = false
  ): { model: ImageModel; plan: EditPlan } {
    this._verifyApiKey();
    const model = params.model ?? DEFAULT_EDIT_MODEL;

    if (!params.image || (Array.isArray(params.image) && params.image.length === 0)) {
      this._reject('Image is required for edit operation', 'validation_error');
    }
    if (!params.prompt) {
      this._reject('Prompt is required', 'validation_error');
    }
    this._requireSvgModel(params);

    const constraints = getModelConstraints(model);
    const images = Array.isArray(params.image) ? params.image : [params.image];

    if (constraints) {
      if (!constraints.supportsEdit) {
        this._reject(`Model ${model} does not support image editing`, 'validation_error');
      }
      if (images.length > constraints.editMaxImages && !this.skipValidation) {
        this._reject(`${model} accepts at most ${constraints.editMaxImages} input images`, 'validation_error');
      }
    }

    const plan = this._planEditInputs(params);
    this._warnIfDeprecated(model);
    this._validate(model, params, streaming);
    this._warnIfUserParam(params);
    return { model, plan };
  }

  /**
   * Decide the body form from the inputs and check each reference's shape.
   * Shape and mixing are checked even under skipValidation: without them the
   * package cannot build a body at all. The URL rules (scheme, length) are the
   * API's, so skipValidation leaves those to the API.
   */
  private _planEditInputs(params: StreamEditImageParams): EditPlan {
    const images: EditImageInput[] = Array.isArray(params.image) ? params.image : [params.image];
    // An empty or null mask/markup is absent, as mask was through 3.x
    // (`maskPath ?? null` from a JS caller must not read as an input)
    const mask = params.mask || undefined;
    const markup = params.markup || undefined;
    const labelled: [EditImageInput, string][] = images.map((input, i) => [input, `image[${i}]`]);
    if (mask) labelled.push([mask, 'mask']);
    if (markup) labelled.push([markup, 'markup']);

    const local = labelled.filter(([input]) => typeof input === 'string');
    if (local.length === labelled.length) {
      return {
        kind: 'multipart',
        images: images as string[],
        mask: mask as string | undefined,
        markup: markup as string | undefined,
      };
    }
    if (local.length > 0) {
      this._reject(
        `Edit inputs must be all local file paths (sent as multipart) or all { file_id } / { image_url } ` +
          `references (sent as JSON); got paths for ${local.map(([, label]) => label).join(', ')} ` +
          'alongside references. Upload the files first, or pass them as data: URLs.',
        'validation_error'
      );
    }

    for (const [input, label] of labelled) {
      const shape = referenceShapeError(input, label);
      if (shape) this._reject(shape, 'validation_error');
      const url = (input as ImageReference).image_url;
      if (url !== undefined && !this.skipValidation) {
        const urlProblem = imageUrlError(url, label);
        if (urlProblem) this._reject(urlProblem, 'validation_error');
      }
    }
    return {
      kind: 'json',
      images: images as ImageReference[],
      mask: mask as ImageReference | undefined,
      markup: markup as ImageReference | undefined,
    };
  }

  /**
   * Open and validate every input file for a multipart edit. Called after the
   * rate-limit sleep so descriptors are not held across it. On any failure
   * every handle opened so far is closed before the error propagates. The
   * markup layer must be a PNG (it carries the transparency the API reads).
   */
  private async _openEditInputs(
    plan: Extract<EditPlan, { kind: 'multipart' }>,
    model: ImageModel
  ): Promise<EditInputs> {
    const maxSize = getModelConstraints(model)?.imageMaxSize;
    const opened: ValidatedImage[] = [];
    const open = async (file: string): Promise<ValidatedImage> => {
      const image = await openValidatedImage(file, maxSize);
      opened.push(image);
      return image;
    };
    try {
      const images: ValidatedImage[] = [];
      for (const file of plan.images) images.push(await open(file));
      const mask = plan.mask !== undefined ? await open(plan.mask) : undefined;
      const markup = plan.markup !== undefined ? await open(plan.markup) : undefined;
      if (markup && markup.mimeType !== 'image/png') {
        throw new Error(`Markup must be a transparent PNG: ${markup.path} is ${markup.mimeType}`);
      }
      return { images, mask, markup };
    } catch (error) {
      await Promise.all(opened.map(closeValidatedImage));
      this._reject(getErrorMessage(error), 'input_error', error);
    }
  }

  /** Release every handle an edit opened; harmless when streams already closed them */
  private async _closeEditInputs(inputs: EditInputs): Promise<void> {
    const all = [...inputs.images, inputs.mask, inputs.markup].filter((i): i is ValidatedImage => i !== undefined);
    await Promise.all(all.map(closeValidatedImage));
  }

  /**
   * Build an edit's request body. Multipart opens the input files (the caller
   * must close them, via the returned inputs); JSON opens nothing.
   *
   * If building the form throws, the inputs are closed here: the callers'
   * try/finally starts only after this returns, so through the 4.0.0 candidate
   * a throw in _buildEditForm leaked every descriptor and surfaced as a raw
   * TypeError (tracker fce6f3c9). Validation now rejects the inputs that
   * reached it; this is the backstop for the next one.
   */
  private async _editBody(
    params: StreamEditImageParams & { stream?: boolean },
    model: ImageModel,
    plan: EditPlan
  ): Promise<{ body: RequestBody; inputs?: EditInputs }> {
    if (plan.kind === 'json') {
      return { body: { kind: 'json', data: this._buildEditJson({ ...params, model }, plan) } };
    }
    const inputs = await this._openEditInputs(plan, model);
    try {
      return { body: { kind: 'multipart', form: this._buildEditForm({ ...params, model }, inputs) }, inputs };
    } catch (error) {
      await this._closeEditInputs(inputs);
      this._reject(`Could not build the edit request: ${getErrorMessage(error)}`, 'validation_error', error);
    }
  }

  /**
   * Convert a terminal stream event into the buffered response shape, so
   * streaming and non-streaming callers can share `saveImages`.
   */
  private _completedToResponse(event: ImageGenerationCompletedEvent | ImageEditCompletedEvent): ImageResponse {
    return {
      created: event.created_at,
      data: [{ b64_json: event.b64_json }],
      model: event.model,
      safety_identifier: event.safety_identifier,
      usage: event.usage,
      output_format: event.output_format,
      quality: event.quality,
      size: event.size,
      background: event.background,
    };
  }

  // ===========================================================================
  // Pre-flight
  // ===========================================================================

  /**
   * Run every check a real request would run, without sending it: API key
   * present, prompt present, parameters against the model's constraints (unless
   * skipValidation), and for edits every local input file opened, size- and
   * header-checked, then closed (references are shape-checked; the API fetches
   * them, so their contents are not). Rejects with the same OpenAIImageAPIError the
   * request would have. The CLI's --dry-run is this method.
   *
   * @param params - Generation or edit parameters
   * @param options.streaming - Apply the streaming rules (n must be 1, partial_images 0-3)
   * @returns The resolved model id
   * @throws OpenAIImageAPIError Exactly what the corresponding request would throw before sending
   * @example
   * await api.validateRequest({ image: 'photo.png', prompt: 'x', model: 'gpt-image-2', size: '2048x1152' });
   */
  async validateRequest(
    params: StreamImageParams | StreamEditImageParams,
    options: { streaming?: boolean } = {}
  ): Promise<ImageModel> {
    if ('image' in params && params.image !== undefined) {
      const { model, plan } = this._prepareEdit(params, options.streaming);
      if (plan.kind === 'multipart') {
        const inputs = await this._openEditInputs(plan, model);
        await this._closeEditInputs(inputs);
      }
      return model;
    }
    return this._prepareGenerate(params, options.streaming);
  }

  // ===========================================================================
  // Generation
  // ===========================================================================

  /**
   * Generate image from text prompt.
   *
   * @param params - Generation parameters
   * @returns Generation response with base64 image data
   * @throws OpenAIImageAPIError With `type: 'validation_error'` for a client-side
   *   rejection, or `status`/`code` from the API's own error response
   * @example
   * const result = await api.generateImage({
   *   prompt: 'a lighthouse in a storm',
   *   model: 'gpt-image-2.6-sunburst',
   *   size: '1536x1024',
   *   quality: 'high',
   *   output_format: 'webp',
   *   output_compression: 80,
   * });
   * await api.saveImages(result, './out', 'lighthouse');
   */
  async generateImage(params: GenerateImageParams): Promise<ImageResponse> {
    const model = this._prepareGenerate(params);
    const payload = this._buildGeneratePayload({ ...params, model });

    this.logger.info(`Generating image with ${model}: "${params.prompt.substring(0, 50)}..."`);
    this.logger.debug(`Request payload: ${JSON.stringify(payload)}`);

    const response = await this._makeRequest('POST', ENDPOINTS.generate, { kind: 'json', data: payload });

    this.logger.info(`Image generation complete. Generated ${response.data.length} image(s)`);
    return response;
  }

  /**
   * Generate an image, streaming partial frames as they render.
   *
   * Yields `image_generation.partial_image` events (0 to `partial_images` of
   * them) followed by one `image_generation.completed` event carrying the
   * final image and usage. Breaking out of the loop early destroys the
   * response stream.
   *
   * @param params - Generation parameters plus `partial_images`
   * @yields Partial-image events, then the completed event
   * @throws OpenAIImageAPIError With `type: 'stream_error'` for a terminal error
   *   event, or the usual request/validation errors
   * @example
   * for await (const event of api.streamImage({ prompt: 'a storm', partial_images: 2 })) {
   *   if (event.type === 'image_generation.partial_image') {
   *     await fs.promises.writeFile(`partial-${event.partial_image_index}.png`, Buffer.from(event.b64_json, 'base64'));
   *   } else {
   *     await fs.promises.writeFile('final.png', Buffer.from(event.b64_json, 'base64'));
   *   }
   * }
   */
  async *streamImage(params: StreamImageParams): AsyncGenerator<ImageGenerationStreamEvent> {
    const model = this._prepareGenerate(params, true);
    const payload = this._buildGeneratePayload({ ...params, model, stream: true });

    this.logger.info(`Streaming image with ${model}: "${params.prompt.substring(0, 50)}..."`);
    this.logger.debug(`Request payload: ${JSON.stringify(payload)}`);

    yield* this._makeStreamRequest<ImageGenerationStreamEvent>(ENDPOINTS.generate, { kind: 'json', data: payload });
  }

  /**
   * Generate an image with streaming, invoking a callback per partial frame
   * and resolving to the final image in the buffered response shape.
   *
   * @param params - Generation parameters plus `partial_images`
   * @param handlers - Optional `onPartialImage` callback
   * @returns The completed image as an ImageResponse
   * @throws OpenAIImageAPIError With `type: 'stream_error'` if the stream ends without a completed event
   * @example
   * const result = await api.generateImageStream(
   *   { prompt: 'a storm', partial_images: 2 },
   *   { onPartialImage: (e) => console.log(`partial ${e.partial_image_index}`) }
   * );
   * await api.saveImages(result, './out', 'storm');
   */
  async generateImageStream(params: StreamImageParams, handlers: StreamHandlers = {}): Promise<ImageResponse> {
    for await (const event of this.streamImage(params)) {
      if (event.type === 'image_generation.partial_image') {
        this.logger.debug(`Partial image ${event.partial_image_index} received`);
        await handlers.onPartialImage?.(event);
      } else if (event.type === 'image_generation.completed') {
        this.logger.info('Image generation stream complete');
        return this._completedToResponse(event);
      }
    }
    throw new OpenAIImageAPIError('Stream ended without an image_generation.completed event', { type: 'stream_error' });
  }

  // ===========================================================================
  // Editing
  // ===========================================================================

  /**
   * Edit image(s) with prompt.
   *
   * Local input files are opened, size- and header-checked before upload, and
   * uploaded from that same open handle (multipart). `{ file_id }` /
   * `{ image_url }` references are sent as JSON and fetched by the API.
   *
   * @param params - Edit parameters
   * @returns Edit response with base64 image data
   * @throws OpenAIImageAPIError With `type: 'input_error'` when an input file is
   *   missing, too large or not a PNG/JPEG/WebP (markup: not a PNG);
   *   `'validation_error'` for a parameter the model rejects or inputs that mix
   *   paths and references; or `status`/`code` from the API
   * @example
   * const result = await api.generateImageEdit({
   *   image: ['lotion.png', 'soap.png'],
   *   mask: 'basket-mask.png',
   *   prompt: 'arrange these in a gift basket',
   *   model: 'gpt-image-2.6-sunburst',
   * });
   * // Markup-guided edit: circle the target in a transparent PNG overlay
   * await api.generateImageEdit({ image: 'kitchen.webp', markup: 'circle.png', prompt: 'make the circled vase blue' });
   * // Inputs already in the Files API, or at a URL
   * await api.generateImageEdit({ image: [{ file_id: 'file-abc123' }], prompt: 'add snow' });
   */
  async generateImageEdit(params: EditImageParams): Promise<ImageResponse> {
    const { model, plan } = this._prepareEdit(params);
    await this._rateLimit();
    const { body, inputs } = await this._editBody(params, model, plan);
    try {
      this.logger.info(`Editing image(s) with ${model}: "${params.prompt.substring(0, 50)}..."`);

      const response = await this._makeRequest('POST', ENDPOINTS.edit, body, { rateLimited: true });

      this.logger.info(`Image edit complete. Generated ${response.data.length} image(s)`);
      return response;
    } finally {
      if (inputs) await this._closeEditInputs(inputs);
    }
  }

  /**
   * Edit image(s), streaming partial frames as they render.
   *
   * Yields `image_edit.partial_image` events followed by one
   * `image_edit.completed` event.
   *
   * @param params - Edit parameters plus `partial_images`
   * @yields Partial-image events, then the completed event
   * @throws OpenAIImageAPIError As generateImageEdit, plus `type: 'stream_error'`
   * @example
   * for await (const event of api.streamImageEdit({ image: 'photo.png', prompt: 'make it autumn', partial_images: 1 })) {
   *   if (event.type === 'image_edit.completed') console.log(event.usage);
   * }
   */
  async *streamImageEdit(params: StreamEditImageParams): AsyncGenerator<ImageEditStreamEvent> {
    const { model, plan } = this._prepareEdit(params, true);
    await this._rateLimit();
    const { body, inputs } = await this._editBody({ ...params, stream: true }, model, plan);
    try {
      this.logger.info(`Streaming edit with ${model}: "${params.prompt.substring(0, 50)}..."`);

      yield* this._makeStreamRequest<ImageEditStreamEvent>(ENDPOINTS.edit, body, { rateLimited: true });
    } finally {
      if (inputs) await this._closeEditInputs(inputs);
    }
  }

  /**
   * Edit image(s) with streaming, invoking a callback per partial frame and
   * resolving to the final image in the buffered response shape.
   *
   * @param params - Edit parameters plus `partial_images`
   * @param handlers - Optional `onPartialImage` callback
   * @returns The completed image as an ImageResponse
   * @throws OpenAIImageAPIError With `type: 'stream_error'` if the stream ends without a completed event
   * @example
   * const edited = await api.generateImageEditStream(
   *   { image: 'photo.png', prompt: 'make it autumn', partial_images: 1 },
   *   { onPartialImage: (e) => console.log(`preview ${e.partial_image_index}`) }
   * );
   */
  async generateImageEditStream(params: StreamEditImageParams, handlers: StreamHandlers = {}): Promise<ImageResponse> {
    for await (const event of this.streamImageEdit(params)) {
      if (event.type === 'image_edit.partial_image') {
        this.logger.debug(`Partial image ${event.partial_image_index} received`);
        await handlers.onPartialImage?.(event);
      } else if (event.type === 'image_edit.completed') {
        this.logger.info('Image edit stream complete');
        return this._completedToResponse(event);
      }
    }
    throw new OpenAIImageAPIError('Stream ended without an image_edit.completed event', { type: 'stream_error' });
  }

  // ===========================================================================
  // Persistence
  // ===========================================================================

  /**
   * Decode and save images from an API response.
   *
   * Both path inputs are checked before anything is written: `outputDir` may
   * not contain a `..` segment, and `baseFilename` must be a single path
   * component (no separators, not `.`/`..`). A server that forwards end-user
   * input into this method therefore cannot be steered outside `outputDir`.
   * Callers who need to write elsewhere should use `decodeBase64Image` with a
   * path they have validated themselves.
   *
   * @param response - API response object
   * @param outputDir - Directory to save images (created if missing)
   * @param baseFilename - Base filename (without extension); one path component
   * @param format - File extension (png, jpeg, webp, gif, svg). Defaults to the
   *   response's `output_format`, then png. SVG output is UTF-8 XML once decoded.
   * @returns Array of saved file paths
   * @throws Error If outputDir contains a `..` segment or baseFilename is not a single component
   * @example
   * const paths = await api.saveImages(result, './renders', 'lighthouse');
   * // n=1 → ['./renders/lighthouse.png']; n=3 → lighthouse_1.png, _2, _3
   */
  async saveImages(
    response: ImageResponse,
    outputDir: string,
    baseFilename: string,
    format?: string
  ): Promise<string[]> {
    const safeDir = validateOutputPath(outputDir);
    assertSafeBaseFilename(baseFilename);
    const ext = (format ?? response.output_format ?? 'png').replace(/[^a-z0-9]/gi, '') || 'png';
    const savedPaths: string[] = [];

    for (const [i, imageData] of response.data.entries()) {
      const filename = response.data.length > 1 ? `${baseFilename}_${i + 1}.${ext}` : `${baseFilename}.${ext}`;
      const filepath = path.join(safeDir, filename);

      if (!imageData.b64_json) {
        this.logger.warn(`No image data found for index ${i}`);
        continue;
      }

      await decodeBase64Image(imageData.b64_json, filepath);
      savedPaths.push(filepath);
    }

    return savedPaths;
  }
}

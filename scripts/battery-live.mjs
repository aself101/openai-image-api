#!/usr/bin/env node
/**
 * Live battery: every route this package offers, sent to the real Image API
 * with parameters set, the way a user would send them.
 *
 * probe-live.mjs asks the API questions about the docs (skipValidation on, one
 * claim per request). This script asks a different question: does the package
 * itself work end to end? Validation stays ON, so a row also fails when the
 * package refuses something it should send. Each row checks what came back:
 * the image count, the echoed fields (model, safety_identifier, output
 * format), and the saved file's magic bytes for its format. Routes covered:
 *
 *   generations   buffered, streamed; every catalogued model and a snapshot
 *                 id; jpeg/webp with compression, transparent background,
 *                 custom size, n > 1, complexity, gif, svg; 2.5 refusals
 *   edits         multipart (2 images + mask, markup, svg), JSON by data URL,
 *                 JSON by Files API file_id (uploaded, then deleted), JSON by
 *                 https URL (with --image-url), streamed multipart and JSON
 *   defaults      the same edit with no model vs gpt-image-2.5-flare (the
 *                 3.x default), usage compared: the 4.0.0 edit-default cost
 *   errors        a bad key (401 → OpenAIImageAPIError with status)
 *   CLI           generate, --edit --stream with mask, gif, --dry-run, and
 *                 `openai-img cost` when OPENAI_ADMIN_KEY is set
 *
 * Spend: about 30 images, almost all quality "low"; the two default-model rows
 * run at the API's default quality. A running estimate (tokens x the rates
 * below, an upper bound) stops the run before --budget (default $15) is
 * passed. The authoritative figure is `openai-img cost` the next day.
 *
 *   OPENAI_API_KEY=... npm run battery:live [-- --out <dir>] [-- --only <id,id>]
 *     [-- --budget <usd>] [-- --image-url <https url of a png>]
 *     [-- --svg-model <author model id>] [-- --plan]
 *
 * --plan lists the rows and sends nothing. --svg-model <id> names the SVG
 * author model for a project with SVG model selection (the SVG rows skip
 * without it). Verdicts: PASS; WARN (passed, with something to read, e.g.
 * fewer partial images than requested); DECIDES (an open question answered);
 * FAIL / UNEXPECTED / ERROR. Exit 0 unless a row is FAIL, UNEXPECTED or ERROR;
 * 2 on a missing key or a bad argument.
 * Not shipped (scripts/ is outside `files`).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { OpenAIImageAPI } from '../dist/api.js';
import { writeFixtures } from './lib/fixtures.mjs';

const args = process.argv.slice(2);
/** Exit 2 on a bad argument: a mistyped flag must never run every billable row unguarded */
function usage(message) {
  console.error(`battery-live: ${message}; nothing was sent.`);
  process.exit(2);
}
const argValue = (flag) => {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) usage(`${flag} needs a value`);
  return value;
};
const KNOWN_FLAGS = new Set(['--plan', '--only', '--budget', '--image-url', '--svg-model', '--out']);
const VALUE_FLAGS = new Set(['--only', '--budget', '--image-url', '--svg-model', '--out']);
for (let i = 0; i < args.length; i++) {
  if (!KNOWN_FLAGS.has(args[i])) usage(`unknown argument "${args[i]}"`);
  if (VALUE_FLAGS.has(args[i])) i++;
}
const plan = args.includes('--plan');
const only = argValue('--only')?.split(',');
const budget = Number(argValue('--budget') ?? 15);
if (!Number.isFinite(budget) || budget <= 0) usage('--budget must be a positive number of US dollars');
const imageUrl = argValue('--image-url');
const svgModel = argValue('--svg-model');
const outDir = argValue('--out') ?? mkdtempSync(path.join(tmpdir(), 'openai-img-battery-'));
mkdirSync(outDir, { recursive: true });

/**
 * Rates for the running estimate, USD per token, from the pricing page
 * (developers.openai.com/api/docs/pricing, read 2026-12-13; identical for
 * every 2.x image model): image output $30/M, image input $8/M, text input
 * $5/M. Usage does not split text from image input, so all input is charged
 * at the image rate: an upper bound.
 */
const RATE = { input: 8 / 1e6, output: 30 / 1e6 };

const KEY = process.env.OPENAI_API_KEY;
if (!KEY && !plan) {
  console.error('battery-live: OPENAI_API_KEY is not set; nothing was sent. (--plan lists the rows without a key.)');
  process.exit(2);
}

const { sceneFile, overlayFile, maskFile, sceneDataUrl } = writeFixtures(outDir);
const safetyId = createHash('sha256').update('battery-live').digest('hex');
const api = new OpenAIImageAPI({ apiKey: KEY || 'sk-plan-only', logLevel: 'WARNING', rateLimitDelay: 1500 });
// fileURLToPath, not import.meta.dirname (Node >= 20.11; engines allow 18)
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const MAGIC = {
  png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP',
  gif: (b) => b.subarray(0, 4).toString('ascii') === 'GIF8',
  svg: (b) => /<svg[\s>]/i.test(b.subarray(0, 4096).toString('utf8')),
};

/** Problems with a saved file, judged by the magic bytes of the expected format */
function checkFile(file, format) {
  if (!existsSync(file)) return [`${path.basename(file)} was not written`];
  const bytes = readFileSync(file);
  return MAGIC[format](bytes) ? [] : [`${path.basename(file)} is not ${format} by its magic bytes`];
}

/**
 * Save a buffered or reassembled response and check it against the request.
 *
 * @returns Problems found; empty when the row passes
 */
async function checkResponse(id, res, want) {
  const problems = [];
  const n = want.n ?? 1;
  if (res.data?.length !== n) problems.push(`data has ${res.data?.length} entries, wanted ${n}`);
  if (want.model && res.model !== undefined && !String(res.model).startsWith(want.model)) {
    problems.push(`model echoed as ${res.model}, wanted ${want.model}`);
  }
  if (want.safety && res.safety_identifier !== undefined && res.safety_identifier !== safetyId) {
    problems.push(`safety_identifier echoed as ${res.safety_identifier}`);
  }
  const format = want.format ?? 'png';
  if (res.output_format !== undefined && res.output_format !== format) {
    problems.push(`output_format echoed as ${res.output_format}, wanted ${format}`);
  }
  if (format === 'svg' && !res.svg_usage) problems.push('svg response carries no svg_usage');
  const saved = await api.saveImages(res, outDir, id, format);
  if (saved.length !== n) problems.push(`saveImages wrote ${saved.length} file(s), wanted ${n}`);
  for (const file of saved) problems.push(...checkFile(file, format));
  return problems;
}

// ---------------------------------------------------------------------------
// Spend
// ---------------------------------------------------------------------------

let spent = 0;
const usageRows = {};
function account(id, usage, svgUsage) {
  const input = (usage?.input_tokens ?? 0) + (svgUsage?.input_tokens ?? 0);
  const output = (usage?.output_tokens ?? 0) + (svgUsage?.output_tokens ?? 0);
  const cost = input * RATE.input + output * RATE.output;
  spent += cost;
  usageRows[id] = { input_tokens: input, output_tokens: output, estimate_usd: Number(cost.toFixed(4)) };
  return usageRows[id];
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const LOW = { quality: 'low', size: '1024x1024' };

/**
 * A warning when a stream delivered fewer partial images than requested. Not
 * a failure: on 2026-12-13 the API sent none at any quality on 2.5 or 2.6
 * (confirmed at the SSE wire), so a row cannot pass on a package fault here,
 * but a count of zero must be visible rather than buried in a note.
 */
function partialWarnings(delivered, requested) {
  return delivered < requested
    ? [`${delivered} of ${requested} partial image(s) delivered (the API's choice; see README "Streaming")`]
    : [];
}

/** Run a streaming call, counting events; returns the reassembled response */
async function streamed(fn, params) {
  const partials = [];
  const res = await fn(params, { onPartialImage: (e) => partials.push(e.partial_image_index) });
  return { res, partials };
}

/** Upload the scene to the Files API; returns its id */
async function uploadScene() {
  const form = new FormData();
  form.append('purpose', 'vision');
  form.append('file', new Blob([readFileSync(sceneFile)], { type: 'image/png' }), 'scene.png');
  const res = await fetch('https://api.openai.com/v1/files', {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}` },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      message = JSON.parse(text)?.error?.message ?? message;
    } catch {
      // AUDIT-OK(no_empty_catch): not JSON; the HTTP status set above says enough
    }
    throw Object.assign(new Error(`Files API upload: ${message}`), { status: res.status });
  }
  let id;
  try {
    id = JSON.parse(text)?.id;
  } catch {
    // AUDIT-OK(no_empty_catch): a non-JSON 200 falls through to the id check
  }
  if (typeof id !== 'string') throw new Error(`Files API upload: no file id in the response (${text.slice(0, 120)})`);
  return id;
}

/**
 * Delete an uploaded file. Never throws: it runs in a finally, where a throw
 * would replace the row's own result. A failure is returned so the row can
 * report the orphaned file id.
 */
async function deleteFile(id) {
  try {
    const res = await fetch(`https://api.openai.com/v1/files/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${KEY}` },
      signal: AbortSignal.timeout(30_000),
    });
    return res.ok ? undefined : `file ${id} NOT deleted (HTTP ${res.status}); delete it by hand`;
  } catch (error) {
    return `file ${id} NOT deleted (${error?.message}); delete it by hand`;
  }
}

/** Run the CLI; returns its exit code, output, and the files it wrote */
function cli(id, argv, env = {}) {
  const dir = path.join(outDir, `cli-${id}`);
  mkdirSync(dir, { recursive: true });
  const run = spawnSync(process.execPath, [CLI, ...argv, '--output-dir', dir], {
    env: { ...process.env, OPENAI_IMAGE_API_NO_DOTENV: '1', ...env },
    encoding: 'utf8',
    timeout: 600_000,
  });
  const files = readdirSync(dir);
  const sidecars = files
    .filter((f) => f.endsWith('_metadata.json'))
    .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));
  return { code: run.status, out: `${run.stdout}\n${run.stderr}`, dir, files, sidecars };
}

/** Problems with a CLI run that should have produced images of one format */
function checkCli(run, format, images) {
  const problems = [];
  if (run.code !== 0) problems.push(`exit ${run.code}: ${run.out.trim().split('\n').slice(-3).join(' | ')}`);
  const saved = run.files.filter((f) => f.endsWith(`.${format}`) && !/_partial_/.test(f));
  if (saved.length !== images) problems.push(`${saved.length} .${format} file(s), wanted ${images}`);
  for (const f of saved) problems.push(...checkFile(path.join(run.dir, f), format));
  if (run.sidecars.length === 0) problems.push('no metadata sidecar');
  return problems;
}

/**
 * Each row: id, route, expect ('ok' — must succeed and pass its checks;
 * 'refused' — the API must answer 4xx; 'decides' — either answer is recorded,
 * the package must not crash), images (billable estimate for --plan), run().
 * run() returns { problems, usage, svgUsage, note }.
 */
const rows = [
  // --- generations ------------------------------------------------------
  {
    id: 'gen-26-flare-all',
    route:
      'generateImage 2.6-flare: n=2, 1536x1024, jpeg q60, opaque, moderation low, complexity low, safety_identifier',
    expect: 'ok',
    images: 2,
    run: async () => {
      const p = {
        prompt: 'two pears on a table',
        model: 'gpt-image-2.6-flare',
        n: 2,
        size: '1536x1024',
        quality: 'low',
        complexity: 'low',
        background: 'opaque',
        output_format: 'jpeg',
        output_compression: 60,
        moderation: 'low',
        safety_identifier: safetyId,
      };
      const res = await api.generateImage(p);
      return {
        res,
        problems: await checkResponse('gen-26-flare-all', res, { n: 2, model: p.model, safety: true, format: 'jpeg' }),
      };
    },
  },
  {
    id: 'gen-26-sunburst-webp',
    route: 'generateImage 2.6-sunburst: custom 1536x864, webp q80, transparent background',
    expect: 'ok',
    images: 1,
    run: async () => {
      const res = await api.generateImage({
        prompt: 'a paper boat sticker',
        model: 'gpt-image-2.6-sunburst',
        size: '1536x864',
        quality: 'low',
        background: 'transparent',
        output_format: 'webp',
        output_compression: 80,
      });
      return {
        res,
        problems: await checkResponse('gen-26-sunburst-webp', res, { model: 'gpt-image-2.6-sunburst', format: 'webp' }),
      };
    },
  },
  ...[
    ['gen-25-flare', 'gpt-image-2.5-flare'],
    ['gen-25-sunburst', 'gpt-image-2.5-sunburst'],
    ['gen-2', 'gpt-image-2'],
    ['gen-25-flare-snapshot', 'gpt-image-2.5-flare-2026-09-08'],
  ].map(([id, model]) => ({
    id,
    route: `generateImage ${model}, low`,
    expect: 'ok',
    images: 1,
    run: async () => {
      const res = await api.generateImage({ prompt: 'a red apple', model, ...LOW, background: 'opaque' });
      return { res, problems: await checkResponse(id, res, { model: model.replace(/-\d{4}-\d{2}-\d{2}$/, '') }) };
    },
  })),
  {
    id: 'gen-26-gif',
    route: 'generateImage 2.6-flare gif: 3 frames, 100 ms, 512x512 per frame',
    expect: 'ok',
    images: 1,
    run: async () => {
      const res = await api.generateImage({
        prompt: 'a lantern swinging, loop',
        model: 'gpt-image-2.6-flare',
        quality: 'low',
        size: '512x512',
        output_format: 'gif',
        frame_count: 3,
        frame_duration_ms: 100,
      });
      return { res, problems: await checkResponse('gen-26-gif', res, { model: 'gpt-image-2.6-flare', format: 'gif' }) };
    },
  },
  {
    id: 'gen-26-svg',
    route: 'generateImage 2.6-flare svg with svg.model (reports svg_usage)',
    expect: 'ok',
    images: 1,
    // A project with SVG model selection must send svg.model (live 400 without
    // it, 2026-12-13); one without must omit svg. The id is the caller's.
    skip: svgModel ? undefined : 'no --svg-model given',
    run: async () => {
      const res = await api.generateImage({
        prompt: 'a flat bakery logo',
        model: 'gpt-image-2.6-flare',
        quality: 'low',
        output_format: 'svg',
        svg: { model: svgModel },
      });
      return { res, problems: await checkResponse('gen-26-svg', res, { model: 'gpt-image-2.6-flare', format: 'svg' }) };
    },
  },
  ...[
    ['gen-25-complexity', { complexity: 'low' }],
    ['gen-25-gif', { output_format: 'gif', frame_count: 2, size: '512x512' }],
    ['gen-25-svg', { output_format: 'svg' }],
  ].map(([id, extra]) => ({
    id,
    route: `generateImage 2.5-flare ${Object.keys(extra)[0]}: refused client-side (the API refused it live 2026-12-13)`,
    expect: 'ok',
    images: 0,
    run: async () => {
      const err = await api
        .generateImage({ prompt: 'a lantern', model: 'gpt-image-2.5-flare', ...LOW, ...extra })
        .catch((e) => e);
      const problems =
        err?.type === 'validation_error' ? [] : [`expected a validation_error, got ${err?.type ?? 'a response'}`];
      return { problems, note: err?.message?.split('\n').slice(-1)[0] };
    },
  })),
  {
    id: 'stream-gen-26',
    route: 'generateImageStream 2.6-flare: partial_images 2, webp, complexity medium',
    expect: 'ok',
    images: 1,
    run: async () => {
      const { res, partials } = await streamed((p, h) => api.generateImageStream(p, h), {
        prompt: 'a river made of feathers',
        model: 'gpt-image-2.6-flare',
        ...LOW,
        complexity: 'medium',
        output_format: 'webp',
        partial_images: 2,
        safety_identifier: safetyId,
      });
      const problems = await checkResponse('stream-gen-26', res, {
        model: 'gpt-image-2.6-flare',
        safety: true,
        format: 'webp',
      });
      return { res, problems, warnings: partialWarnings(partials.length, 2) };
    },
  },
  // --- edits --------------------------------------------------------------
  {
    id: 'edit-multipart-mask',
    route:
      'generateImageEdit multipart 2.6-sunburst: 2 images + mask, n=2, 1024x1536, jpeg q70, opaque, moderation low',
    expect: 'ok',
    images: 2,
    run: async () => {
      const res = await api.generateImageEdit({
        image: [sceneFile, sceneFile],
        mask: maskFile,
        prompt: 'put a small yellow star in the cleared circle',
        model: 'gpt-image-2.6-sunburst',
        n: 2,
        size: '1024x1536',
        quality: 'low',
        background: 'opaque',
        output_format: 'jpeg',
        output_compression: 70,
        moderation: 'low',
        safety_identifier: safetyId,
      });
      return {
        res,
        problems: await checkResponse('edit-multipart-mask', res, {
          n: 2,
          model: 'gpt-image-2.6-sunburst',
          safety: true,
          format: 'jpeg',
        }),
      };
    },
  },
  {
    id: 'edit-multipart-markup',
    route: 'generateImageEdit multipart 2.6-sunburst with markup, complexity low',
    expect: 'ok',
    images: 1,
    run: async () => {
      const res = await api.generateImageEdit({
        image: sceneFile,
        markup: overlayFile,
        prompt: 'Make the circled square red. Remove the circle.',
        model: 'gpt-image-2.6-sunburst',
        ...LOW,
        complexity: 'low',
      });
      return { res, problems: await checkResponse('edit-multipart-markup', res, { model: 'gpt-image-2.6-sunburst' }) };
    },
  },
  {
    id: 'edit-multipart-svg-effort',
    route:
      'generateImageEdit multipart svg with svg.model + svg.reasoning.effort (undocumented svg[reasoning][effort] key)',
    expect: 'decides',
    images: 1,
    skip: svgModel ? undefined : 'no --svg-model given',
    run: async () => {
      const res = await api.generateImageEdit({
        image: sceneFile,
        prompt: 'vectorize this',
        model: 'gpt-image-2.6-flare',
        quality: 'low',
        output_format: 'svg',
        svg: { model: svgModel, reasoning: { effort: 'low' } },
      });
      return {
        res,
        problems: await checkResponse('edit-multipart-svg-effort', res, {
          model: 'gpt-image-2.6-flare',
          format: 'svg',
        }),
      };
    },
  },
  {
    id: 'edit-json-data-url',
    route: 'generateImageEdit JSON by data URL 2.6-flare: n=2, 1536x1024, webp q50, opaque, moderation low',
    expect: 'ok',
    images: 2,
    run: async () => {
      const res = await api.generateImageEdit({
        image: { image_url: sceneDataUrl },
        mask: { image_url: `data:image/png;base64,${readFileSync(maskFile).toString('base64')}` },
        prompt: 'add a small red dot',
        model: 'gpt-image-2.6-flare',
        n: 2,
        size: '1536x1024',
        quality: 'low',
        background: 'opaque',
        output_format: 'webp',
        output_compression: 50,
        moderation: 'low',
      });
      return {
        res,
        problems: await checkResponse('edit-json-data-url', res, {
          n: 2,
          model: 'gpt-image-2.6-flare',
          format: 'webp',
        }),
      };
    },
  },
  {
    id: 'edit-json-file-id',
    route: 'generateImageEdit JSON by Files API file_id (uploaded, then deleted)',
    expect: 'ok',
    images: 1,
    run: async () => {
      const fileId = await uploadScene();
      let out;
      try {
        const res = await api.generateImageEdit({
          image: { file_id: fileId },
          prompt: 'add snow',
          model: 'gpt-image-2.6-flare',
          ...LOW,
        });
        out = {
          res,
          problems: await checkResponse('edit-json-file-id', res, { model: 'gpt-image-2.6-flare' }),
          note: fileId,
        };
      } finally {
        const orphan = await deleteFile(fileId);
        if (orphan) console.error(`battery-live: ${orphan}`);
        if (orphan && out) out.warnings = [orphan];
      }
      return out;
    },
  },
  {
    id: 'edit-json-https-url',
    route: 'generateImageEdit JSON by https URL (--image-url)',
    expect: 'ok',
    images: 1,
    skip: imageUrl ? undefined : 'no --image-url given',
    run: async () => {
      const res = await api.generateImageEdit({
        image: { image_url: imageUrl },
        prompt: 'add snow',
        model: 'gpt-image-2.6-flare',
        ...LOW,
      });
      return { res, problems: await checkResponse('edit-json-https-url', res, { model: 'gpt-image-2.6-flare' }) };
    },
  },
  {
    id: 'stream-edit-multipart',
    route: 'generateImageEditStream multipart 2.6-flare with mask, partial_images 1',
    expect: 'ok',
    images: 1,
    run: async () => {
      const { res, partials } = await streamed((p, h) => api.generateImageEditStream(p, h), {
        image: sceneFile,
        mask: maskFile,
        prompt: 'a small yellow star in the circle',
        model: 'gpt-image-2.6-flare',
        ...LOW,
        partial_images: 1,
      });
      return {
        res,
        problems: await checkResponse('stream-edit-multipart', res, { model: 'gpt-image-2.6-flare' }),
        warnings: partialWarnings(partials.length, 1),
      };
    },
  },
  {
    id: 'stream-edit-json',
    route: 'generateImageEditStream JSON by data URL with markup, partial_images 1',
    expect: 'ok',
    images: 1,
    run: async () => {
      const { res, partials } = await streamed((p, h) => api.generateImageEditStream(p, h), {
        image: { image_url: `data:image/png;base64,${readFileSync(sceneFile).toString('base64')}` },
        markup: { image_url: `data:image/png;base64,${readFileSync(overlayFile).toString('base64')}` },
        prompt: 'Make the circled square red. Remove the circle.',
        model: 'gpt-image-2.6-flare',
        ...LOW,
        partial_images: 1,
      });
      return {
        res,
        problems: await checkResponse('stream-edit-json', res, { model: 'gpt-image-2.6-flare' }),
        warnings: partialWarnings(partials.length, 1),
      };
    },
  },
  {
    id: 'edit-25-flare',
    route: 'generateImageEdit multipart 2.5-flare with markup',
    expect: 'ok',
    images: 1,
    run: async () => {
      const res = await api.generateImageEdit({
        image: sceneFile,
        markup: overlayFile,
        prompt: 'Make the circled square red.',
        model: 'gpt-image-2.5-flare',
        ...LOW,
      });
      return { res, problems: await checkResponse('edit-25-flare', res, { model: 'gpt-image-2.5-flare' }) };
    },
  },
  {
    id: 'edit-2',
    route: 'generateImageEdit multipart gpt-image-2 with mask',
    expect: 'ok',
    images: 1,
    run: async () => {
      const res = await api.generateImageEdit({
        image: sceneFile,
        mask: maskFile,
        prompt: 'a small star in the circle',
        model: 'gpt-image-2',
        ...LOW,
      });
      return { res, problems: await checkResponse('edit-2', res, { model: 'gpt-image-2' }) };
    },
  },
  // --- the 4.0.0 edit-default cost --------------------------------------
  ...[
    ['default-edit-40', undefined, 'no model (4.0.0 default: gpt-image-2.6-sunburst)'],
    ['default-edit-3x', 'gpt-image-2.5-flare', 'gpt-image-2.5-flare (the 3.x default)'],
  ].map(([id, model, label]) => ({
    id,
    route: `generateImageEdit ${label}, no quality or size set: usage for the cost note`,
    expect: 'ok',
    images: 1,
    run: async () => {
      const res = await api.generateImageEdit({
        image: sceneFile,
        prompt: 'make the square a small wooden crate',
        ...(model ? { model } : {}),
      });
      return { res, problems: await checkResponse(id, res, { model: model ?? 'gpt-image-2.6-sunburst' }) };
    },
  })),
  // --- errors -------------------------------------------------------------
  {
    id: 'error-bad-key',
    route: 'generateImage with an invalid key → OpenAIImageAPIError status 401',
    expect: 'ok',
    images: 0,
    run: async () => {
      const bad = new OpenAIImageAPI({ apiKey: 'sk-invalid-battery-key', logLevel: 'ERROR' });
      const err = await bad.generateImage({ prompt: 'x', ...LOW }).catch((e) => e);
      const problems = [];
      if (err?.name !== 'OpenAIImageAPIError')
        problems.push(`threw ${err?.name ?? typeof err}, wanted OpenAIImageAPIError`);
      if (err?.status !== 401) problems.push(`status ${err?.status}, wanted 401`);
      if (String(err?.message).includes('sk-invalid-battery-key')) problems.push('error message contains the key');
      return { problems, note: err?.message };
    },
  },
  // --- CLI ----------------------------------------------------------------
  {
    id: 'cli-generate',
    route: 'openai-img --flare --quality low --n 2 --output-format jpeg --output-compression 60 --safety-identifier',
    expect: 'ok',
    images: 2,
    run: async () => {
      const r = cli('generate', [
        '--flare',
        '--prompt',
        'a teapot',
        '--quality',
        'low',
        '--size',
        '1024x1024',
        '--n',
        '2',
        '--output-format',
        'jpeg',
        '--output-compression',
        '60',
        '--safety-identifier',
        safetyId,
      ]);
      return { problems: checkCli(r, 'jpeg', 2), usage: r.sidecars[0]?.response?.usage };
    },
  },
  {
    id: 'cli-edit-stream',
    route: 'openai-img --edit --image --mask --stream --partial-images 1 (default edit model)',
    expect: 'ok',
    images: 1,
    run: async () => {
      const r = cli('edit-stream', [
        '--edit',
        '--image',
        sceneFile,
        '--mask',
        maskFile,
        '--prompt',
        'a star in the circle',
        '--quality',
        'low',
        '--size',
        '1024x1024',
        '--stream',
        '--partial-images',
        '1',
      ]);
      const problems = checkCli(r, 'png', 1);
      if (r.sidecars[0]?.model !== 'gpt-image-2.6-sunburst') problems.push(`sidecar model ${r.sidecars[0]?.model}`);
      return {
        problems,
        usage: r.sidecars[0]?.response?.usage,
        warnings: partialWarnings(r.files.filter((f) => /_partial_/.test(f)).length, 1),
      };
    },
  },
  {
    id: 'cli-gif',
    route: 'openai-img --flare --output-format gif --frame-count 2 --size 512x512',
    expect: 'ok',
    images: 1,
    run: async () => {
      const r = cli('gif', [
        '--flare',
        '--prompt',
        'a blinking star',
        '--quality',
        'low',
        '--size',
        '512x512',
        '--output-format',
        'gif',
        '--frame-count',
        '2',
      ]);
      return { problems: checkCli(r, 'gif', 1), usage: r.sidecars[0]?.response?.usage };
    },
  },
  {
    id: 'cli-dry-run-url',
    route: 'openai-img --edit --dry-run with a presigned-style https URL: nothing sent, query not logged',
    expect: 'ok',
    images: 0,
    run: async () => {
      const r = cli('dry-run', [
        '--edit',
        '--dry-run',
        '--image',
        'https://example.com/a.png?X-Amz-Signature=battery-secret',
        '--prompt',
        'x',
      ]);
      const problems = [];
      if (r.code !== 0) problems.push(`exit ${r.code}`);
      if (r.out.includes('battery-secret')) problems.push('the URL query reached the log');
      if (!r.out.includes('query removed')) problems.push('no redaction marker in the log');
      return { problems };
    },
  },
  {
    id: 'cli-cost',
    route: 'openai-img cost --start 2d --json (admin key)',
    expect: 'ok',
    images: 0,
    skip: process.env.OPENAI_ADMIN_KEY ? undefined : 'OPENAI_ADMIN_KEY not set',
    run: async () => {
      const run = spawnSync(process.execPath, [CLI, 'cost', '--start', '2d', '--json'], {
        encoding: 'utf8',
        timeout: 300_000,
      });
      const problems =
        run.status === 0 ? [] : [`exit ${run.status}: ${run.stderr.trim().split('\n').slice(-2).join(' | ')}`];
      try {
        JSON.parse(run.stdout);
      } catch {
        problems.push('stdout is not JSON');
      }
      return { problems };
    },
  },
];

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const selected = rows.filter((r) => !only || only.includes(r.id));
const unknownRows = (only ?? []).filter((id) => !rows.some((r) => r.id === id));
if (unknownRows.length > 0) usage(`--only names no such row: ${unknownRows.join(', ')}`);
if (plan) {
  for (const r of selected)
    console.log(
      `${r.id.padEnd(28)} ${String(r.images).padStart(2)} img  ${r.skip ? `[skip: ${r.skip}] ` : ''}${r.route}`
    );
  console.log(
    `\n${selected.length} row(s), about ${selected.reduce((a, r) => a + (r.skip ? 0 : r.images), 0)} billable images. Nothing sent.`
  );
  process.exit(0);
}

const results = [];
for (const row of selected) {
  if (row.skip) {
    results.push({ id: row.id, verdict: 'SKIPPED', detail: row.skip });
    console.log(`${'SKIPPED'.padEnd(11)} ${row.id.padEnd(28)} ${row.skip}`);
    continue;
  }
  if (spent >= budget) {
    results.push({ id: row.id, verdict: 'NOT RUN', detail: `budget $${budget} reached` });
    console.log(`${'NOT RUN'.padEnd(11)} ${row.id.padEnd(28)} estimate $${spent.toFixed(2)} ≥ budget $${budget}`);
    continue;
  }
  let verdict;
  let detail;
  try {
    const out = await row.run();
    const usage = account(row.id, out.usage ?? out.res?.usage, out.res?.svg_usage);
    const problems = out.problems ?? [];
    const warnings = out.warnings ?? [];
    verdict =
      problems.length > 0 ? 'FAIL' : row.expect === 'decides' ? 'DECIDES' : warnings.length > 0 ? 'WARN' : 'PASS';
    detail = [
      problems.join('; '),
      warnings.join('; '),
      out.note,
      out.res?.model && `model ${out.res.model}`,
      `tokens in ${usage.input_tokens} out ${usage.output_tokens}`,
    ]
      .filter(Boolean)
      .join(' · ');
  } catch (error) {
    const status = error?.status;
    const judged = typeof status === 'number' && status >= 400 && status < 500 && ![401, 403, 429].includes(status);
    const message = `${status ?? '-'} ${error?.apiMessage ?? error?.message}`;
    if (row.expect === 'decides' && judged) verdict = 'DECIDES';
    else if (row.expect === 'refused' && judged) verdict = 'PASS';
    else verdict = judged ? 'UNEXPECTED' : 'ERROR';
    detail = `${error?.type ?? error?.name ?? 'error'}: ${message}`;
  }
  results.push({ id: row.id, route: row.route, expect: row.expect, verdict, detail });
  console.log(`${verdict.padEnd(11)} ${row.id.padEnd(28)} ${detail}`);
}

writeFileSync(
  path.join(outDir, 'battery-results.json'),
  JSON.stringify(
    { at: new Date().toISOString(), estimate_usd: Number(spent.toFixed(4)), usage: usageRows, results },
    null,
    2
  )
);
console.log(
  `\nbattery-live: ${results.length} row(s); estimated spend ≤ $${spent.toFixed(2)} (upper bound); results in ${outDir}`
);
process.exit(results.some((r) => ['FAIL', 'UNEXPECTED', 'ERROR'].includes(r.verdict)) ? 1 : 0);

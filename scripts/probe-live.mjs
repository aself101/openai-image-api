#!/usr/bin/env node
/**
 * Probe the live Image API for the claims src/config.ts takes from the docs
 * without having seen the API answer them.
 *
 * The constraint tables are transcribed from OpenAI's reference and guide.
 * Where those two disagree, or where a rule is new, the transcription is a
 * reading, not an observation. This script sends one small request per claim
 * and prints what the API actually said, so the tables can be corrected
 * before a release instead of by a user's 400.
 *
 * Not covered: edits by `file_id` (needs a Files API upload first), and the
 * multipart `svg[model]` / `svg[reasoning][effort]` keys (need a project with
 * SVG model selection and an author model id to name).
 *
 * It spends money: about 17 billable images, almost all at quality "low"
 * (one "xhigh", one "max", two GIFs, one SVG). Requests expected to be refused
 * cost nothing. Needs OPENAI_API_KEY; the GIF and SVG rows also need the
 * preview / project access OpenAI grants separately, and report a 403/400
 * rather than a failure of this package when it is missing.
 *
 *   OPENAI_API_KEY=... npm run probe:live [-- --out <dir>] [-- --only <id,id>]
 *
 * Every request is sent with skipValidation, so the package's own rules never
 * stand between the probe and the API. Exit 0 when every row matched its
 * expectation, 1 on any UNEXPECTED or ERROR row (a GIF/SVG row without preview
 * access is a 403, so ERROR; its detail says so). Rows marked "decides" have no expectation: their
 * answer settles an open question and is printed for a human to carry into
 * config.ts.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { OpenAIImageAPI } from '../dist/api.js';
import { writeFixtures } from './lib/fixtures.mjs';

const args = process.argv.slice(2);
const argValue = (flag) => {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
};
const outDir = argValue('--out') ?? mkdtempSync(path.join(tmpdir(), 'openai-img-probe-'));
mkdirSync(outDir, { recursive: true });
const only = argValue('--only')?.split(',');

if (!process.env.OPENAI_API_KEY) {
  console.error('probe-live: OPENAI_API_KEY is not set; nothing was sent.');
  process.exit(2);
}

const { sceneFile, overlayFile, maskFile, sceneDataUrl } = writeFixtures(outDir);

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------
const api = new OpenAIImageAPI({ skipValidation: true, logLevel: 'ERROR', rateLimitDelay: 1500 });
const LOW = { quality: 'low', size: '1024x1024' };

/**
 * expect: 'ok' (2xx), 'refused' (the API judged the request: a 4xx other than
 * 401/403/429), or 'decides' (no expectation; the answer settles an open
 * question). Anything else — no key, no access, rate limit, 5xx, network — is
 * 'error', which never matches an expectation, so an outage cannot pass a
 * refusal probe.
 */
const probes = [
  {
    id: 'sunburst-26',
    claim: 'gpt-image-2.6-sunburst generates; response carries model and safety_identifier',
    expect: 'ok',
    run: () =>
      api.generateImage({
        prompt: 'a red apple',
        model: 'gpt-image-2.6-sunburst',
        ...LOW,
        safety_identifier: 'probe-hash',
      }),
  },
  {
    id: 'flare-26-complexity',
    claim: 'gpt-image-2.6-flare accepts complexity',
    expect: 'ok',
    run: () => api.generateImage({ prompt: 'a red apple', model: 'gpt-image-2.6-flare', ...LOW, complexity: 'low' }),
  },
  {
    id: 'flare-25-complexity',
    claim: 'gpt-image-2.5-flare and complexity (config: provisional, sent with a warning)',
    expect: 'decides',
    run: () => api.generateImage({ prompt: 'a red apple', model: 'gpt-image-2.5-flare', ...LOW, complexity: 'low' }),
  },
  {
    id: 'flare-26-xhigh',
    claim: 'gpt-image-2.6-flare and quality xhigh (guide: yes; reference: 2.5 only)',
    expect: 'decides',
    run: () =>
      api.generateImage({ prompt: 'a red apple', model: 'gpt-image-2.6-flare', quality: 'xhigh', size: '1024x1024' }),
  },
  {
    id: 'sunburst-26-max',
    claim: 'gpt-image-2.6-sunburst and quality max (guide: yes; reference: 2.5 only)',
    expect: 'decides',
    run: () =>
      api.generateImage({ prompt: 'a red apple', model: 'gpt-image-2.6-sunburst', quality: 'max', size: '1024x1024' }),
  },
  {
    id: 'flare-26-custom-size',
    claim: 'gpt-image-2.6-flare and a custom size 1536x864 (guide: yes; reference: silent)',
    expect: 'decides',
    run: () =>
      api.generateImage({ prompt: 'a wide meadow', model: 'gpt-image-2.6-flare', quality: 'low', size: '1536x864' }),
  },
  {
    id: 'sunburst-26-custom-size',
    claim: 'gpt-image-2.6-sunburst and a custom size 864x1536',
    expect: 'decides',
    run: () =>
      api.generateImage({ prompt: 'a tall tower', model: 'gpt-image-2.6-sunburst', quality: 'low', size: '864x1536' }),
  },
  {
    id: 'gif',
    claim: 'GIF output on gpt-image-2.6-flare (needs GIF preview access)',
    expect: 'decides',
    run: () =>
      api.generateImage({
        prompt: 'a lantern swinging, loop',
        model: 'gpt-image-2.6-flare',
        quality: 'low',
        output_format: 'gif',
        frame_count: 2,
      }),
  },
  {
    id: 'gif-long-frame',
    claim: 'frame_duration_ms 2500 (guide: max 2000; reference: min 20, encoder cap 655,350)',
    expect: 'decides',
    run: () =>
      api.generateImage({
        prompt: 'a lantern swinging, loop',
        model: 'gpt-image-2.6-flare',
        quality: 'low',
        output_format: 'gif',
        frame_count: 2,
        frame_duration_ms: 2500,
      }),
  },
  {
    id: 'svg',
    claim: 'SVG output on gpt-image-2.6-flare (needs project access); response carries svg_usage',
    expect: 'decides',
    run: () =>
      api.generateImage({
        prompt: 'a flat bakery logo',
        model: 'gpt-image-2.6-flare',
        quality: 'low',
        output_format: 'svg',
      }),
  },
  {
    id: 'safety-id-129',
    claim: 'safety_identifier longer than 128 is refused',
    expect: 'refused',
    run: () =>
      api.generateImage({ prompt: 'x', model: 'gpt-image-2.6-flare', ...LOW, safety_identifier: 'a'.repeat(129) }),
  },
  {
    id: 'gpt-image-1',
    claim: 'gpt-image-1 is shut down',
    expect: 'refused',
    run: () => api.generateImage({ prompt: 'x', model: 'gpt-image-1', ...LOW }),
  },
  {
    id: 'gpt-image-1.5',
    claim: 'gpt-image-1.5 is shut down (deprecations page; the reference still lists it)',
    expect: 'refused',
    run: () => api.generateImage({ prompt: 'x', model: 'gpt-image-1.5', ...LOW }),
  },
  {
    id: 'gpt-image-1-mini',
    claim: 'gpt-image-1-mini is shut down (deprecations page; the reference still lists it)',
    expect: 'refused',
    run: () => api.generateImage({ prompt: 'x', model: 'gpt-image-1-mini', ...LOW }),
  },
  {
    id: 'gif-25',
    claim: 'GIF output on gpt-image-2.5-flare (config: provisional, sent with a warning; guide scopes GIF to 2.6)',
    expect: 'decides',
    run: () =>
      api.generateImage({
        prompt: 'a lantern',
        model: 'gpt-image-2.5-flare',
        quality: 'low',
        output_format: 'gif',
        frame_count: 2,
      }),
  },
  {
    id: 'svg-effort-only',
    claim: 'svg with reasoning but no model on a generation (config: refused; reference makes svg.model required)',
    expect: 'decides',
    run: () =>
      api.generateImage({
        prompt: 'a flat logo',
        model: 'gpt-image-2.6-flare',
        quality: 'low',
        output_format: 'svg',
        svg: { reasoning: { effort: 'low' } },
      }),
  },
  {
    id: 'svg-edit',
    claim: 'SVG output from a multipart edit (needs project access)',
    expect: 'decides',
    run: () =>
      api.generateImageEdit({
        image: sceneFile,
        prompt: 'vectorize this',
        model: 'gpt-image-2.6-flare',
        quality: 'low',
        output_format: 'svg',
      }),
  },
  {
    id: 'markup-json',
    claim: 'markup sent as a JSON data-URL reference on gpt-image-2.6-flare',
    expect: 'ok',
    run: () =>
      api.generateImageEdit({
        image: { image_url: sceneDataUrl },
        markup: { image_url: `data:image/png;base64,${readFileSync(overlayFile).toString('base64')}` },
        prompt: 'Make the circled area red. Remove the circle.',
        model: 'gpt-image-2.6-flare',
        ...LOW,
      }),
  },
  {
    id: 'input-fidelity-26',
    claim: 'gpt-image-2.6-sunburst refuses input_fidelity',
    expect: 'refused',
    run: () =>
      api.generateImageEdit({
        image: sceneFile,
        prompt: 'x',
        model: 'gpt-image-2.6-sunburst',
        ...LOW,
        input_fidelity: 'high',
      }),
  },
  {
    id: 'markup-26',
    claim: 'markup-guided edit (multipart) on gpt-image-2.6-flare',
    expect: 'ok',
    run: () =>
      api.generateImageEdit({
        image: sceneFile,
        markup: overlayFile,
        prompt: 'Make the circled square red. Remove the circle.',
        model: 'gpt-image-2.6-flare',
        ...LOW,
      }),
  },
  {
    id: 'markup-25',
    claim: 'markup-guided edit on gpt-image-2.5-flare (changelog: yes)',
    expect: 'ok',
    run: () =>
      api.generateImageEdit({
        image: sceneFile,
        markup: overlayFile,
        prompt: 'Make the circled square red. Remove the circle.',
        model: 'gpt-image-2.5-flare',
        ...LOW,
      }),
  },
  {
    id: 'markup-and-mask',
    claim: 'markup with a mask is refused',
    expect: 'refused',
    run: () =>
      api.generateImageEdit({
        image: sceneFile,
        markup: overlayFile,
        mask: maskFile,
        prompt: 'x',
        model: 'gpt-image-2.6-flare',
        ...LOW,
      }),
  },
  {
    id: 'json-edit-data-url',
    claim: 'JSON edit with a data-URL image reference',
    expect: 'ok',
    run: () =>
      api.generateImageEdit({
        image: { image_url: sceneDataUrl },
        prompt: 'add a small red dot',
        model: 'gpt-image-2.6-flare',
        ...LOW,
      }),
  },
  {
    id: 'edit-default-model',
    claim: 'the edits endpoint, sent no model, answers as gpt-image-2.6-sunburst',
    expect: 'decides',
    run: async () => {
      const res = await fetch('https://api.openai.com/v1/images/edits', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ images: [{ image_url: sceneDataUrl }], prompt: 'add a small red dot', ...LOW }),
      });
      const body = await res.json();
      if (!res.ok) {
        const error = new Error(body?.error?.message ?? `HTTP ${res.status}`);
        error.status = res.status;
        throw error;
      }
      return body;
    },
  },
];

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
const rows = [];
for (const probe of probes) {
  if (only && !only.includes(probe.id)) continue;
  let outcome;
  let detail;
  try {
    const res = await probe.run();
    outcome = 'ok';
    const fmt = res.output_format ?? 'png';
    const file = path.join(outDir, `${probe.id}.${fmt}`);
    if (res.data?.[0]?.b64_json) writeFileSync(file, Buffer.from(res.data[0].b64_json, 'base64'));
    detail = JSON.stringify({
      model: res.model,
      size: res.size,
      quality: res.quality,
      output_format: res.output_format,
      safety_identifier: res.safety_identifier,
      svg_usage: res.svg_usage,
      saved: res.data?.[0]?.b64_json ? file : undefined,
    });
  } catch (error) {
    const status = error.status;
    const judged = typeof status === 'number' && status >= 400 && status < 500 && ![401, 403, 429].includes(status);
    outcome = judged ? 'refused' : 'error';
    detail = `${status ?? '-'} ${error.apiMessage ?? error.message}`;
  }
  const verdict =
    outcome === 'error'
      ? 'ERROR'
      : probe.expect === 'decides'
        ? 'DECIDES'
        : outcome === probe.expect
          ? 'as expected'
          : 'UNEXPECTED';
  rows.push({ id: probe.id, claim: probe.claim, expect: probe.expect, outcome, verdict, detail });
  console.log(`${verdict.padEnd(11)} ${probe.id.padEnd(24)} ${outcome.padEnd(8)} ${detail}`);
}

const resultsFile = path.join(outDir, 'probe-results.json');
writeFileSync(resultsFile, JSON.stringify({ at: new Date().toISOString(), rows }, null, 2));
console.log(`\nprobe-live: ${rows.length} probe(s); results and images in ${outDir}`);
process.exit(rows.some((r) => r.verdict === 'UNEXPECTED' || r.verdict === 'ERROR') ? 1 : 0);

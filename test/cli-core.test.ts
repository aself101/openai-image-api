/**
 * CLI core tests
 *
 * In-process tests for the CLI logic in src/cli-core.ts. The subprocess tests
 * in test/cli.test.ts cover the bin entry (argv/exit wiring); these cover the
 * option parsing, validation, job construction and batch semantics directly so
 * they show up in coverage and fail with a stack trace instead of an exit code.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  readOptions,
  resolveModel,
  validateOptions,
  buildJobs,
  parseEditInput,
  redactInputUrls,
  persistResult,
  runRequest,
  describeError,
  runCli,
  type CLIOptions,
} from '../src/cli-core.js';
import { OpenAIImageAPI, OpenAIImageAPIError } from '../src/api.js';
import { logger, setLogLevel } from '../src/utils.js';

const argv = (...args: string[]) => ['node', 'openai-img', ...args];

/** Minimal valid options, overridable */
function opts(over: Partial<CLIOptions> = {}): CLIOptions {
  return readOptions({ prompt: ['a cat'], ...over });
}

describe('cli-core', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.OPENAI_API_KEY = 'sk-test-key-for-cli-core';
    process.env.OPENAI_IMAGE_API_NO_DOTENV = '1';
    setLogLevel('ERROR');
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe('readOptions', () => {
    it('should default validate to true and logLevel to INFO', () => {
      const o = readOptions({ prompt: ['x'] });
      expect(o.validate).toBe(true);
      expect(o.logLevel).toBe('INFO');
      expect(o.image).toEqual([]);
    });

    it('should honour --no-validate (commander sets validate: false)', () => {
      expect(readOptions({ prompt: ['x'], validate: false }).validate).toBe(false);
    });

    it('should upper-case and check --log-level', () => {
      expect(readOptions({ prompt: ['x'], logLevel: 'debug' }).logLevel).toBe('DEBUG');
      expect(() => readOptions({ prompt: ['x'], logLevel: 'LOUD' })).toThrow('Invalid value "LOUD" for --log-level');
    });

    it('should reject enum flags outside their set', () => {
      expect(() => readOptions({ prompt: ['x'], quality: 'ultra' })).toThrow('for --quality');
      expect(() => readOptions({ prompt: ['x'], background: 'blue' })).toThrow('for --background');
      expect(() => readOptions({ prompt: ['x'], outputFormat: 'bmp' })).toThrow('for --output-format');
      expect(() => readOptions({ prompt: ['x'], inputFidelity: 'medium' })).toThrow('for --input-fidelity');
    });

    it('should reject non-integer numeric flags', () => {
      expect(() => readOptions({ prompt: ['x'], n: NaN })).toThrow('--n expects an integer');
      expect(() => readOptions({ prompt: ['x'], partialImages: 1.5 })).toThrow('--partial-images expects an integer');
    });

    it('should reject a non-array prompt bag', () => {
      expect(() => readOptions({ prompt: 'not-a-list' })).toThrow('--prompt expects one or more strings');
    });
  });

  describe('resolveModel', () => {
    it('should default to gpt-image-2.6-flare, and to gpt-image-2.6-sunburst for --edit', () => {
      expect(resolveModel(opts())).toBe('gpt-image-2.6-flare');
      expect(resolveModel(opts({ edit: true }))).toBe('gpt-image-2.6-sunburst');
      expect(resolveModel(opts({ edit: true, flare: true }))).toBe('gpt-image-2.6-flare');
    });

    it('should let --model win over shortcut flags', () => {
      expect(resolveModel(opts({ sunburst: true, model: 'gpt-image-2' }))).toBe('gpt-image-2');
    });

    it('should map every shortcut', () => {
      expect(resolveModel(opts({ sunburst: true }))).toBe('gpt-image-2.6-sunburst');
      expect(resolveModel(opts({ flare: true }))).toBe('gpt-image-2.6-flare');
      expect(resolveModel(opts({ sunburst25: true }))).toBe('gpt-image-2.5-sunburst');
      expect(resolveModel(opts({ flare25: true }))).toBe('gpt-image-2.5-flare');
      expect(resolveModel(opts({ gptImage2: true }))).toBe('gpt-image-2');
    });

    it('should reject unknown ids unless --no-validate', () => {
      expect(() => resolveModel(opts({ model: 'gpt-image-9' }))).toThrow('pass --no-validate');
      // No warning here: the API class warns once when it builds the request
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      expect(resolveModel(opts({ model: 'gpt-image-9', validate: false }))).toBe('gpt-image-9');
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('validateOptions', () => {
    it('should require a prompt', () => {
      expect(() => validateOptions(readOptions({}))).toThrow('--prompt is required');
    });

    it('should require --image for --edit', () => {
      expect(() => validateOptions(opts({ edit: true }))).toThrow('--image is required for --edit');
    });

    it('should require --stream for --partial-images', () => {
      expect(() => validateOptions(opts({ partialImages: 2 }))).toThrow('--partial-images requires --stream');
      expect(validateOptions(opts({ partialImages: 2, stream: true })).operation).toBe('generate');
    });

    it('should return the resolved model and operation', () => {
      expect(validateOptions(opts({ edit: true, image: ['a.png'], sunburst25: true }))).toEqual({
        model: 'gpt-image-2.5-sunburst',
        operation: 'edit',
      });
    });

    it('should require --edit for --mask and --markup', () => {
      expect(() => validateOptions(opts({ mask: 'm.png' }))).toThrow('--mask requires --edit');
      expect(() => validateOptions(opts({ markup: 'o.png' }))).toThrow('--markup requires --edit');
    });
  });

  describe('buildJobs', () => {
    const api = new OpenAIImageAPI({ apiKey: 'sk-x', logLevel: 'ERROR' });

    it('should make one generate job per prompt, carrying partial_images only when streaming', () => {
      const o = opts({ prompt: ['a', 'b', 'c'], partialImages: 2, stream: true, quality: 'high' });
      const jobs = buildJobs(o, { api, model: 'gpt-image-2', operation: 'generate', outputDir: '/tmp/x' });
      expect(jobs.map((j) => j.prompt)).toEqual(['a', 'b', 'c']);
      expect(jobs[0]?.params).toMatchObject({ model: 'gpt-image-2', quality: 'high', partial_images: 2 });

      const buffered = buildJobs(opts({ prompt: ['a'], partialImages: 2 }), {
        api,
        model: 'gpt-image-2',
        operation: 'generate',
        outputDir: '/tmp/x',
      });
      expect(buffered[0]?.params).not.toHaveProperty('partial_images', 2);
    });

    it('should take only the first prompt for an edit and pass a single image as a string', () => {
      const o = opts({ prompt: ['a', 'b'], edit: true, image: ['one.png'], mask: 'm.png', inputFidelity: 'high' });
      const jobs = buildJobs(o, { api, model: 'gpt-image-2', operation: 'edit', outputDir: '/tmp/x' });
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.operation).toBe('edit');
      expect(jobs[0]?.params).toMatchObject({ image: 'one.png', mask: 'm.png', input_fidelity: 'high', prompt: 'a' });
    });

    it('should read file_id: and URL inputs as references, everything else as a path', () => {
      expect(parseEditInput('file_id:file-abc')).toEqual({ file_id: 'file-abc' });
      expect(parseEditInput('https://example.com/a.png')).toEqual({ image_url: 'https://example.com/a.png' });
      expect(parseEditInput('HTTP://example.com/a.png')).toEqual({ image_url: 'HTTP://example.com/a.png' });
      expect(parseEditInput('data:image/png;base64,AAAA')).toEqual({ image_url: 'data:image/png;base64,AAAA' });
      for (const local of ['a.png', './file_id:x.png', './https.png', 'file-abc', 'httpsfoo.png']) {
        expect(parseEditInput(local), local).toBe(local);
      }
    });

    it('should carry markup, mask references and the 2.6 fields into the edit job', () => {
      const o = readOptions({
        prompt: ['x'],
        edit: true,
        image: ['file_id:file-1', 'https://e.com/b.png'],
        markup: 'file_id:file-overlay',
        complexity: 'low',
        safetyIdentifier: 'hash',
        outputFormat: 'svg',
        svgModel: 'author',
        svgEffort: 'minimal',
      });
      const [job] = buildJobs(o, { api, model: 'gpt-image-2.6-sunburst', operation: 'edit', outputDir: '/tmp/x' });
      expect(job?.params).toMatchObject({
        image: [{ file_id: 'file-1' }, { image_url: 'https://e.com/b.png' }],
        markup: { file_id: 'file-overlay' },
        complexity: 'low',
        safety_identifier: 'hash',
        output_format: 'svg',
        svg: { model: 'author', reasoning: { effort: 'minimal' } },
      });
    });

    it('should carry gif frame fields and leave svg undefined when no svg flag is given', () => {
      const o = readOptions({ prompt: ['x'], outputFormat: 'gif', frameCount: 4, frameDurationMs: 100 });
      const [job] = buildJobs(o, { api, model: 'gpt-image-2.6-flare', operation: 'generate', outputDir: '/tmp/x' });
      expect(job?.params).toMatchObject({ output_format: 'gif', frame_count: 4, frame_duration_ms: 100 });
      expect(job?.params.svg).toBeUndefined();
    });

    it('should narrow the new enum flags', () => {
      expect(() => readOptions({ prompt: ['x'], complexity: 'max' })).toThrow('for --complexity');
      expect(() => readOptions({ prompt: ['x'], svgEffort: 'huge' })).toThrow('for --svg-effort');
      expect(() => readOptions({ prompt: ['x'], outputFormat: 'bmp' })).toThrow('for --output-format');
    });

    it('should summarise data: URLs before logging or persisting parameters', () => {
      const big = `data:image/png;base64,${'A'.repeat(5000)}`;
      const params = {
        prompt: 'x',
        image: [{ image_url: big }, { file_id: 'file-1' }, 'local.png'],
        mask: { image_url: 'https://e.com/m.png' },
        markup: { image_url: 'DATA:image/webp;base64,AAAA' },
      };
      const out = redactInputUrls(params);
      expect(out.image).toEqual([
        { image_url: 'data:image/png (5,022 chars, not logged)' },
        { file_id: 'file-1' },
        'local.png',
      ]);
      expect(out.mask).toEqual({ image_url: 'https://e.com/m.png' });
      expect(redactInputUrls({ image: { image_url: '  data:image/png;base64,AAAAAAAA' } }).image).toEqual({
        image_url: 'data:image/png (30 chars, not logged)',
      });
      expect(out.markup).toEqual({ image_url: 'data:image/webp (27 chars, not logged)' });
      expect(JSON.stringify(out)).not.toContain('AAAAAAAA');
      expect(params.image[0]).toEqual({ image_url: big }); // the request itself is untouched
    });

    it('should strip credentials, query and fragment from http(s) URLs before logging or persisting', () => {
      const signed = 'https://user:pw@bucket.s3.amazonaws.com/a/b.png?X-Amz-Signature=deadbeef&X-Amz-Expires=60#frag';
      const out = redactInputUrls({
        image: [{ image_url: signed }, { image_url: 'http://example.com/plain.png' }],
        mask: { image_url: 'https://example.com/m.png?token=secret' },
        markup: { image_url: 'not a url' },
      });
      expect(out.image).toEqual([
        { image_url: 'https://bucket.s3.amazonaws.com/a/b.png (credentials, query, fragment removed)' },
        { image_url: 'http://example.com/plain.png' },
      ]);
      expect(out.mask).toEqual({ image_url: 'https://example.com/m.png (query removed)' });
      expect(out.markup).toEqual({ image_url: '(unparseable URL, 9 chars, not logged)' });
      expect(redactInputUrls({ image: { image_url: 'ftp://h/x.png?k=v' } }).image).toEqual({
        image_url: '(ftp: URL, not logged)',
      });
      const text = JSON.stringify(out);
      for (const secret of ['deadbeef', 'Signature', 'user:pw', 'token=secret']) expect(text).not.toContain(secret);
    });

    it('should write the redacted parameters into the metadata sidecar', async () => {
      const fs = await import('fs/promises');
      const os = await import('os');
      const pathMod = await import('path');
      const dir = await fs.mkdtemp(pathMod.join(os.tmpdir(), 'openai-img-sidecar-'));
      try {
        const big = `data:image/png;base64,${'B'.repeat(4000)}`;
        const { metadataPath } = await persistResult(
          api,
          { created: 1, data: [{ b64_json: 'AA==' }], model: 'gpt-image-2.6-sunburst' },
          dir,
          'gpt-image-2.6-sunburst',
          'edit',
          'stem',
          { image: { image_url: big }, prompt: 'x' },
          undefined,
          []
        );
        const text = await fs.readFile(metadataPath, 'utf8');
        expect(text).not.toContain('BBBBBBBB');
        expect(JSON.parse(text).parameters.image).toEqual({ image_url: 'data:image/png (4,022 chars, not logged)' });
        expect(JSON.parse(text).response.model).toBe('gpt-image-2.6-sunburst');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('should fail a gif or svg request that saved nothing, after writing the sidecar', async () => {
      const fs = await import('fs/promises');
      const os = await import('os');
      const pathMod = await import('path');
      const dir = await fs.mkdtemp(pathMod.join(os.tmpdir(), 'openai-img-empty-'));
      try {
        // the payload arrived somewhere other than b64_json
        vi.spyOn(api, 'generateImage').mockResolvedValue({
          created: 1,
          data: [{ url: 'https://example.com/out.gif' }],
          usage: { total_tokens: 9 },
        } as never);
        for (const format of ['gif', 'svg'] as const) {
          const job = {
            api,
            model: 'gpt-image-2.6-flare' as const,
            prompt: `a ${format}`,
            outputDir: dir,
            stream: false,
            outputFormat: format,
            operation: 'generate' as const,
            params: { prompt: `a ${format}`, output_format: format },
          };
          await expect(runRequest(job), format).rejects.toThrow(
            new RegExp(`no ${format} image data \\(no b64_json\\), so nothing was saved.*_metadata\\.json`)
          );
        }
        // no requested format: the response's own output_format decides
        vi.spyOn(api, 'generateImage').mockResolvedValue({
          created: 1,
          data: [{ url: 'https://example.com/out.svg' }],
          output_format: 'svg',
        } as never);
        await expect(
          runRequest({
            api,
            model: 'gpt-image-2.6-flare',
            prompt: 'an svg',
            outputDir: dir,
            stream: false,
            outputFormat: undefined,
            operation: 'generate',
            params: { prompt: 'an svg' },
          })
        ).rejects.toThrow(/no svg image data/);
        const sidecars = (await fs.readdir(dir)).filter((f) => f.endsWith('_metadata.json'));
        expect(sidecars).toHaveLength(3);
        // a png request that saved nothing keeps the 3.x behaviour (scope of tracker 31517396)
        await expect(
          runRequest({
            api,
            model: 'gpt-image-2.6-flare',
            prompt: 'a png',
            outputDir: dir,
            stream: false,
            outputFormat: 'png',
            operation: 'generate',
            params: { prompt: 'a png' },
          })
        ).resolves.toBeUndefined();
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('should pass multiple images as an array', () => {
      const o = opts({ edit: true, image: ['a.png', 'b.png'] });
      const jobs = buildJobs(o, { api, model: 'gpt-image-2', operation: 'edit', outputDir: '/tmp/x' });
      expect(jobs[0]?.params).toMatchObject({ image: ['a.png', 'b.png'] });
    });
  });

  describe('describeError', () => {
    it('should append apiMessage and code when they add information', () => {
      const err = new OpenAIImageAPIError('Bad request: Invalid request parameters', {
        status: 400,
        code: 'invalid_size',
        type: 'image_generation_user_error',
        apiMessage: 'size not supported',
      });
      expect(describeError(err)).toBe(
        'Bad request: Invalid request parameters (API: size not supported; code: invalid_size; type: image_generation_user_error)'
      );
    });

    it('should not repeat an apiMessage the message already contains', () => {
      const err = new OpenAIImageAPIError('Bad request: size not supported', {
        status: 400,
        apiMessage: 'size not supported',
      });
      expect(describeError(err)).toBe('Bad request: size not supported');
    });

    it('should omit the package-internal type when there is no status', () => {
      const err = new OpenAIImageAPIError('Prompt is required', { type: 'validation_error' });
      expect(describeError(err)).toBe('Prompt is required');
    });

    it('should stringify non-Error values', () => {
      expect(describeError('boom')).toBe('boom');
    });
  });

  describe('runCli (in-process)', () => {
    it('should return 0 for a valid dry run and 1 for a validator rejection', async () => {
      expect(await runCli(argv('--dry-run', '--prompt', 'a cat', '--size', '1536x864'), '3.0.0')).toBe(0);
      expect(await runCli(argv('--dry-run', '--gpt-image-2', '--prompt', 'a cat', '--quality', 'max'), '3.0.0')).toBe(
        1
      );
    });

    it('should return 1 for a bad flag value before doing anything else', async () => {
      const error = vi.spyOn(logger, 'error').mockImplementation(() => logger);
      expect(await runCli(argv('--prompt', 'x', '--quality', 'bogus'), '3.0.0')).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Invalid value "bogus" for --quality'));
    });

    it('should return 0 for --examples', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      expect(await runCli(argv('--examples'), '3.0.0')).toBe(0);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('USAGE EXAMPLES'));
    });

    it('should return 1 and list failures when every prompt in a batch fails client-side', async () => {
      const error = vi.spyOn(logger, 'error').mockImplementation(() => logger);
      const tooLong = 'a'.repeat(32001);
      const code = await runCli(
        argv('--prompt', tooLong, '--prompt', `${tooLong}b`, '--output-dir', './test-cli-core-out'),
        '3.0.0'
      );
      expect(code).toBe(1);
      expect(error.mock.calls.map((c) => JSON.stringify(c[0])).join('\n')).toContain('2 of 2 prompt(s) failed');
      const fs = await import('fs/promises');
      await fs.rm('./test-cli-core-out', { recursive: true, force: true });
    });

    it('should honour --no-validate on an unknown --model at dry run', async () => {
      // The catalogue warning is emitted by the API class's own logger; the
      // subprocess test in test/cli.test.ts asserts it appears exactly once.
      expect(await runCli(argv('--dry-run', '--no-validate', '--model', 'gpt-image-9', '--prompt', 'x'), '3.0.0')).toBe(
        0
      );
    });
  });
});

/**
 * Configuration Tests
 *
 * Tests for config.ts - API key management, model constraints, and validation.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  getOpenAIApiKey,
  validateApiKeyFormat,
  getOutputDir,
  loadEnvConfig,
  validateModelParams,
  validateFlexibleSize,
  getModelConstraints,
  getModelDeprecation,
  deprecationNotice,
  resolveModelFamily,
  isSupportedModel,
  MODELS,
  MODEL_ALIASES,
  MODEL_DEPRECATIONS,
  ENDPOINTS,
  MODEL_CONSTRAINTS,
  DEFAULT_MODEL,
  DEFAULT_EDIT_MODEL,
  validateGifFrameSize,
} from '../src/config.js';

describe('Configuration', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    // Save original environment
    originalEnv = { ...process.env };
    // Keep the lazy .env loader from reading this machine's real key files
    process.env.OPENAI_IMAGE_API_NO_DOTENV = '1';
  });

  afterEach(() => {
    // Restore original environment
    process.env = originalEnv;
  });

  describe('getOpenAIApiKey', () => {
    it('should return CLI API key when provided', () => {
      process.env.OPENAI_API_KEY = 'env-key';
      expect(getOpenAIApiKey('cli-key')).toBe('cli-key');
    });

    it('should return environment variable when no CLI key', () => {
      process.env.OPENAI_API_KEY = 'env-key';
      expect(getOpenAIApiKey()).toBe('env-key');
    });

    it('should throw error when no API key found', () => {
      delete process.env.OPENAI_API_KEY;
      expect(() => getOpenAIApiKey()).toThrow('OPENAI_API_KEY not found');
    });

    it('should not read .env files when OPENAI_IMAGE_API_NO_DOTENV is set', () => {
      delete process.env.OPENAI_API_KEY;
      expect(loadEnvConfig()).toBe(false);
      expect(() => getOpenAIApiKey()).toThrow('OPENAI_API_KEY not found');
    });

    it('should not touch .env files when a CLI key is given', () => {
      delete process.env.OPENAI_IMAGE_API_NO_DOTENV;
      // With a CLI key the loader must not run at all; an opt-out is not needed
      expect(getOpenAIApiKey('cli-key')).toBe('cli-key');
    });

    it('should not mention removed models in the help text', () => {
      delete process.env.OPENAI_API_KEY;
      expect(() => getOpenAIApiKey()).not.toThrow(/dalle|sora/i);
    });
  });

  describe('validateApiKeyFormat', () => {
    it('should return true for valid-looking API key', () => {
      expect(validateApiKeyFormat('sk-' + 'a'.repeat(48))).toBe(true);
    });

    it('should return true for project API keys', () => {
      expect(validateApiKeyFormat('sk-proj-' + 'a'.repeat(48))).toBe(true);
    });

    it('should return false for null or undefined', () => {
      expect(validateApiKeyFormat(null)).toBe(false);
      expect(validateApiKeyFormat(undefined)).toBe(false);
    });

    it('should return false for keys without sk- prefix', () => {
      expect(validateApiKeyFormat('a'.repeat(48))).toBe(false);
    });

    it('should return false for short strings', () => {
      expect(validateApiKeyFormat('sk-short')).toBe(false);
    });
  });

  describe('getOutputDir', () => {
    it('should return default output directory', () => {
      delete process.env.OPENAI_OUTPUT_DIR;
      expect(getOutputDir()).toBe('datasets/openai');
    });

    it('should return custom output directory from env', () => {
      process.env.OPENAI_OUTPUT_DIR = '/custom/path';
      expect(getOutputDir()).toBe('/custom/path');
    });
  });

  describe('Model catalogue', () => {
    it('should default generation to gpt-image-2.6-flare and edits to gpt-image-2.6-sunburst', () => {
      expect(DEFAULT_MODEL).toBe('gpt-image-2.6-flare');
      expect(DEFAULT_EDIT_MODEL).toBe('gpt-image-2.6-sunburst');
      expect(MODEL_CONSTRAINTS[DEFAULT_MODEL]).toBeDefined();
      expect(MODEL_CONSTRAINTS[DEFAULT_EDIT_MODEL]).toBeDefined();
    });

    it('should point the sunburst and flare shortcuts at 2.6', () => {
      expect(MODELS.sunburst).toBe('gpt-image-2.6-sunburst');
      expect(MODELS.flare).toBe('gpt-image-2.6-flare');
      expect(MODELS['sunburst-2.5']).toBe('gpt-image-2.5-sunburst');
      expect(MODELS['flare-2.5']).toBe('gpt-image-2.5-flare');
    });

    it('should expose exactly the five GPT Image families still served', () => {
      expect(Object.keys(MODEL_CONSTRAINTS).sort()).toEqual([
        'gpt-image-2',
        'gpt-image-2.5-flare',
        'gpt-image-2.5-sunburst',
        'gpt-image-2.6-flare',
        'gpt-image-2.6-sunburst',
      ]);
    });

    it('should no longer catalogue the shut-down 1.x models', () => {
      for (const id of ['gpt-image-1', 'gpt-image-1-mini', 'gpt-image-1.5']) {
        expect(isSupportedModel(id), id).toBe(false);
      }
    });

    it('should not carry any DALL-E or Sora identifiers', () => {
      const everything = JSON.stringify({ MODELS, MODEL_ALIASES, MODEL_CONSTRAINTS, ENDPOINTS });
      expect(everything).not.toMatch(/dall-e|sora|video/i);
    });

    it('should map every CLI name to a constrained family', () => {
      for (const family of Object.values(MODELS)) {
        expect(MODEL_CONSTRAINTS[family]).toBeDefined();
      }
    });

    it('should resolve dated snapshots to their family', () => {
      expect(resolveModelFamily('gpt-image-2.5-flare-2026-09-08')).toBe('gpt-image-2.5-flare');
      expect(resolveModelFamily('gpt-image-2.5-sunburst-2026-09-08')).toBe('gpt-image-2.5-sunburst');
      expect(resolveModelFamily('gpt-image-2-2026-04-21')).toBe('gpt-image-2');
    });

    it('should resolve canonical names to themselves', () => {
      expect(resolveModelFamily('gpt-image-2')).toBe('gpt-image-2');
    });

    it('should return null for unknown identifiers', () => {
      expect(resolveModelFamily('dall-e-3')).toBeNull();
      expect(resolveModelFamily('gpt-image-9')).toBeNull();
      expect(isSupportedModel('dall-e-2')).toBe(false);
      expect(isSupportedModel('gpt-image-2.5-flare-2026-09-08')).toBe(true);
    });

    it('should have only the two image endpoints', () => {
      expect(ENDPOINTS).toEqual({
        generate: '/v1/images/generations',
        edit: '/v1/images/edits',
      });
    });
  });

  describe('Model deprecations', () => {
    it('should record the gpt-image-2 shutdown (snapshot included) with the 2.6 replacements', () => {
      const expected = {
        shutdown: '2027-02-10',
        replacements: ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'],
        replacement: 'gpt-image-2.6-sunburst', // deprecated alias, kept through 4.x
      };
      expect(MODEL_DEPRECATIONS['gpt-image-2']).toEqual(expected);
      expect(getModelDeprecation('gpt-image-2-2026-04-21')).toEqual(expected);
    });

    it('should not deprecate the 2.5 or 2.6 models', () => {
      for (const id of ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst-2026-09-08', 'gpt-image-2.6-sunburst']) {
        expect(getModelDeprecation(id), id).toBeNull();
      }
    });

    it('should phrase the notice in the right tense around the shutdown date', () => {
      const dep = MODEL_DEPRECATIONS['gpt-image-2']!;
      expect(deprecationNotice('gpt-image-2', dep, new Date('2027-02-09T23:59:59Z'))).toBe(
        'Model gpt-image-2 is scheduled for removal from the OpenAI API on 2027-02-10. ' +
          'Migrate to gpt-image-2.6-sunburst or gpt-image-2.6-flare.'
      );
      expect(deprecationNotice('gpt-image-2', dep, new Date('2027-02-10T00:00:00Z'))).toMatch(
        /was removed from the OpenAI API on 2027-02-10/
      );
    });

    it('README model table should carry the same shutdown dates as MODEL_DEPRECATIONS', async () => {
      const fs = await import('fs/promises');
      const readme = await fs.readFile(new URL('../README.md', import.meta.url), 'utf8');
      for (const [model, dep] of Object.entries(MODEL_DEPRECATIONS)) {
        const row = readme
          .split('\n')
          .find((l) => new RegExp(`^\\| \`${model.replace(/\./g, '\\.')}\`\\s+\\|`).test(l));
        expect(row, `README row for ${model}`).toBeDefined();
        expect(row).toContain(`Shutdown ${dep.shutdown}`);
      }
      // and no other date claims to be a shutdown
      const claimed = [...readme.matchAll(/Shutdown (\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]);
      const known = new Set(Object.values(MODEL_DEPRECATIONS).map((d) => d.shutdown));
      for (const c of claimed) expect(known.has(c), `README shutdown date ${c}`).toBe(true);
    });

    it('should point every deprecated model at a live replacement', () => {
      for (const dep of Object.values(MODEL_DEPRECATIONS)) {
        expect(dep.replacements.length).toBeGreaterThan(0);
        expect(dep.replacement).toBe(dep.replacements[0]);
        for (const r of dep.replacements) {
          expect(MODEL_CONSTRAINTS[r], r).toBeDefined();
          expect(getModelDeprecation(r), r).toBeNull();
        }
      }
    });
  });

  describe('Model Constraints', () => {
    it('should allow xhigh and max only on the 2.5 and 2.6 models', () => {
      for (const family of Object.keys(MODEL_CONSTRAINTS) as Array<keyof typeof MODEL_CONSTRAINTS>) {
        const q = MODEL_CONSTRAINTS[family].quality;
        if (family.startsWith('gpt-image-2.5') || family.startsWith('gpt-image-2.6')) {
          expect(q).toContain('xhigh');
          expect(q).toContain('max');
        } else {
          expect(q).not.toContain('xhigh');
          expect(q).not.toContain('max');
        }
      }
    });

    it('should give flexible sizes to every catalogued model', () => {
      for (const [family, c] of Object.entries(MODEL_CONSTRAINTS)) {
        expect(c.flexibleSize, family).toBeDefined();
      }
    });

    it('should accept input_fidelity on no catalogued model (2.5 rejection live-verified 2026-09-20)', () => {
      for (const [family, c] of Object.entries(MODEL_CONSTRAINTS)) {
        expect(c.inputFidelity, family).toBeUndefined();
      }
    });

    it('should scope complexity, gif and svg to 2.6, and markup to 2.5 and 2.6', () => {
      for (const [family, c] of Object.entries(MODEL_CONSTRAINTS)) {
        const is26 = family.startsWith('gpt-image-2.6');
        expect(c.complexity !== undefined, `${family} complexity`).toBe(is26);
        expect(c.outputFormats.includes('gif'), `${family} gif`).toBe(is26);
        expect(c.outputFormats.includes('svg'), `${family} svg`).toBe(is26);
        expect(c.gif !== undefined, `${family} gif limits`).toBe(is26);
        expect(c.supportsMarkup, `${family} markup`).toBe(family !== 'gpt-image-2');
      }
      expect(MODEL_CONSTRAINTS['gpt-image-2.6-flare'].gif).toEqual({
        frameCount: { min: 2, max: 16 },
        frameDurationMinMs: 20,
      });
    });

    it('should have 32k prompt limit and n 1-10 everywhere', () => {
      for (const c of Object.values(MODEL_CONSTRAINTS)) {
        expect(c.promptMaxLength).toBe(32000);
        expect(c.n).toEqual({ min: 1, max: 10 });
        expect(c.supportsEdit).toBe(true);
        expect(c.editMaxImages).toBe(16);
      }
    });

    it('getModelConstraints should resolve snapshots and reject unknowns', () => {
      expect(getModelConstraints('gpt-image-2-2026-04-21')).toBe(MODEL_CONSTRAINTS['gpt-image-2']);
      expect(getModelConstraints('dall-e-3')).toBeNull();
    });
  });

  describe('validateFlexibleSize', () => {
    const rule = MODEL_CONSTRAINTS['gpt-image-2'].flexibleSize!;

    it('should accept documented sizes', () => {
      for (const size of ['1536x864', '2048x2048', '2048x1152', '3840x2160', '2160x3840', '1024x1024']) {
        expect(validateFlexibleSize(size, rule)).toEqual([]);
      }
    });

    it('should reject non-multiples of 16', () => {
      expect(validateFlexibleSize('1000x1000', rule).join()).toMatch(/multiples of 16/);
    });

    it('should reject edges above 3840', () => {
      expect(validateFlexibleSize('4096x1376', rule).join()).toMatch(/exceed 3840/);
    });

    it('should reject aspect ratios beyond 3:1', () => {
      // 3072x1024 is exactly 3:1 and passes; 3088x1024 does not
      expect(validateFlexibleSize('3072x1024', rule)).toEqual([]);
      expect(validateFlexibleSize('3088x1024', rule).join()).toMatch(/aspect ratio/);
    });

    it('should reject too few or too many pixels', () => {
      expect(validateFlexibleSize('512x512', rule).join()).toMatch(/total pixels/);
      expect(validateFlexibleSize('3840x2176', rule).join()).toMatch(/total pixels|exceed/);
    });

    it('should accept exactly the minimum pixel count and reject one grid step below', () => {
      // 640x1024 = 655,360 px, the published floor; 624x1024 = 638,976 px
      expect(validateFlexibleSize('640x1024', rule)).toEqual([]);
      expect(validateFlexibleSize('624x1024', rule).join()).toMatch(/total pixels/);
    });

    it('should accept exactly the maximum pixel count', () => {
      // 3840x2160 = 8,294,400 px, the published ceiling
      expect(validateFlexibleSize('3840x2160', rule)).toEqual([]);
    });

    it('should reject malformed strings', () => {
      expect(validateFlexibleSize('big', rule).join()).toMatch(/WIDTHxHEIGHT/);
      expect(validateFlexibleSize('1024x', rule).join()).toMatch(/WIDTHxHEIGHT/);
    });

    it('should name the expected argument when handed a model id instead of a rule', () => {
      expect(() => validateFlexibleSize('1000x1000', 'gpt-image-2' as unknown as typeof rule)).toThrow(
        /expects a FlexibleSizeConstraint.*got "gpt-image-2"/
      );
    });

    it('should report multiple violations at once', () => {
      // odd multiple, over-wide, over-ratio
      const errors = validateFlexibleSize('4000x1000', rule);
      expect(errors.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('validateModelParams', () => {
    it('should validate flare parameters successfully', () => {
      const result = validateModelParams('gpt-image-2.5-flare', {
        prompt: 'a cat',
        size: '1536x1024',
        quality: 'max',
        n: 2,
        background: 'transparent',
        output_format: 'webp',
        output_compression: 80,
        moderation: 'low',
      });
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it('should accept free-form sizes on flexible models', () => {
      expect(validateModelParams('gpt-image-2', { size: '2048x1152' }).valid).toBe(true);
      expect(validateModelParams('gpt-image-2.5-sunburst', { size: '1536x864' }).valid).toBe(true);
    });

    it('should accept free-form sizes on the 2.6 models (guide; reference silent)', () => {
      expect(validateModelParams('gpt-image-2.6-flare', { size: '1536x864' }).valid).toBe(true);
      expect(validateModelParams('gpt-image-2.6-sunburst', { size: '3840x2160' }).valid).toBe(true);
    });

    it('should reject an invalid free-form size with the rule that failed', () => {
      const result = validateModelParams('gpt-image-2', { size: '1000x1000' });
      expect(result.valid).toBe(false);
      expect(result.errors.join()).toMatch(/multiples of 16/);
    });

    it('should reject xhigh and max on gpt-image-2', () => {
      expect(validateModelParams('gpt-image-2', { quality: 'xhigh' }).valid).toBe(false);
      expect(validateModelParams('gpt-image-2', { quality: 'max' }).valid).toBe(false);
      expect(validateModelParams('gpt-image-2', { quality: 'high' }).valid).toBe(true);
    });

    it('should reject prompt exceeding 32000 characters', () => {
      const result = validateModelParams('gpt-image-2.5-flare', { prompt: 'a'.repeat(32001) });
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toMatch(/exceeds maximum length/);
    });

    it('should reject n outside 1-10 or non-integer', () => {
      expect(validateModelParams('gpt-image-2.5-flare', { n: 0 }).valid).toBe(false);
      expect(validateModelParams('gpt-image-2.5-flare', { n: 11 }).valid).toBe(false);
      expect(validateModelParams('gpt-image-2.5-flare', { n: 1.5 }).valid).toBe(false);
      expect(validateModelParams('gpt-image-2.5-flare', { n: 10 }).valid).toBe(true);
    });

    it('should reject transparent background with jpeg output', () => {
      const result = validateModelParams('gpt-image-2.5-flare', {
        background: 'transparent',
        output_format: 'jpeg',
      });
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toMatch(/requires output_format "png" or "webp"/);
    });

    it('should reject output_compression without jpeg/webp', () => {
      expect(validateModelParams('gpt-image-2.5-flare', { output_compression: 50 }).valid).toBe(false);
      expect(validateModelParams('gpt-image-2.5-flare', { output_compression: 50, output_format: 'png' }).valid).toBe(
        false
      );
      expect(validateModelParams('gpt-image-2.5-flare', { output_compression: 50, output_format: 'jpeg' }).valid).toBe(
        true
      );
    });

    it('should reject output_compression outside 0-100', () => {
      const result = validateModelParams('gpt-image-2.5-flare', {
        output_compression: 101,
        output_format: 'webp',
      });
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toMatch(/between 0 and 100/);
    });

    it('should reject a null, NaN, infinite or non-number output_compression (null passed through 4.0.0-candidate)', () => {
      for (const bad of [null, NaN, Infinity, -Infinity, '50']) {
        const result = validateModelParams('gpt-image-2.6-flare', {
          output_compression: bad as unknown as number,
          output_format: 'jpeg',
        });
        expect(result.errors, String(bad)).toEqual(['output_compression must be a number between 0 and 100']);
      }
      // the reference gives a range, not an integer rule
      expect(
        validateModelParams('gpt-image-2.6-flare', { output_compression: 42.5, output_format: 'jpeg' }).valid
      ).toBe(true);
    });

    it('should reject null for every numeric field', () => {
      const nulls: Array<[string, Record<string, unknown>]> = [
        ['n', { n: null }],
        ['partial_images', { partial_images: null }],
        ['frame_count', { output_format: 'gif', frame_count: null }],
        ['frame_duration_ms', { output_format: 'gif', frame_duration_ms: null }],
        ['output_compression', { output_format: 'webp', output_compression: null }],
      ];
      for (const [field, params] of nulls) {
        const result = validateModelParams('gpt-image-2.6-flare', params);
        expect(result.valid, field).toBe(false);
        expect(result.errors.join(' '), field).toContain(field);
      }
    });

    it('should reject input_fidelity on gpt-image-2 and the 2.5 models', () => {
      for (const model of ['gpt-image-2', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-flare']) {
        const result = validateModelParams(model, { input_fidelity: 'high' });
        expect(result.valid).toBe(false);
        expect(result.errors[0]).toMatch(new RegExp(`not accepted by ${model.replace('.', '\\.')}`));
      }
    });

    it('should reject input_fidelity on the 2.6 models', () => {
      expect(validateModelParams('gpt-image-2.6-sunburst', { input_fidelity: 'high' }).errors).toEqual([
        'input_fidelity is not accepted by gpt-image-2.6-sunburst; it processes inputs at high fidelity automatically',
      ]);
    });

    it('should bound partial_images to 0-3 integers', () => {
      expect(validateModelParams('gpt-image-2.5-flare', { partial_images: 0 }).valid).toBe(true);
      expect(validateModelParams('gpt-image-2.5-flare', { partial_images: 3 }).valid).toBe(true);
      expect(validateModelParams('gpt-image-2.5-flare', { partial_images: 4 }).valid).toBe(false);
      expect(validateModelParams('gpt-image-2.5-flare', { partial_images: -1 }).valid).toBe(false);
    });

    it('should reject invalid moderation and background values', () => {
      expect(validateModelParams('gpt-image-2.5-flare', { moderation: 'none' as unknown as 'auto' }).valid).toBe(false);
      expect(validateModelParams('gpt-image-2.5-flare', { background: 'blue' as unknown as 'auto' }).valid).toBe(false);
    });

    it('should return error for unknown model', () => {
      const result = validateModelParams('dall-e-3', { prompt: 'x' });
      expect(result.valid).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(
        /^Unknown model "dall-e-3"\. Supported: gpt-image-2\.6-sunburst, .*dated snapshots\)$/
      );
    });

    it('should treat a shut-down 1.x id as unknown', () => {
      expect(validateModelParams('gpt-image-1.5', {}).errors[0]).toMatch(/^Unknown model "gpt-image-1\.5"/);
    });

    it('should validate snapshots with the family constraints', () => {
      expect(validateModelParams('gpt-image-2.5-flare-2026-09-08', { quality: 'max' }).valid).toBe(true);
      expect(validateModelParams('gpt-image-2-2026-04-21', { quality: 'max' }).valid).toBe(false);
    });
  });
  describe('GPT-Image-2.6 parameters', () => {
    const v = validateModelParams;

    it('complexity: accepted on 2.6, a warning on 2.5, named rejection on gpt-image-2', () => {
      for (const level of ['low', 'medium', 'high'] as const) {
        expect(v('gpt-image-2.6-flare', { complexity: level }).valid).toBe(true);
      }
      expect(v('gpt-image-2.6-flare', { complexity: 'max' as unknown as 'low' }).errors[0]).toMatch(
        /Invalid complexity "max"/
      );
      expect(v('gpt-image-2.6-flare', { complexity: 'low' }).warnings).toEqual([]);
      // provisional on 2.5: sent, with a warning, until the live probe settles it
      const on25 = v('gpt-image-2.5-flare', { complexity: 'low' });
      expect(on25.valid).toBe(true);
      expect(on25.warnings).toEqual([
        'complexity is not documented for gpt-image-2.5-flare; sending it and letting the API decide (unconfirmed by this package)',
      ]);
      // a value outside the 2.6 set is still an error on 2.5
      expect(v('gpt-image-2.5-flare', { complexity: 'max' as unknown as 'low' }).errors[0]).toMatch(
        /Invalid complexity "max" for gpt-image-2.5-flare/
      );
      expect(v('gpt-image-2', { complexity: 'low' }).errors).toEqual([
        'complexity is not accepted by gpt-image-2; it is a GPT-Image-2.6 parameter',
      ]);
    });

    it('gif: accepted on 2.6, a warning on 2.5, refused on gpt-image-2, with frame bounds', () => {
      expect(v('gpt-image-2.6-sunburst', { output_format: 'gif', frame_count: 2, frame_duration_ms: 20 }).valid).toBe(
        true
      );
      expect(v('gpt-image-2.6-sunburst', { output_format: 'gif', frame_count: 16 }).valid).toBe(true);
      const gif25 = v('gpt-image-2.5-sunburst', { output_format: 'gif', frame_count: 4 });
      expect(gif25.valid).toBe(true);
      expect(gif25.warnings).toEqual([
        'output_format "gif" is not documented for gpt-image-2.5-sunburst; sending it and letting the API decide (unconfirmed by this package)',
      ]);
      // the provisional GIF rule still bounds the frame fields on 2.5
      expect(v('gpt-image-2.5-sunburst', { output_format: 'gif', frame_count: 17 }).errors).toEqual([
        'frame_count must be an integer between 2 and 16',
      ]);
      expect(v('gpt-image-2', { output_format: 'gif' }).errors[0]).toMatch(/Invalid output_format "gif"/);
      for (const frame_count of [1, 17, 2.5]) {
        expect(v('gpt-image-2.6-flare', { output_format: 'gif', frame_count }).errors, String(frame_count)).toEqual([
          'frame_count must be an integer between 2 and 16',
        ]);
      }
      expect(v('gpt-image-2.6-flare', { output_format: 'gif', frame_duration_ms: 19 }).errors).toEqual([
        'frame_duration_ms must be an integer of at least 20',
      ]);
      // the reference publishes only a minimum; a long delay is the API's call
      expect(v('gpt-image-2.6-flare', { output_format: 'gif', frame_duration_ms: 5000 }).valid).toBe(true);
    });

    it('gif: frame fields only with gif; no mask, partial images, compression or non-png/webp transparency', () => {
      expect(v('gpt-image-2.6-flare', { frame_count: 4 }).errors).toEqual([
        'frame_count is only valid with output_format "gif"',
      ]);
      expect(v('gpt-image-2.6-flare', { output_format: 'png', frame_duration_ms: 100 }).errors).toEqual([
        'frame_duration_ms is only valid with output_format "gif"',
      ]);
      expect(v('gpt-image-2.6-flare', { output_format: 'gif', mask: 'm.png' }).errors).toEqual([
        'GIF output does not support a mask',
      ]);
      expect(v('gpt-image-2.6-flare', { output_format: 'gif', partial_images: 1 }).errors).toEqual([
        'GIF output does not support partial_images',
      ]);
      expect(v('gpt-image-2.6-flare', { output_format: 'gif', output_compression: 50 }).errors).toEqual([
        'output_compression requires output_format "jpeg" or "webp"',
      ]);
      expect(v('gpt-image-2.6-flare', { output_format: 'gif', background: 'transparent' }).errors).toEqual([
        'background "transparent" requires output_format "png" or "webp"',
      ]);
    });

    it('gif: size is per frame (multiple of 16 or auto), not the flexible-size pixel floor', () => {
      expect(v('gpt-image-2.6-flare', { output_format: 'gif', size: '512x512' }).valid).toBe(true);
      expect(v('gpt-image-2.6-flare', { size: '512x512' }).valid).toBe(false); // below the still-image floor
      expect(validateGifFrameSize('auto')).toEqual([]);
      expect(validateGifFrameSize('500x512')[0]).toMatch(/positive multiples of 16/);
      expect(validateGifFrameSize('0x512')[0]).toMatch(/positive multiples of 16/);
      expect(validateGifFrameSize('big')[0]).toMatch(/positive multiples of 16/);
    });

    it('svg: 2.6, a warning on 2.5, n=1, no partial images or compression; svg options only with svg', () => {
      expect(v('gpt-image-2.6-flare', { output_format: 'svg' }).valid).toBe(true);
      expect(
        v('gpt-image-2.6-flare', { output_format: 'svg', svg: { model: 'author-x', reasoning: { effort: 'none' } } })
          .valid
      ).toBe(true);
      const svg25 = v('gpt-image-2.5-flare', { output_format: 'svg' });
      expect(svg25.valid).toBe(true);
      expect(svg25.warnings[0]).toMatch(/^output_format "svg" is not documented for gpt-image-2.5-flare/);
      expect(v('gpt-image-2.5-flare', { output_format: 'svg', n: 2 }).errors).toEqual(['SVG output requires n=1']);
      expect(v('gpt-image-2', { output_format: 'svg' }).errors[0]).toMatch(/Invalid output_format "svg"/);
      expect(v('gpt-image-2.6-flare', { output_format: 'svg', n: 2 }).errors).toEqual(['SVG output requires n=1']);
      expect(v('gpt-image-2.6-flare', { output_format: 'svg', partial_images: 0 }).errors).toEqual([
        'SVG output does not support partial_images',
      ]);
      expect(v('gpt-image-2.6-flare', { output_format: 'svg', output_compression: 10 }).errors).toEqual([
        'output_compression requires output_format "jpeg" or "webp"',
      ]);
      expect(v('gpt-image-2.6-flare', { svg: { model: 'x' } }).errors).toEqual([
        'svg options are only valid with output_format "svg"',
      ]);
      expect(v('gpt-image-2.6-flare', { output_format: 'svg', svg: { model: '' } }).errors).toEqual([
        'svg.model must be a non-empty string',
      ]);
      expect(
        v('gpt-image-2.6-flare', {
          output_format: 'svg',
          svg: { reasoning: { effort: 'extreme' as unknown as 'max' } },
        }).errors[0]
      ).toMatch(/Invalid svg\.reasoning\.effort "extreme"/);
    });

    it('markup: 2.5 and 2.6 only, never with a mask', () => {
      expect(v('gpt-image-2.6-sunburst', { markup: 'o.png' }).valid).toBe(true);
      expect(v('gpt-image-2.5-flare', { markup: { file_id: 'file-1' } }).valid).toBe(true);
      expect(v('gpt-image-2', { markup: 'o.png' }).errors).toEqual([
        'markup is not accepted by gpt-image-2; markup-guided edits need a 2.5 or 2.6 model',
      ]);
      expect(v('gpt-image-2.6-sunburst', { markup: 'o.png', mask: 'm.png' }).errors).toEqual([
        'markup cannot be combined with mask',
      ]);
    });

    it('streaming: gif and svg refused by the public validator too', () => {
      expect(v('gpt-image-2.6-flare', { output_format: 'gif' }, { streaming: true }).errors).toEqual([
        'GIF output does not support streaming',
      ]);
      expect(v('gpt-image-2.6-flare', { output_format: 'svg' }, { streaming: true }).errors).toEqual([
        'SVG output does not support streaming',
      ]);
      expect(v('gpt-image-2.6-flare', { output_format: 'png' }, { streaming: true }).valid).toBe(true);
    });

    it('an empty mask is absent for the markup and gif rules', () => {
      expect(v('gpt-image-2.6-sunburst', { markup: 'o.png', mask: '' }).valid).toBe(true);
      expect(v('gpt-image-2.6-sunburst', { output_format: 'gif', mask: '' }).valid).toBe(true);
    });

    it('safety_identifier: at most 128 characters', () => {
      expect(v('gpt-image-2.6-flare', { safety_identifier: 'a'.repeat(128) }).valid).toBe(true);
      expect(v('gpt-image-2.6-flare', { safety_identifier: 'a'.repeat(129) }).errors).toEqual([
        'safety_identifier is 129 characters; the limit is 128',
      ]);
    });
  });
});

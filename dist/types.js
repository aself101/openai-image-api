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
export {};
//# sourceMappingURL=types.js.map
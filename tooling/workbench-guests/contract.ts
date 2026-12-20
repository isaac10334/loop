/** JSON wire contract for reviewed local fixtures. All pins come from the trusted
 * host; replacing a whole receipt is not prevented by self-reported checksums. */
import type { PreparedTranslation } from '@loop-kit/component-polyengine';

export type GuestLanguage = 'rust' | 'typescript';
export type Gain = 1 | 2;
export interface InterpretRequest { op: 'interpret'; delta: number; base: number }
export interface InterpretResult { value: number }

export interface GuestArtifact {
  readonly language: GuestLanguage;
  readonly gain: Gain;
  readonly source: string;
  readonly sourceSha256: string;
  readonly compiler: string;
  readonly coreSha256: string;
  readonly codecSha256: string;
  readonly sha256: string;
  readonly bytesBase64: string;
  readonly imports: readonly string[];
  readonly worldDigest: string;
  readonly translatorBuildHash: string;
  readonly translationSha256: string;
  readonly plan: PreparedTranslation['plan'];
  readonly adapters: readonly [string, string][];
}

export function encodeRequest(request: InterpretRequest): string {
  if (request?.op !== 'interpret' || !Number.isFinite(request.base) || !Number.isFinite(request.delta)
    || Object.keys(request).length !== 3) throw Error('E_INTERPRET_REQUEST');
  return JSON.stringify({ op: 'interpret', delta: request.delta, base: request.base });
}

export function decodeResult(bytes: Uint8Array): InterpretResult {
  const result = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
  if (!Number.isFinite(result?.value) || Object.keys(result).length !== 1) throw Error('E_INTERPRET_RESULT');
  return { value: result.value };
}

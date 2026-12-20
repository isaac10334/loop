/** Trusted local compilation of four reviewed fixtures only; not a sandbox.
 * root and asc are private operator-controlled paths, never guest inputs.
 * The installed toolchain, this code, templates and scratch root must be trusted. */
import { createHash } from 'node:crypto';
import { buildGuest, guestSource, type GuestArtifact, type Gain, type GuestLanguage } from '../workbench-guests/build.js';
import catalog from '../../crates/loop-cloud/assets/layout-recipes.json' with { type: 'json' };
const pinnedLayouts = catalog as LayoutPin[];

export interface LayoutPin { readonly language: GuestLanguage; readonly gain: Gain; readonly sourceSha256: string;
  readonly sha256: string; readonly coreSha256: string; readonly codecSha256: string; readonly compiler: string }
export const layoutPins: readonly LayoutPin[] = Object.freeze(pinnedLayouts.map(pin => Object.freeze({ ...pin })));
const sha = (source: string | Uint8Array) => createHash('sha256').update(source).digest('hex');
/** Bind the reviewed digest here. Check literal bytes again before compilation. */
export function identifyLayout(source: string): LayoutPin | undefined {
  if (typeof source !== 'string' || source.length > 4096) return undefined;
  const hash = sha(source);
  return layoutPins.find(pin => pin.sourceSha256 === hash);
}
/** Fails closed before any compilation for all non-reviewed inputs. Output pins
 * detect toolchain drift; a rejected output must never be served as an artifact. */
export async function buildLayout(source: string, options: { root: string; asc: string; signal: AbortSignal }): Promise<GuestArtifact> {
  const pin = identifyLayout(source);
  if (!pin) throw Error('E_LAYOUT_SOURCE');
  options.signal.throwIfAborted();
  // Bind A's own template to the reviewed source, then bind it again inside
  // buildGuest on the read used for compilation, closing the template-read race.
  if (await guestSource(pin.language, pin.gain) !== source) throw Error('E_LAYOUT_TEMPLATE');
  const artifact = await buildGuest({ ...options, language: pin.language, gain: pin.gain, expectedSource: source });
  if (artifact.source !== source || sha(artifact.source) !== pin.sourceSha256 || artifact.sourceSha256 !== pin.sourceSha256 ||
      artifact.sha256 !== pin.sha256 || sha(Buffer.from(artifact.bytesBase64, 'base64')) !== pin.sha256 ||
      artifact.coreSha256 !== pin.coreSha256 || artifact.codecSha256 !== pin.codecSha256 || artifact.compiler !== pin.compiler ||
      artifact.language !== pin.language || artifact.gain !== pin.gain || artifact.imports.length !== 0) throw Error('E_LAYOUT_OUTPUT_PIN');
  options.signal.throwIfAborted();
  return artifact;
}

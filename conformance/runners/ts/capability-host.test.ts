/** Execute portable vectors through published package roots; policy is an explicit provider adapter. */
import { expect, test } from 'bun:test';
import { defineCapability } from '@loop-kit/capabilities';
import { createHost, type CapabilityHandle } from '@loop-kit/host';
import fixture from '../../capability-host@1.0/vectors.json';

if (fixture.schemaVersion !== 1 || fixture.contract !== 'capability-host' || fixture.version !== '1.0.0')
  throw new Error('Unsupported capability-host conformance fixture');

for (const vector of fixture.vectors) test(`conformance ${vector.class}: ${vector.id}`, async () => {
  const capability = defineCapability<{ use(): number | 'denied' | 'revoked' }>(fixture.capability);
  const host = createHost();
  const scope = host.scope();
  let revoked = false, cleanupCount = 0;
  const registration = vector.provider ? host.provide(capability, {
    create: ({ signal }) => ({ use: () => signal.aborted || revoked ? 'revoked' : vector.granted ? 42 : 'denied' }),
    dispose: () => { cleanupCount++; },
  }) : undefined;
  let handle: CapabilityHandle<{ use(): number | 'denied' | 'revoked' }> | undefined;
  let extracted: { use(): number | 'denied' | 'revoked' } | undefined;
  try {
    for (const step of vector.steps) {
      switch (step.op) {
        case 'acquire':
          if (step.expect === 'rejected') await expect(scope.acquire(capability)).rejects.toThrow();
          else { handle = await scope.acquire(capability); extracted = handle.value; expect(step.expect).toBe('ok'); }
          break;
        case 'use': expect(extracted).toBeDefined(); expect(extracted!.use()).toBe(step.expect); break;
        case 'revoke-grant': revoked = true; break;
        case 'dispose-scope':
          await scope[Symbol.asyncDispose]();
          expect(scope.signal.aborted).toBe(true);
          expect(handle?.signal.aborted).toBe(true);
          break;
        case 'lease-value': expect(() => handle!.value).toThrow(); break;
        case 'release': await handle!.release(); break;
        case 'unregister': await registration!.unregister(); expect(handle?.signal.aborted).toBe(true); break;
        case 'cleanup-count': expect(cleanupCount).toBe(step.expect); break;
        default: throw new Error(`Unknown vector operation: ${step.op}`);
      }
    }
  } finally { await host.dispose(); }
});

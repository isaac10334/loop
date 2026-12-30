import {
  changeRequestDigest, contentDigest, createChangeRequest, verifySourceSnapshot,
  type ChangeRequest, type Digest, type SourceSnapshot,
} from '@loop-kit/workspace';

export type Receipt = {
  project: string;
  installation: number;
  request: ChangeRequest;
  base: SourceSnapshot;
  next: SourceSnapshot;
  commit: string;
  delivery: string;
};

export async function exportReceipt(receipt: Receipt) {
  const bytes = JSON.stringify(receipt);
  return { bytes, digest: await contentDigest(bytes) };
}

/** Import only. The host supplies a separately approved digest for this project.
 * A copy of the receipt alone confers no permission to advance or submit. */
export function localMirror(project: string, baseCommit: string, base: SourceSnapshot) {
  let head: { commit: string; source: SourceSnapshot; origin?: Receipt } = {
    commit: baseCommit, source: structuredClone(base),
  };
  let accepted: Digest | undefined;
  return {
    current: () => structuredClone(head),
    async import(bytes: string, trustedDigest: Digest) {
      if (await contentDigest(bytes) !== trustedDigest) throw new Error('Unconfirmed receipt');
      const receipt: Receipt = JSON.parse(bytes);
      const { request, commit, installation, delivery } = receipt;
      if (!project || receipt.project !== project || !Number.isSafeInteger(installation) || installation < 1 ||
          typeof delivery !== 'string' || !delivery || typeof commit !== 'string' ||
          !/^[a-f0-9]{40}$/.test(commit) || commit === request.projection.baseCommit) {
        throw new Error('Invalid receipt origin');
      }
      const checked = await createChangeRequest(receipt.base, receipt.next, request.projection);
      if (request.format !== checked.format || request.id !== checked.id || await changeRequestDigest(request) !== checked.id) {
        throw new Error('Receipt does not match the proposed change');
      }
      const current = head;
      await verifySourceSnapshot(current.source);
      // Compare and install together after all asynchronous validation.
      if (accepted === trustedDigest) return;
      if (head !== current || head.commit !== checked.projection.baseCommit || head.source.digest !== checked.base) {
        throw new Error('Local base conflict');
      }
      head = { commit, source: receipt.next, origin: receipt };
      accepted = trustedDigest;
    },
  };
}

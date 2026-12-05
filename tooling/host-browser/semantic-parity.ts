/** Join the existing Chrome receipt to an artifact-backed public Rust replay. */
import { join, resolve } from "node:path";

export async function verifySemanticParity(output: string, browserSha256: string) {
  if (!/^[a-f0-9]{64}$/.test(browserSha256)) throw new Error("Chrome semantic acceptance did not report a verified Component digest");
  const child = Bun.spawn(["cargo", "test", "--locked", "-p", "loop-host", "--test", "semantic_document", "--", "--nocapture"], {
    env: { ...process.env, LOOP_DOCUMENT_ARTIFACT_DIR: resolve("target/document-tool") },
    stdout: "pipe", stderr: "inherit", stdin: "ignore",
  });
  const [stdout, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  console.log(stdout.trim());
  if (status !== 0) throw new Error(`Native semantic replay exited ${status}`);
  const nativeDigests = [...stdout.matchAll(/^SEMANTIC_NATIVE_SHA256=([a-f0-9]{64})\r?$/gm)];
  const nativeSha256 = nativeDigests[0]?.[1];
  if (nativeDigests.length !== 1 || nativeSha256 !== browserSha256) {
    throw new Error(`Semantic digest mismatch: browser=${browserSha256} native=${nativeSha256 ?? "missing"}`);
  }
  const receipt = { profile: "semantic-document@0.1.0", browserSha256, nativeSha256 };
  await Bun.write(join(output, "semantic-parity.json"), JSON.stringify(receipt, null, 2) + "\n");
  console.log(JSON.stringify(receipt));
}

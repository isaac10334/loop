/** One human or agent edit, received as data on stdin. Only provenance leaves. */
import { createSourceSnapshot } from "@loop-kit/workspace";
import { author } from "./author.mjs";
import { Builder } from "./builder.mjs";

let draft = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  draft += chunk;
  if (Buffer.byteLength(draft) > 4096) throw Error("transport quota");
}
const snapshot = await createSourceSnapshot({ "draft.wat": draft });
const { propose } = await author(Builder);
const handle = new Builder({ revision: 1, snapshot });
try {
  if (!propose(handle, 1, draft)) throw Error("submission denied");
  const diagnostic = await handle.completion;
  console.log(JSON.stringify({ source: snapshot.digest, diagnostic, receipt: handle.inspect()?.receipt }));
} finally {
  handle.revoke();
}

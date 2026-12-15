// A separate host process: credentials are passed over stdin, never command-line arguments.
import { createHash } from 'node:crypto';
const request = await new Response(Bun.stdin.stream()).json();
if (request.delay) await Bun.sleep(request.delay);
try {
  const response = await fetch(`${request.url}/api/v1/blobs/${request.digest}`, {
    headers: { authorization: `Bearer ${request.token}` }, signal: AbortSignal.timeout(5000),
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest=createHash('sha256').update(bytes).digest('hex');
  let plan;
  if(response.ok){
    if(digest!==request.pin) throw Error('registry pin mismatch');
    await Bun.write('planner.wasm',bytes);
    const result=Bun.spawnSync([request.cli,'plan','--planner','planner.wasm','--planner-sha256','sha256:'+request.pin,'--json'],{timeout:10000});
    if(result.exitCode!==0) throw Error('planner rejected: '+result.stderr.toString());
    plan=JSON.parse(result.stdout.toString()).plan;
  }
  console.log(JSON.stringify({ status:response.status,digest,length:bytes.length,plan }));
} catch (error) {
  console.log(JSON.stringify({ error: String(error) }));
  process.exitCode = 1;
}

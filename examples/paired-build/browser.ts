import { peer } from './peer';
import { review } from './profile';

const input = (id: string) => document.querySelector<HTMLInputElement>('#' + id)!;
const owner = input('owner');
const run = input('run');
const submit = document.querySelector<HTMLButtonElement>('#submit')!;
const inspect = document.querySelector<HTMLButtonElement>('#inspect')!;
const result = document.querySelector('output')!;
document.querySelector('#review')!.textContent = review;

let sent = 0;
let received = 0;
const local = await peer('relay', async wire => {
  sent += new TextEncoder().encode(wire).length;
  const response = await fetch('/rpc', {
    method: 'POST', body: wire, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw Error('Relay denied');
  const body = await response.arrayBuffer();
  received += body.byteLength;
  return new TextDecoder().decode(body);
});
input('peer').value = local.pin;

let session: Awaited<ReturnType<typeof local.connect>> | undefined;
function controls() {
  const ready = owner.value.trim() !== '';
  submit.disabled = !ready || !!session || !!run.value.trim();
  inspect.disabled = !ready || !run.value.trim();
}
owner.oninput = run.oninput = controls;
async function request(build: boolean) {
  owner.readOnly = run.readOnly = submit.disabled = inspect.disabled = true;
  result.textContent = 'Waiting for the desktop…';
  try {
    session ??= await local.connect(owner.value.trim());
    if (build) {
      run.value = await session.submit();
      result.textContent = 'Submitted. Save the run ID, then inspect it to verify the returned bytes.';
    } else {
      result.textContent = JSON.stringify(await session.inspect(run.value.trim()), null, 2);
    }
    controls();
  } catch {
    result.textContent = 'Denied or disconnected. Reload and pair again. Check the existing run before retrying.';
  } finally {
    document.querySelector('#traffic')!.textContent =
      `Signed bodies this session · ${sent} bytes offered to relay · ${received} bytes returned`;
  }
}
submit.onclick = () => request(true);
inspect.onclick = () => request(false);

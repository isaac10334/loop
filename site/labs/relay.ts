import { createAttenuatedGrant } from "@loop-kit/host";

// One synthetic tide, sampled hourly in centimetres. Replay never re-grants access.
export const tide = [39, 52, 81, 126, 162, 183, 167, 134, 96, 59, 36, 31] as const;

type Reading = { hour: number; cm: number };

function recorder(name: string) {
  const grant = createAttenuatedGrant(name, ["receive"]);
  const received: Reading[] = [];
  let total = 0;
  function record(reading: Reading) {
    total++;
    received.push(reading);
    if (received.length > tide.length) received.shift();
  }
  return {
    get received() { return received.slice(); },
    get total() { return total; },
    get listening() { return grant.hasRight("receive"); },
    revoke: () => grant.revoke(),
    // Trusted host gate. Check every delivery, including replay, before calling the listener.
    deliver(reading: Reading) {
      if (!grant.hasRight("receive")) return false;
      record(reading);
      return true;
    },
  };
}

export function createRelay() {
  const north = recorder("north");
  const south = recorder("south");
  let cursor = 0;
  function send() {
    const reading = { hour: cursor, cm: tide[cursor]! };
    cursor = (cursor + 1) % tide.length;
    return { ...reading, north: north.deliver(reading), south: south.deliver(reading) };
  }
  return {
    north, south, send,
    replay() {
      cursor = 0;
      return tide.map(send);
    },
    dispose() { north.revoke(); south.revoke(); },
  };
}

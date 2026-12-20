/** Transfer just one invitation. Neither stdout nor an argument carries a bearer. */
import { readFileSync, writeFileSync } from 'node:fs';
import { verifyTicket } from './client.js';
import { parseCode, recoveryCode } from './recovery.js';
const [, , path, seat, out, code, ...rest] = process.argv;
if (!path || !seat || !out || rest.length || !['bank', 'quay', 'watch'].includes(seat))
  throw Error('usage: bun invite.ts private-tickets seat new-private-link [recovery-code]');
const ticket = verifyTicket(JSON.parse(readFileSync(path, 'utf8'))[seat]);
if (ticket.rules !== 1 && ticket.rules !== 2) throw Error('E_RULES');
const marker = code ? recoveryCode(parseCode(code, ticket.world, seat), ticket.world, seat) : '';
const fragment = [ticket.world, ticket.generation, ticket.invitation, marker, ticket.rules].join('.');
writeFileSync(out, `${ticket.origin}/#${fragment}\n`, { flag: 'wx', mode: 0o600 });
console.log('Private link written for one seat. Keep it out of logs and browser sync.');

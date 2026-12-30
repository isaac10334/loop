import { readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { connect, layout, saveDraft } from './client.mjs';

const [url, file, op, value] = process.argv.slice(2);
const lock = file + '.lock';
let locked = false;
try {
  if (!file || !op) throw Error('Expected URL FILE read|presence|draft|layout|share|accept|show [VALUE]');
  // One process per private desk file. Keep the last good copy on failed writes.
  writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
  locked = true;
  let state;
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT' || op !== 'read') throw error;
  }
  if (op === 'draft') state = saveDraft(state, readFileSync(0, 'utf8'));
  else if (op === 'layout') state = layout(state, value);
  else if (op !== 'show') state = await connect(url, process.env.LOOP_TOKEN)(state, op, value);
  const json = JSON.stringify(state);
  writeFileSync(lock, json);
  renameSync(lock, file);
  locked = false;
  console.log(json);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (locked) unlinkSync(lock);
}

// Package only the local kit. The ordinary site accepts this file through its picker.
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { packVm } from './vm-host-build';

console.log(await packVm(join(tmpdir(), 'loop-code-vm')));

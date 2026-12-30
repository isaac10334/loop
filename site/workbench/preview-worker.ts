import { preview } from './preview';
import type { Request } from './calculator';
import { version } from 'typescript';

self.onmessage = ({ data: { id, request } }: MessageEvent<{id:number, request:Request}>) => {
  try {
    if (request.language !== 'js' && request.language !== 'ts') throw Error('Expected JS or TS.');
    const outputs = preview(request.language, request.source, request.inputs);
    self.postMessage({ id, result: { outputs, tool: 'TypeScript ' + version } });
  } catch (error) { self.postMessage({ id, error: String(error) }); }
};

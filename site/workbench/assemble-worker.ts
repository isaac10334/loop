import { compileWat, validateCore, watVersion, watContract } from './wat';
import type { Request } from './calculator';

self.onmessage = async ({ data: { id, request } }: MessageEvent<{id:number, request:Request}>) => {
  try {
    const result = request.core ? await validateCore(request.core, request.inputs) : await compileWat(request.source, request.inputs);
    self.postMessage({ id, result: { ...result, contract: watContract, tool: 'Jco ' + watVersion } });
  } catch (error) { self.postMessage({ id, error: String(error) }); }
};

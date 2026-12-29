import type * as Scale from "./generated/typescript/interfaces/sample-measure-scale.js";
export const scale: typeof Scale = {
  double(value) {
    if (value > 0x7fffffff) throw value;
    return value * 2;
  }
};

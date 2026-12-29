import { api, inspectComponent, normalize } from './browser.mjs';

export function admitConsumer(bytes, sha256) {
  const {component, wit} = inspectComponent(bytes, sha256);
  const expected = `package root:component;
    world root {
      import ${api};
      export run: func(value: u32) -> result<u32, u32>;
    }
    package sample:measure@1.0.0 {
      interface scale { double: func(value: u32) -> result<u32, u32>; }
    }`;
  if (wit !== normalize(expected)) throw Error('Unexpected consumer world');
  return component;
}

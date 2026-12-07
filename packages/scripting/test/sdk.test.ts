import {test,expect} from 'bun:test';
import {createGuestSdk} from '../src/index.js';
test('a numeric range change crosses the existing JSON binding without serializing the callback', async () => {
  let frame = '', received: unknown;
  const sdk = createGuestSdk({
    invoke: async () => null,
    subscribe: async () => ({ next: async () => undefined, cancel() {} }),
    openSurface: async () => ({
      render: value => { frame = value; },
      nextEvent: async () => JSON.stringify({ revision: 0, sequence: 1, key: 'hours', type: 'change', value: 7 }),
      dispose() {},
    }),
  });
  await sdk.ui.render(sdk.ui.h('range', {
    key: 'hours', label: 'Hours', min: 0, max: 24, step: 1, value: 6,
    onChange: value => { received = value; },
  }));
  expect(JSON.parse(frame).root.value).toBe(6);
  expect(frame).not.toContain('onChange');
  await sdk.ui.update();
  expect(received).toBe(7);
  sdk.ui.dispose();
});

test('guest callbacks stay inside the SDK and JSX lists share keyed semantic updates',async()=>{
 const frames:string[]=[];let event:string|undefined,count=0;const sdk=createGuestSdk({invoke:async()=>null,subscribe:async()=>({next:async()=>undefined,cancel(){}}),openSurface:async()=>({render:value=>{frames.push(value);},nextEvent:async()=>event,dispose(){}})});
 const render=()=>sdk.ui.render(sdk.ui.h('column',{key:'root'},[sdk.ui.h('text',{key:'label'},count)],sdk.ui.h('button',{key:'button',label:'Increment',onActivate:async()=>{count++;await render();}})));
 await render();expect(frames[0]).not.toContain('onActivate');event=JSON.stringify({revision:0,sequence:1,key:'button',type:'activate'});await sdk.ui.update();expect(JSON.parse(frames[1]!).root.children[0].children[0].text).toBe('1');expect(JSON.parse(frames[1]!).revision).toBe(1);sdk.ui.dispose();
});

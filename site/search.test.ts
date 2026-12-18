import { expect, test } from 'bun:test';
import { RecordingSurface } from '@loop-kit/ui';
import { bindSearch, matches } from './search';

test('shared search preserves native routes while Loop narrows the scope',async () => {
  const entries = [
    {title:'Providers', text:'try a press', href:'guides/providers.html', group:'Guides'},
    {title:'Optical press', text:'press', href:'../playground/?example=press', group:'Playground'},
    {title:'Loop Kit 0.2.0', text:'press prints', href:'../blog/loop-kit-0-2-0/', group:'Blog'},
    {title:'Marketplace', text:'registry', href:'../marketplace/', group:'Explore'},
  ];
  expect(matches(entries,'press','All')[0]?.title).toBe('Optical press');
  expect(matches(entries,'press','Docs')).toEqual([entries[0]!]);
  expect(matches(entries,'registry','Marketplace')).toEqual([entries[3]!]);
  const surface = new RecordingSurface();
  let targets: string[] = [];
  const stop = bindSearch(surface, filter => { targets = matches(entries,'press',filter).map(result => result.href); });
  surface.event({revision:0,sequence:1,type:'activate',key:'find-Blog'});
  await Promise.resolve(); await Promise.resolve();
  expect(targets).toEqual(['../blog/loop-kit-0-2-0/']);
  await stop();
});

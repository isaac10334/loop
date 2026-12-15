import {test,expect} from 'bun:test';
import {Panel,proposePanel} from './panel';

test('bounded catalog preview, exact activation, update, rollback, disable and clean boot',async()=>{
  const panel=new Panel(false), receipt={task:'inspect',status:'ok',digest:'123',secret:'hidden'};
  const first=await panel.preview(proposePanel(false));
  expect(panel.project(receipt)).toBe('');
  expect(()=>panel.enable('other')).toThrow();
  panel.enable(first.sha256);
  expect(panel.project(receipt)).toBe('task: inspect\nstatus: ok');
  const second=await panel.preview(proposePanel(true));
  expect(()=>panel.enable(first.sha256)).toThrow();
  panel.enable(second.sha256);
  expect(panel.project(receipt)).toEndWith('digest: 123');
  panel.rollback(first.sha256);
  expect(panel.project(receipt)).not.toContain('digest');
  panel.disable(); expect(panel.project(receipt)).toBe('');
  for(const fields of [['secret'],['task','task'],['install']]) await expect(panel.preview(JSON.stringify({version:1,fields}))).rejects.toThrow();
  await expect(new Panel(true).preview(proposePanel(true))).rejects.toThrow();
});

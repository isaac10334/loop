/** Optional master artwork export. No browser dependency in the Pages build. */
import { resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
const module = process.env.PLAYWRIGHT_MODULE;
if (!module) throw Error('Set PLAYWRIGHT_MODULE to an existing Playwright Core entry point.');
const { chromium } = await import(module);
const art = resolve(import.meta.dirname,'../art.ts');
const source = stripTypeScriptTypes(await readFile(art,'utf8'));
const browser = await chromium.launch({ executablePath:process.env.CHROME_PATH });
try {
  const page = await browser.newPage();
  for (const screen of ['halftone','engraving']) {
    const data: string = await page.evaluate(async ({source,screen}:{source:string;screen:string}) => {
      const url = URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
      try {
        const { drawProof } = await import(url);
        const paper = document.createElement('canvas');
        paper.width=1200; paper.height=960;
        drawProof(paper,screen,0);
        return paper.toDataURL('image/webp',.86);
      } finally { URL.revokeObjectURL(url); }
    },{source,screen});
    if (!data.startsWith('data:image/webp;base64,')) throw Error('Browser lacks WebP export');
    const bytes = Buffer.from(data.split(',')[1]!,'base64');
    const path = resolve(import.meta.dirname, `../art/${screen}.webp`);
    if (process.argv.includes('--check')) {
      if (!bytes.equals(await readFile(path))) throw Error(`${screen} differs from the checked-in master`);
      console.log(screen,'unchanged');
    } else { await writeFile(path,bytes); console.log(screen,bytes.length); }
  }
} finally { await browser.close(); }

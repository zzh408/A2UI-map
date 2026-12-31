import {chromium} from '../.official-labs/samples/travel-a2ui/node_modules/playwright/index.mjs';
import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
const browser=await chromium.launch();
try {
 const page=await browser.newPage({viewport:{width:1350,height:880}});
 const base='http://127.0.0.1:18743/';
 await page.route('**/*',route=>route.request().url().startsWith(base)?route.continue():route.abort());
 await page.goto(base);
 await page.locator('.sample').waitFor();
 await page.locator('.chat__feed .a2-surface').nth(2).waitFor({state:'attached'});
 await page.locator('.sidebar__body .a2-surface').waitFor();
 const results=await page.evaluate(()=>({
   sample:document.querySelector('.sample').textContent,
   gate:document.querySelectorAll('.gate').length,
   chat:document.querySelectorAll('.chat__feed .a2-surface').length,
   side:document.querySelectorAll('.sidebar__body .a2-surface').length,
   status:document.querySelector('.statusbar').textContent
 }));
 assert.match(results.sample,/sample trip/i);
 assert.equal(results.gate,0);assert.ok(results.chat>=3);assert.equal(results.side,1);
 assert.match(results.status,/no turns yet/i);
 const commit=execFileSync('git',['-C','.official-labs','rev-parse','HEAD'],{encoding:'utf8'}).trim();
 const evidence={commit,browser:browser.version(),results};
 console.log(evidence);
 if(process.argv.includes('--verify')){
   assert.deepEqual(JSON.parse(readFileSync('checks/travel.json')),evidence);
   assert.equal(readFileSync('output/playwright/travel.png').readUInt32BE(16),1350);
 } else {
   writeFileSync('checks/travel.json',JSON.stringify(evidence,null,2));
   await page.screenshot({path:'output/playwright/travel.png'});
 }
} finally { await browser.close(); }

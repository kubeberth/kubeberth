// Run against a Vite server started from an isolated copy of web/ (including tests/).
// KUBEBERTH_GOVERNANCE_URL optionally selects that server; Playwright comes from the existing runtime.
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH || `${homedir()}/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs`).href);
import assert from 'node:assert/strict';
const browser=await chromium.launch({headless:true});
const usage={cpuRequestMilli:1000,memRequestBytes:1073741824,storageBytes:2147483648,runningPods:0,podCount:0};
const row={spaceId:'review-space',name:'Review space',clusterId:'cluster-a',teamId:'team-a',memberId:'owner-a',sleeping:true,sampledAt:'2026-12-18T02:00:00Z',usage,sleepingReduction:usage,missing:['activity_history'],candidates:[{kind:'unmounted_volume',resource:'reserved-volume',evidenceAt:'2026-12-18T02:00:00Z'}],monthlyEstimate:null,monthlySleepingReduction:null};
let cases=0;
try {
for(const lang of ['zh','en']) for(const dark of [false,true]) for(const width of [375,1440]) {
 const page=await browser.newPage({viewport:{width,height:1000}}); const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(({lang,dark})=>{localStorage.setItem('kb_lang',lang);document.addEventListener('DOMContentLoaded',()=>document.documentElement.classList.toggle('dark',dark));},{lang,dark});
 let fail=false;
 await page.route('**/api/v1/governance?*',async route=>{const url=new URL(route.request().url());if(fail)return route.fulfill({status:503,contentType:'application/json',body:'{}'});const priced=url.searchParams.get('cpuPrice')==='2';await route.fulfill({json:{sampledAt:row.sampledAt,spaces:[{...row,monthlyEstimate:priced?3658:null,monthlySleepingReduction:priced?3650:null}],hoursPerMonth:730}});});
 await page.goto(process.env.KUBEBERTH_GOVERNANCE_URL || 'http://127.0.0.1:5189/tests/governance.html');await page.getByRole('heading',{name:lang==='en'?'Resource governance and estimates':'资源治理与费用估算'}).waitFor();
 await page.getByRole('cell',{name:'Review space',exact:true}).waitFor();
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'page overflow');
 const fields=page.locator('input[type=number]');await fields.nth(0).fill('2');await fields.nth(1).fill('3');await fields.nth(2).fill('4');await page.getByRole('button').click();await page.getByRole('cell',{name:'3,658 / 3,650'}).waitFor();
 await page.locator('select').selectOption('member');await page.getByRole('cell',{name:'owner-a',exact:true}).waitFor();
 await page.locator('summary').click();const link=page.getByRole('link');assert.equal(await link.getAttribute('href'),'#/spaces/review-space');await page.getByText('reserved-volume',{exact:false}).waitFor();
 fail=true;await page.getByRole('button').click();await page.getByRole('alert').waitFor();assert.equal(await page.getByRole('link').count(),0,'failed snapshot must clear stale data');
 assert.deepEqual(errors,[]);await page.close();cases++;
}
console.log(`Passed ${cases} language/theme/viewport combinations, pricing, owner grouping, evidence links, errors and overflow.`);
}finally{await browser.close();}

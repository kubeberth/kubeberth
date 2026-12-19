// Run against a Vite server started from an isolated copy of web/ (including tests/).
// KUBEBERTH_GOVERNANCE_URL optionally selects that server; Playwright comes from the existing runtime.
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH || `${homedir()}/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs`).href);
import assert from 'node:assert/strict';
const browser=await chromium.launch({headless:true});
const sampledAt='2026-12-18T02:00:00Z';
const usage={cpuRequestMilli:1000,memRequestBytes:1073741824,pvcRequestBytes:2147483648,cpuActualMilli:120,memActualBytes:67108864,runningPods:1,podCount:1};
const row={spaceId:'review-space',name:'Review space',clusterId:'example-cluster',teamId:'example-team',memberId:'example-owner',sleeping:false,sampledAt,usage,metricsCoverage:{expectedPods:1,cpuMeasuredPods:1,memoryMeasuredPods:1,oldestSampleAt:sampledAt,newestSampleAt:sampledAt},missing:[],candidates:[{kind:'unmounted_volume',resource:'example-volume',evidenceAt:sampledAt}]};
const partial={...row,spaceId:'partial-space',name:'Partial space',usage:{...usage,cpuActualMilli:null,memActualBytes:null},metricsCoverage:{...row.metricsCoverage,expectedPods:2,cpuMeasuredPods:1,memoryMeasuredPods:0},missing:['cpu_metrics','memory_metrics'],candidates:[]};
let cases=0;
try {
 for(const lang of ['zh','en']) for(const dark of [false,true]) for(const width of [375,1440]) {
  const page=await browser.newPage({viewport:{width,height:1000}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(({lang,dark})=>{localStorage.setItem('kb_lang',lang);document.addEventListener('DOMContentLoaded',()=>document.documentElement.classList.toggle('dark',dark));},{lang,dark});
  let fail=false;let mode='mixed';
  await page.route('**/api/v1/governance?*',route=>fail?route.fulfill({status:503,json:{}}):route.fulfill({json:{sampledAt,spaces:mode==='missing'?[{...row,usage:Object.fromEntries(Object.keys(usage).map(k=>[k,null])),metricsCoverage:{expectedPods:null,cpuMeasuredPods:0,memoryMeasuredPods:0,oldestSampleAt:null,newestSampleAt:null},missing:['cluster_connection']}]:mode==='empty'?[{...row,usage:Object.fromEntries(Object.keys(usage).map(k=>[k,0])),metricsCoverage:{expectedPods:0,cpuMeasuredPods:0,memoryMeasuredPods:0,oldestSampleAt:null,newestSampleAt:null}}]:[row,partial],memberBasis:'space_owner'}}));
  await page.goto(process.env.KUBEBERTH_GOVERNANCE_URL || 'http://127.0.0.1:5189/tests/governance.html');
  await page.getByRole('heading',{name:lang==='en'?'Resource governance':'资源治理',exact:true}).waitFor();
  const complete=page.getByRole('article',{name:'Review space',exact:true});await complete.waitFor();
  assert((await complete.innerText()).includes('120m'));assert((await complete.innerText()).includes(lang==='en'?'1.00 Core':'1.00 核'));
  const incomplete=page.getByRole('article',{name:'Partial space',exact:true});assert.equal(await incomplete.locator('strong').filter({hasText:lang==='en'?'Unknown':'未知'}).count(),2);
  assert.equal(await page.locator('input').count(),0);assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'page overflow');
  await page.locator('select').selectOption('team');const grouped=page.getByRole('article',{name:'example-team',exact:true});await grouped.waitFor();
  assert.equal(await grouped.locator('strong').filter({hasText:lang==='en'?'Unknown':'未知'}).count(),2,'partial actual must not produce a grouped subtotal');
  assert((await grouped.innerText()).includes(lang==='en'?'2.00 Core':'2.00 核'));assert((await grouped.innerText()).includes('2/3 Pod'));
  await page.locator('select').selectOption('member');await page.getByRole('article',{name:'example-owner',exact:true}).waitFor();
  await page.locator('summary').click();assert.equal(await page.getByRole('link').first().getAttribute('href'),'#/spaces/review-space');
  mode='missing';await page.getByRole('button').click();await page.getByRole('article').waitFor();
  assert.equal(await page.getByRole('article').locator('strong').filter({hasText:lang==='en'?'Unknown':'未知'}).count(),2);
  mode='empty';await page.getByRole('button').click();await page.getByRole('article').waitFor();
  assert.equal(await page.getByRole('article').locator('strong').filter({hasText:lang==='en'?'Unknown':'未知'}).count(),0);
  assert((await page.getByRole('article').innerText()).includes('0m'));assert((await page.getByRole('article').innerText()).includes(lang==='en'?'No active pods (confirmed)':'无活动 Pod（已确认）'));
  fail=true;await page.getByRole('button').click();await page.getByRole('alert').waitFor();assert.equal(await page.getByRole('article').count(),0);
  assert.deepEqual(errors,[]);await page.close();cases++;
 }
 console.log(`Passed ${cases} language/theme/viewport combinations: requests versus actual, unknown coverage, grouped unknown propagation, owner grouping, evidence links and failures.`);
}finally{await browser.close();}

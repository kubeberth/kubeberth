// Dedicated Playwright regression for restored ResourceGovernance capabilities:
// space hard quotas, team total budgets, quick navigation actions, cluster node allocatable capacity,
// and opt-in creator workload attribution (without unauthorized eager requests or request-for-actual substitution).
// Run against a Vite server started from an isolated copy of web/ (including tests/).
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(
  pathToFileURL(
    process.env.PLAYWRIGHT_MODULE_PATH ||
      `${homedir()}/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs`
  ).href
);

const url = process.env.KUBEBERTH_GOVERNANCE_URL || 'http://127.0.0.1:5189/tests/governance.html';
const sampledAt = '2026-12-18T02:00:00Z';

const spaceCapped = {
  spaceId: 'order-dev',
  name: 'Order dev',
  namespace: 'dev-order',
  environment: 'dev',
  clusterId: 'cls-a',
  teamId: 'team-order',
  memberId: 'owner-wang',
  sleeping: false,
  sampledAt,
  quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '50Gi', maxPods: 30 },
  usage: {
    cpuRequestMilli: 1000,
    memRequestBytes: 1073741824,
    pvcRequestBytes: 2147483648,
    cpuActualMilli: 250,
    memActualBytes: 268435456,
    runningPods: 2,
    podCount: 2,
  },
  metricsCoverage: {
    expectedPods: 2,
    cpuMeasuredPods: 2,
    memoryMeasuredPods: 2,
    oldestSampleAt: sampledAt,
    newestSampleAt: sampledAt,
  },
  missing: [],
  candidates: [],
};

const spaceUncappedPartial = {
  ...spaceCapped,
  spaceId: 'order-test',
  name: 'Order test',
  namespace: 'test-order',
  environment: 'test',
  quota: {},
  usage: {
    ...spaceCapped.usage,
    cpuActualMilli: null,
    memActualBytes: null,
  },
  metricsCoverage: {
    expectedPods: 2,
    cpuMeasuredPods: 1,
    memoryMeasuredPods: 0,
    oldestSampleAt: sampledAt,
    newestSampleAt: sampledAt,
  },
  missing: ['cpu_metrics', 'memory_metrics'],
};

const browser = await chromium.launch({ headless: true });
let cases = 0;

try {
  for (const lang of ['zh', 'en']) {
    for (const dark of [false, true]) {
      for (const width of [375, 1440]) {
        const page = await browser.newPage({ viewport: { width, height: 1000 } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.addInitScript(
          ({ lang, dark }) => {
            localStorage.setItem('kb_lang', lang);
            document.addEventListener('DOMContentLoaded', () =>
              document.documentElement.classList.toggle('dark', dark)
            );
          },
          { lang, dark }
        );

        let teamCalls = 0;
        let usageCalls = 0;
        let failTeams = false;
        let failUsage = false;
        let liveMetrics = false;

        await page.route('**/api/v1/governance?*', (route) =>
          route.fulfill({
            json: {
              sampledAt,
              spaces: [spaceCapped, spaceUncappedPartial],
              clusters: [
                {
                  clusterId: 'cls-a',
                  clusterName: 'host-cluster',
                  nodeCount: 2,
                  allocatableCpuMilli: 8000,
                  allocatableMemBytes: 17179869184,
                  allocatablePods: 110,
                },
              ],
              memberBasis: 'space_owner',
            },
          })
        );

        await page.route('**/api/v1/teams*', (route) => {
          teamCalls += 1;
          if (failTeams) return route.fulfill({ status: 503, json: {} });
          return route.fulfill({
            json: {
              items: [
                {
                  id: 'team-order',
                  name: 'Order Team',
                  quota: { cpuLimit: '16', memoryLimit: '32Gi', storageLimit: '200Gi', maxPods: 80, maxSpaces: 6 },
                },
              ],
            },
          });
        });

        await page.route('**/api/v1/usage*', (route) => {
          usageCalls += 1;
          if (failUsage) return route.fulfill({ status: 403, json: { error: 'forbidden' } });
          return route.fulfill({
            json: {
              hasLiveMetrics: liveMetrics,
              total: {
                cpuRequestMilli: 500,
                cpuLimitMilli: 1000,
                cpuActualMilli: 0,
                memRequestBytes: 536870912,
                memLimitBytes: 1073741824,
                memActualBytes: 0,
                storageBytes: 1073741824,
                podCount: 1,
                runningPods: 1,
                workloadCount: 2,
              },
              teams: [],
              spaces: [],
              members: [
                {
                  memberId: 'creator-alice',
                  username: 'alice',
                  displayName: 'Alice Dev',
                  teamId: 'team-order',
                  teamName: 'Order Team',
                  usage: {
                    cpuRequestMilli: 500,
                    cpuLimitMilli: 1000,
                    cpuActualMilli: liveMetrics ? 180 : 0,
                    memRequestBytes: 536870912,
                    memLimitBytes: 1073741824,
                    memActualBytes: liveMetrics ? 134217728 : 0,
                    storageBytes: 1073741824,
                    podCount: 1,
                    runningPods: 1,
                    workloadCount: 2,
                  },
                },
              ],
            },
          });
        });

        await page.goto(url);
        await page
          .getByRole('heading', { name: lang === 'en' ? 'Resource governance' : '资源治理', exact: true })
          .waitFor();

        // 1. Initial mount (space grouping) must NOT fire eager /teams or /usage requests
        assert.equal(teamCalls, 0, 'must not call /api/v1/teams on space view mount');
        assert.equal(usageCalls, 0, 'must not call /api/v1/usage on space view mount');

        // 2. Space hard quotas + quick space entry link
        const cappedCard = page.getByRole('article', { name: 'Order dev', exact: true });
        await cappedCard.waitFor();
        const cappedText = await cappedCard.innerText();
        assert(cappedText.includes(lang === 'en' ? '4.00 Core' : '4.00 核'), 'CPU hard quota missing');
        assert(cappedText.includes('8.0 Gi'), 'Memory hard quota missing');
        assert(cappedText.includes('50.0 Gi'), 'PVC hard quota missing');
        assert(cappedText.includes('30'), 'Pod hard quota missing');
        assert.equal(
          await cappedCard.getByRole('link').first().getAttribute('href'),
          '#/spaces/order-dev'
        );

        const uncappedCard = page.getByRole('article', { name: 'Order test', exact: true });
        assert((await uncappedCard.innerText()).includes(lang === 'en' ? 'Unset' : '未设'));

        // 3. Owner grouping (space_owner) must NOT call /api/v1/usage and must keep space navigation
        await page.locator('select').selectOption('member');
        const ownerCard = page.getByRole('article', { name: 'owner-wang', exact: true });
        await ownerCard.waitFor();
        assert.equal(usageCalls, 0, 'space_owner grouping must not trigger /api/v1/usage');
        assert((await ownerCard.innerText()).includes('1/2'), 'partial space quota coverage must be explicit');

        // 4. Team grouping lazily fetches /api/v1/teams, shows team budget + partial space quotas + team link
        await page.locator('select').selectOption('team');
        const teamCard = page.getByRole('article', { name: 'Order Team', exact: true });
        await teamCard.waitFor();
        assert.equal(teamCalls, 1, 'team grouping should fetch /api/v1/teams once');
        const teamText = await teamCard.innerText();
        assert(teamText.includes(lang === 'en' ? '16.00 Core' : '16.00 核'), 'team CPU budget missing');
        assert(teamText.includes('32.0 Gi'), 'team memory budget missing');
        assert(teamText.includes('200 Gi'), 'team PVC budget missing');
        assert(teamText.includes('80'), 'team pod budget missing');
        assert.equal(await teamCard.getByRole('link').first().getAttribute('href'), '#/teams');
        // Partial actual metrics must still remain Unknown (2 <strong> elements)
        assert.equal(
          await teamCard.locator('strong').filter({ hasText: lang === 'en' ? 'Unknown' : '未知' }).count(),
          2
        );

        // Team read failure -> budget shows Unknown without crashing
        failTeams = true;
        await page.getByRole('button').click();
        const fallbackTeamCard = page.getByRole('article', { name: 'team-order', exact: true });
        await fallbackTeamCard.waitFor();
        assert(
          (await fallbackTeamCard.innerText()).includes(
            lang === 'en' ? 'Team budget: Unknown' : '团队预算: 未知'
          )
        );

        // 5. Creator workload attribution (secondary entry): never substitutes request for actual when live metrics are incomplete
        await page.locator('select').selectOption('creator');
        const creatorCard = page.getByRole('article', { name: 'Alice Dev', exact: true });
        await creatorCard.waitFor();
        assert.equal(usageCalls, 1, 'creator view should fetch /api/v1/usage on demand');
        const creatorText = await creatorCard.innerText();
        assert(creatorText.includes('500m'), 'creator requested CPU missing');
        assert.equal(
          await creatorCard.locator('strong').filter({ hasText: lang === 'en' ? 'Unknown' : '未知' }).count(),
          2,
          'creator actual usage must be Unknown when live metrics are absent/incomplete'
        );

        // Creator read failure / 403 -> explicit alert, 0 fabricated creator cards
        failUsage = true;
        await page.getByRole('button').click();
        await page.getByRole('alert').waitFor();
        assert.equal(await page.getByRole('article').count(), 0);

        // 6. Collapsible details: cluster node allocatable capacity + related ledger paths + zero overflow
        await page.locator('summary').click();
        const detailsText = await page.locator('details').innerText();
        assert(detailsText.includes('host-cluster'), 'cluster capacity name missing');
        assert(detailsText.includes(lang === 'en' ? '8.00 Core' : '8.00 核'), 'cluster allocatable CPU missing');
        assert(detailsText.includes('16.0 Gi'), 'cluster allocatable memory missing');
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `horizontal overflow at ${width}px`
        );

        assert.deepEqual(errors, []);
        await page.close();
        cases += 1;
      }
    }
  }
  console.log(
    `Passed ${cases} governance capability combinations: space hard quotas, team total budgets, quick links, cluster node capacity, and opt-in creator attribution honesty.`
  );
} finally {
  await browser.close();
}

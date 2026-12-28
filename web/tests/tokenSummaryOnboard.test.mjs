import assert from 'node:assert/strict';
import test from 'node:test';
import { computeOnboardProgress } from '../src/components/onboardState.ts';

const baseCluster = { id: 'c1', name: 'dev', env: 'dev', status: 'connected', poolConfig: {} };
const baseTeam = { id: 't1', name: 'Core' };
const space1 = { id: 'sp-1', clusterId: 'c1', teamId: 't1', name: 'api', namespace: 'dev-api' };
const space2 = { id: 'sp-2', clusterId: 'c1', teamId: 't1', name: 'web', namespace: 'dev-web' };

test('computeOnboardProgress uses tokenSummary scoped to spaces', () => {
  const res = computeOnboardProgress({
    zh: true,
    admin: true,
    clusters: [baseCluster],
    teams: [baseTeam],
    spaces: [space1],
    tokenSummary: {
      summary: true,
      total: 10,
      active: 7,
      expiringSoon: 1,
      expiringDays: 7,
      spaces: [
        { spaceId: 'sp-1', teamId: 't1', clusterId: 'c1', total: 4, active: 2, expiringSoon: 1 },
        { spaceId: 'sp-other', teamId: 't2', clusterId: 'c2', total: 6, active: 5, expiringSoon: 0 },
      ],
      expiringSamples: [],
      expiringTeamIds: ['t1'],
      generatedAt: '2026-12-27T00:00:00Z',
    },
    registries: [],
    gatewayStates: {},
  });
  const invite = res.steps.find((s) => s.id === 'invite-pack');
  assert.equal(invite.done, true);
  assert.match(invite.info, /2 个有效授权/);
});

test('computeOnboardProgress treats null tokenSummary as unknown state', () => {
  const res = computeOnboardProgress({
    zh: false,
    admin: true,
    clusters: [baseCluster],
    teams: [baseTeam],
    spaces: [space1, space2],
    tokenSummary: null,
    registries: [],
    gatewayStates: {},
  });
  const invite = res.steps.find((s) => s.id === 'invite-pack');
  assert.equal(invite.done, false);
  assert.match(invite.info, /Status unknown/);
});

test('computeOnboardProgress treats 0 active tokens (all revoked/expired) as not issued', () => {
  const res = computeOnboardProgress({
    zh: true,
    admin: true,
    clusters: [baseCluster],
    teams: [baseTeam],
    spaces: [space1],
    tokenSummary: {
      summary: true,
      total: 3,
      active: 0,
      expiringSoon: 0,
      expiringDays: 7,
      spaces: [{ spaceId: 'sp-1', teamId: 't1', clusterId: 'c1', total: 3, active: 0, expiringSoon: 0 }],
      expiringSamples: [],
      expiringTeamIds: [],
      generatedAt: '2026-12-27T00:00:00Z',
    },
    registries: [],
    gatewayStates: {},
  });
  const invite = res.steps.find((s) => s.id === 'invite-pack');
  assert.equal(invite.done, false);
  assert.match(invite.info, /邀请链接/);
});

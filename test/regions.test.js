import test from 'node:test';
import assert from 'node:assert/strict';
import { REGIONS, regionFromAddress, regionFromLdongCode, resolveRegion } from '../server/lib/regions.js';
import { needsDeploy } from '../scripts/needs-deploy.js';

test('광주·전남: 통합 뒤 코드(12)와 예전 코드·주소 모두 한 지역으로', () => {
  for (const code of ['12', '29', '46']) assert.equal(regionFromLdongCode(code), '광주·전남');
  assert.equal(resolveRegion({ lDongRegnCd: '12', addr1: '전남광주통합특별시 서구 상무누리로 30' }), '광주·전남');
  assert.equal(regionFromAddress('전남광주통합특별시 동구 문화전당로 38'), '광주·전남');
  assert.equal(regionFromAddress('광주광역시 동구 문화전당로 38'), '광주·전남');
  assert.equal(regionFromAddress('전라남도 여수시 돌산읍'), '광주·전남');
  assert.equal(regionFromAddress('경기도 광주시 남한산성면'), '경기'); // 경기도 광주시와 헷갈리지 않게
  assert.ok(REGIONS.includes('광주·전남'));
  assert.ok(!REGIONS.includes('광주') && !REGIONS.includes('전남'));
});

test('예약 배포: 오늘(한국 시간) 이미 만든 데이터면 건너뜀', () => {
  const now = new Date('2026-12-25T22:30:00Z'); // 한국 12월 26일 아침 7시 30분
  const check = (eventName, builtAt) => needsDeploy({ eventName, builtAt, now });
  assert.equal(check('schedule', '2026-12-25T18:50:00Z'), false); // 한국 26일 새벽에 배포됨
  assert.equal(check('schedule', '2026-12-25T14:50:00Z'), true); // 한국 25일 밤 데이터
  assert.equal(check('schedule', null), true); // 사이트 확인 실패
  // 오늘 데이터가 있어도, 고친 코드가 아직 안 올라갔으면 배포
  const builtAt = '2026-12-25T18:50:00Z';
  assert.equal(needsDeploy({ eventName: 'schedule', builtAt, siteCommit: 'old', commit: 'new', now }), true);
  assert.equal(needsDeploy({ eventName: 'schedule', builtAt, siteCommit: undefined, commit: 'new', now }), true);
  assert.equal(needsDeploy({ eventName: 'schedule', builtAt, siteCommit: 'new', commit: 'new', now }), false);
  assert.equal(check('push', '2026-12-25T18:50:00Z'), true);
  assert.equal(check('workflow_dispatch', '2026-12-25T18:50:00Z'), true);
});

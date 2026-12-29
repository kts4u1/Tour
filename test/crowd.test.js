import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CROWD_DAYS, CrowdUnavailableError, LEGACY_SIGUNGU, buildCrowdIndex, regionsWithoutData, crowdUsable, demoCrowd, fetchCrowd, normalizeName, sigunguList,
} from '../server/crowd.js';
import { addDays } from '../server/lib/dates.js';
import { normalizePlace } from '../server/normalize.js';

const PLACES = [
  { id: '1', typeId: '12', title: '간현관광지', sigungu: '51130' },
  { id: '2', typeId: '12', title: '소금산 그랜드밸리(출렁다리)', sigungu: '51130' },
  { id: '3', typeId: '12', title: '뮤지엄산', sigungu: '51130' },
  { id: '4', typeId: '12', title: '경포해변', sigungu: '51150' },
  { id: '5', typeId: '14', title: '강릉 경포대', sigungu: '51150' },
  { id: '6', typeId: '12', title: '이름만 있음', sigungu: null },
];

const row = (signguCd, tAtsNm, baseYmd, cnctrRate) => ({
  baseYmd, areaCd: signguCd.slice(0, 2), areaNm: '강원특별자치도', signguCd, signguNm: '', tAtsNm, cnctrRate,
});

test('이름 정리: 괄호·띄어쓰기·기호 무시', () => {
  assert.equal(normalizeName(' 소금산 그랜드밸리 (출렁다리) '), '소금산그랜드밸리');
  assert.equal(normalizeName('경포·해변'), '경포해변');
});

test('같은 시군구 안에서 이름으로 짝짓고 30일 배열로 저장', () => {
  const rows = [
    row('51130', '간현관광지', '20261201', '42.6'),
    row('51130', '간현관광지', '20261203', 100),
    row('51130', '소금산그랜드밸리', '20261201', 77), // 괄호 설명이 빠진 이름
    row('51150', '간현관광지', '20261201', 10), // 다른 시군구 → 연결 안 됨
    row('51150', '경포', '20261201', 50), // '경포해변'·'강릉경포대' 둘 다 품음 → 애매해서 연결 안 됨
    row('51130', '없는관광지', '20261201', 30),
    row('51130', '뮤지엄산', 'bad-date', 30),
  ];
  const { start, ids } = buildCrowdIndex(rows, PLACES);
  assert.equal(start, '20261201');
  assert.deepEqual(Object.keys(ids).sort(), ['1', '2']);
  assert.equal(ids['1'].length, CROWD_DAYS);
  assert.deepEqual(ids['1'].slice(0, 4), [43, null, 100, null]);
  assert.equal(ids['2'][0], 77);
});

test('시군구 목록은 5자리 코드만, 중복 없이 (예전 코드 추가 가능)', () => {
  assert.deepEqual(sigunguList(PLACES), [
    { areaCd: '51', signguCd: '51130' },
    { areaCd: '51', signguCd: '51150' },
  ]);
  const withLegacy = sigunguList(PLACES, LEGACY_SIGUNGU);
  assert.equal(withLegacy.length, 2 + LEGACY_SIGUNGU.length);
  assert.ok(withLegacy.some((a) => a.signguCd === '29170' && a.areaCd === '29'));
  assert.ok(withLegacy.some((a) => a.signguCd === '36110'));
});

test('코드가 바뀐 지역(광주·전남 통합, 세종)은 시·도 + 주소의 시군구 이름 + 관광지 이름으로 짝짓기', () => {
  const places = [
    // 통합 뒤 TourAPI: 새 코드, 주소는 '전남광주통합특별시', 지역은 '광주·전남'
    { id: 'g1', title: '광주호 호수생태원', addr: '전남광주통합특별시 북구 충효샘길 6', region: '광주·전남', sigungu: '53170' },
    { id: 'g2', title: '무등산국립공원', addr: '전남광주통합특별시 동구 지산동', region: '광주·전남', sigungu: '53110' },
    { id: 'j1', title: '증도', addr: '전남광주통합특별시 신안군 증도면', region: '광주·전남', sigungu: '53910' },
    // 다른 시·도의 같은 이름 '동구' → 연결되면 안 됨
    { id: 'b1', title: '초량이바구길', addr: '부산광역시 동구 초량동', region: '부산', sigungu: '26170' },
    // 세종: 시군구 코드 없음
    { id: 's1', title: '국립세종수목원', addr: '세종특별자치시 수목원로 136', region: '세종', sigungu: null },
    // 같은 지역에 같은 이름 둘 → 애매해서 연결 안 함
    { id: 'd1', title: '향교', addr: '전남광주통합특별시 나주시 교동', region: '광주·전남', sigungu: '53170' },
    { id: 'd2', title: '향교', addr: '전남광주통합특별시 나주시 교동길', region: '광주·전남', sigungu: '53171' },
  ];
  const r = (areaCd, signguCd, signguNm, tAtsNm, rate) => ({ baseYmd: '20261201', areaCd, signguCd, signguNm, tAtsNm, cnctrRate: rate });
  const { ids, stats } = buildCrowdIndex([
    r('29', '29170', '북구', '광주호호수생태원', 40),
    r('29', '29110', '동구', '무등산 국립공원', 70),
    r('46', '46910', '신안군', '증도', 20),
    r('29', '29110', '동구', '초량이바구길', 50), // 광주 동구 행 → 부산 관광지와 연결되면 안 됨
    r('36', '36110', '세종시', '국립세종수목원', 30),
    r('46', '46170', '나주시', '향교', 10),
  ], places);
  assert.deepEqual(Object.keys(ids).sort(), ['g1', 'g2', 'j1', 's1']);
  assert.equal(ids.g2[0], 70);
  assert.equal(stats.get('29').names.size, 3);
  assert.equal(stats.get('29').matched.size, 2);
});

test('TourAPI 관광지에서 법정동 시군구 코드 5자리 만들기', () => {
  assert.equal(normalizePlace({ contentid: 1, lDongRegnCd: '51', lDongSignguCd: '130' }).sigungu, '51130');
  assert.equal(normalizePlace({ contentid: 2, lDongRegnCd: '51' }).sigungu, null);
});

const ok = (items) => JSON.stringify({
  response: { header: { resultCode: '0000', resultMsg: 'OK' }, body: { items: items.length ? { item: items } : '', numOfRows: 1000, pageNo: 1, totalCount: items.length } },
});
const gatewayError = (code, msg) =>
  `<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg><returnAuthMsg>${msg}</returnAuthMsg><returnReasonCode>${code}</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>`;

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push(u);
    const { status = 200, body } = handler(u);
    return new Response(body, { status });
  };
  return { fetchImpl, calls };
}

const base = { serviceKey: 'k', apiBase: 'https://example.test/B551011/TatsCnctrRateService', mobileApp: 'Test', retries: 0, retryDelayMs: 1, log: () => {} };

test('첫 오퍼레이션 이름이 없으면 다음 이름으로, 시군구마다 받아서 연결', async () => {
  const { fetchImpl, calls } = mockFetch((u) => {
    const op = u.pathname.split('/').pop();
    if (op === 'tatsCnctrRatedList') return { status: 200, body: gatewayError('12', 'NO_OPENAPI_SERVICE_ERROR') };
    const sg = u.searchParams.get('signguCd');
    assert.equal(u.searchParams.get('areaCd'), sg.slice(0, 2));
    if (sg === '51130') return { body: ok([row('51130', '뮤지엄산', '20261201', 20), row('51130', '뮤지엄산', '20261202', 90)]) };
    return { body: JSON.stringify({ response: { header: { resultCode: '03', resultMsg: 'NO_DATA' } } }) };
  });
  const result = await fetchCrowd({ ...base, places: PLACES, fetchImpl });
  assert.equal(result.operation, 'tatsCnctrRateList');
  assert.deepEqual(result.ids['3'].slice(0, 3), [20, 90, null]);
  assert.equal(result.partial, false);
  assert.ok(calls.some((u) => u.searchParams.get('signguCd') === '51150'));
});

test('활용신청이 안 되어 있으면 not-applied (배포는 계속할 수 있게 구분)', async () => {
  const { fetchImpl } = mockFetch(() => ({ body: gatewayError('30', 'SERVICE_KEY_IS_NOT_REGISTERED_ERROR') }));
  await assert.rejects(
    fetchCrowd({ ...base, places: PLACES, fetchImpl }),
    (err) => err instanceof CrowdUnavailableError && err.reason === 'not-applied',
  );
});

const noData = JSON.stringify({ response: { header: { resultCode: '03', resultMsg: 'NO_DATA' } } });

test('하루 호출 한도에 걸리면 받은 데까지만 (partial)', async () => {
  const { fetchImpl } = mockFetch((u) => {
    const sg = u.searchParams.get('signguCd');
    if (sg === '51130') return { body: ok([row('51130', '간현관광지', '20261201', 33)]) };
    if (sg === '51150') return { body: gatewayError('22', 'LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR') };
    return { body: noData };
  });
  const result = await fetchCrowd({ ...base, places: PLACES, fetchImpl });
  assert.equal(result.partial, true);
  assert.equal(result.ids['1'][0], 33);
});

test('저장해 둔 예측은 남은 날이 7일 이상일 때만 다시 씀', () => {
  const crowd = { start: '20261201', ids: { 1: [1] } };
  assert.equal(crowdUsable(crowd, '20261201'), true);
  assert.equal(crowdUsable(crowd, addDays('20261201', CROWD_DAYS - 7)), true);
  assert.equal(crowdUsable(crowd, addDays('20261201', CROWD_DAYS - 6)), false);
  assert.equal(crowdUsable(crowd, '20261130'), false);
  assert.equal(crowdUsable(null, '20261201'), false);
});

test('데모 혼잡도: 관광지마다 30일, 최댓값 100', () => {
  const { start, ids } = demoCrowd(PLACES, '20261201');
  assert.equal(start, '20261201');
  assert.equal(ids['1'].length, CROWD_DAYS);
  assert.equal(Math.max(...ids['1']), 100);
  assert.ok(ids['1'].every((v) => v >= 0 && v <= 100));
});

test('관광지가 많은데 예측이 하나도 없는 시·도만 골라냄', () => {
  const places = [
    ...Array.from({ length: 60 }, (_, i) => ({ id: `j${i}`, region: '광주·전남' })),
    ...Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, region: '서울' })),
    ...Array.from({ length: 10 }, (_, i) => ({ id: `x${i}`, region: '세종' })), // 적어서 제외
    { id: 'e1', region: '기타' },
  ];
  assert.deepEqual(regionsWithoutData(places, { s3: [1] }), ['광주·전남']);
});

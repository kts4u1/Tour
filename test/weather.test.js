import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../server/food/service.js';
import { compactForecast, createKma, latestBase, summarizeForecast, toGrid } from '../server/weather/kma.js';
import { createDemoWeatherService, createWeatherService, handleWeatherRequest } from '../server/weather/service.js';

const SEOUL = { lat: 37.5665, lng: 126.978 };
const params = (o) => new URLSearchParams(o);

test('위경도 → 기상청 격자 (공식 격자표)', () => {
  assert.deepEqual(toGrid(37.5665, 126.978), { nx: 60, ny: 127 }); // 서울
  assert.deepEqual(toGrid(35.1796, 129.0756), { nx: 98, ny: 76 }); // 부산
  assert.deepEqual(toGrid(35.1595, 126.8526), { nx: 58, ny: 74 }); // 광주
});

test('발표 시각: 발표 15분 뒤부터, 새벽 2시 전에는 전날 23시', () => {
  const at = (iso, back) => latestBase(new Date(iso), back);
  assert.deepEqual(at('2026-12-29T17:10:00Z'), { date: '20261229', time: '2300' }); // 한국 02:10
  assert.deepEqual(at('2026-12-29T17:16:00Z'), { date: '20261230', time: '0200' });
  assert.deepEqual(at('2026-12-30T03:00:00Z'), { date: '20261230', time: '1100' });
  assert.deepEqual(at('2026-12-29T17:16:00Z', 1), { date: '20261229', time: '2300' }); // 하나 전 발표
});

/** 날짜별 [하늘, 강수형태, 강수확률] 로 한 시간 간격 응답 만들기 */
function items(plan, { from = '', extremes = {} } = {}) {
  const out = [];
  for (const [date, [sky, pty, pop, wetHours]] of Object.entries(plan)) {
    for (let h = 0; h < 24; h++) {
      const time = `${String(h).padStart(2, '0')}00`;
      if (date + time < from) continue;
      const wet = pty && (!wetHours || wetHours.includes(h)) ? pty : 0;
      for (const [category, value] of [['TMP', h - 5], ['SKY', sky], ['PTY', wet], ['POP', pop], ['REH', 60]]) {
        out.push({ category, fcstDate: date, fcstTime: time, fcstValue: String(value) });
      }
      out.push({ category: 'PCP', fcstDate: date, fcstTime: time, fcstValue: '강수없음' });
    }
    if (extremes[date]) {
      out.push({ category: 'TMN', fcstDate: date, fcstTime: '0600', fcstValue: String(extremes[date][0]) });
      out.push({ category: 'TMX', fcstDate: date, fcstTime: '1500', fcstValue: String(extremes[date][1]) });
    }
  }
  return out;
}

test('예보 요약: 지금 날씨, 낮 기준 날짜별 날씨, 비 오는 날 표시', () => {
  const data = compactForecast(items(
    { 20261230: [1, 0, 10], 20261231: [4, 3, 80], 20270101: [3, 1, 60, [9]], 20270102: [1, 0, 0] },
    { from: '202612301200', extremes: { 20261231: [-7, 1] } },
  ).filter((i) => !(i.fcstDate === '20270102' && i.fcstTime > '1200'))); // 마지막 날은 낮 일부만
  const { now, days } = summarizeForecast(data, new Date('2026-12-30T04:30:00Z')); // 한국 13:30
  assert.deepEqual(now, { at: '202612301300', temp: 8, kind: 'clear', label: '맑음', pop: 10 });
  assert.deepEqual(days.map((d) => [d.date, d.label, d.dry]), [
    ['20261230', '맑음', true],
    ['20261231', '눈', false],
    ['20270101', '한때 비', false],
  ]);
  assert.deepEqual([days[0].min, days[0].max], [null, null]); // 오늘은 발표값이 없으면 비워 둠
  assert.deepEqual([days[1].min, days[1].max], [-7, 1]);
  assert.deepEqual([days[2].min, days[2].max], [-5, 18]);
  const evening = summarizeForecast(data, new Date('2026-12-30T11:30:00Z')).days; // 한국 20:30
  assert.deepEqual([evening[0].night, evening[1].night], [true, undefined]);
  assert.equal(summarizeForecast(data, new Date('2027-01-05T00:00:00Z')), null); // 지난 예보는 쓰지 않음
});

const body = (list, code = '00') => JSON.stringify({ response: { header: { resultCode: code, resultMsg: 'x' }, body: { items: { item: list }, totalCount: list.length } } });

function setup({ reply, at = '2026-12-30T04:30:00Z' }) {
  const calls = [];
  const jobs = [];
  const clock = { now: new Date(at) };
  const service = createWeatherService({
    serviceKey: 'k%2B1', store: createMemoryStore(), now: () => clock.now, gate: { until: 0 }, pending: new Map(),
    background: (promise) => jobs.push(promise),
    fetchImpl: async (url) => {
      const u = new URL(url);
      calls.push(u.searchParams);
      const { status = 200, text } = reply(u.searchParams, calls.length);
      return new Response(text, { status });
    },
  });
  return { service, calls, clock, jobs };
}
const plan = { 20261230: [1, 0, 0], 20261231: [1, 0, 0], 20270101: [3, 0, 20] };

test('같은 칸은 발표 때마다 한 번만 받고, 새 발표는 저장된 예보를 먼저 보여 준 뒤 뒤에서 받음', async () => {
  const { service, calls, clock, jobs } = setup({
    reply: (q) => ({ text: body(items(plan, q.get('base_time') === '0200' ? { extremes: { 20261230: [-6, 4] } } : { from: '202612301200' })) }),
  });
  const [first] = await Promise.all([handleWeatherRequest(service, params(SEOUL)), service.get({ lat: 37.567, lng: 126.979 })]); // 같은 칸 동시 요청
  assert.equal(first.body.available, true);
  assert.deepEqual(calls.map((q) => q.get('base_time')), ['1100', '0200']);
  assert.deepEqual([calls[0].get('serviceKey'), calls[0].get('nx'), calls[0].get('ny'), calls[0].get('dataType')], ['k+1', '60', '127', 'JSON']);

  await service.get(SEOUL);
  assert.equal(calls.length, 2);
  assert.equal(jobs.length, 0);

  clock.now = new Date('2026-12-30T05:30:00Z'); // 14시 발표 뒤
  assert.equal((await service.get(SEOUL)).base, '202612301100'); // 기다리지 않고 저장된 예보
  await Promise.all(jobs);
  const later = await service.get(SEOUL);
  assert.equal(later.base, '202612301400');
  assert.deepEqual(calls.map((q) => q.get('base_time')), ['1100', '0200', '1400']); // 최저·최고는 저장해 둔 값
  assert.equal(later.days[0].min, -6);
});

test('오늘 최저·최고: 새벽 발표값보다 기온이 더 내려가거나 오르면 맞춤, 앞날은 발표값 그대로', () => {
  const data = compactForecast(items({ 20261230: [1, 0, 0], 20261231: [1, 0, 0] }, { from: '202612301200', extremes: { 20261230: [9, 11], 20261231: [-3, 2] } }));
  const { days } = summarizeForecast(data, new Date('2026-12-30T04:30:00Z')); // 12시 7도 ~ 23시 18도
  assert.deepEqual([days[0].min, days[0].max], [7, 18]);
  assert.deepEqual([days[1].min, days[1].max], [-3, 2]);
});

test('연결이 끊기면 한 번 더 시도', async () => {
  const { service, calls } = setup({
    reply: (q, n) => (n === 1 ? { status: 503, text: 'busy' } : { text: body(items(plan, { extremes: { 20261230: [-6, 4] } })) }),
  });
  assert.equal((await service.get(SEOUL)).days.length, 3);
  assert.ok(calls.filter((q) => q.get('base_time') === '1100').length === 2);
});

test('응답이 늦으면 새 요청을 하나 더 보내 먼저 온 답을 씀', async () => {
  let calls = 0;
  const forecast = createKma({
    serviceKey: 'k', hedgeMs: 5, timeoutMs: 200,
    fetchImpl: (url, { signal }) => {
      calls += 1;
      if (calls > 1) return Promise.resolve(new Response(body(items(plan))));
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))); // 응답 없음
    },
  });
  const started = Date.now();
  assert.ok((await forecast({ nx: 60, ny: 127, date: '20261230', time: '1100' })).length > 0);
  assert.equal(calls, 2);
  assert.ok(Date.now() - started < 150);
});

test('아직 안 올라온 발표면 바로 전 발표로', async () => {
  const { service, calls } = setup({
    reply: (q) => ({ text: q.get('base_time') === '1100' ? body([], '03') : body(items(plan, { extremes: { 20261230: [-6, 4] } })) }),
  });
  assert.equal((await service.get(SEOUL)).days.length, 3);
  assert.deepEqual(calls.map((q) => q.get('base_time')), ['1100', '0200', '0800']);
});

test('활용신청 전이면 숨기도록 알리고, 5분 동안 다시 묻지 않음', async () => {
  const { service, calls, clock } = setup({ reply: () => ({ status: 403, text: 'Forbidden' }) });
  assert.deepEqual((await handleWeatherRequest(service, params(SEOUL))).body, { available: false, reason: 'not-applied' });
  assert.equal(calls.length, 2); // 최신 발표 + 새벽 발표
  await handleWeatherRequest(service, params({ lat: 35.16, lng: 126.85 }));
  assert.equal(calls.length, 2);
  clock.now = new Date(clock.now.getTime() + 6 * 60 * 1000);
  await handleWeatherRequest(service, params(SEOUL));
  assert.equal(calls.length, 4);
});

test('기상청이 실패하면 저장해 둔 예보를 씀, 저장한 것도 없으면 숨김', async () => {
  let down = false;
  const { service, clock } = setup({ reply: () => (down ? { status: 500, text: 'oops' } : { text: body(items(plan, { extremes: { 20261230: [-6, 4] } })) }) });
  await service.get(SEOUL);
  down = true;
  clock.now = new Date('2026-12-30T16:00:00Z'); // 12시간 넘게 지난 예보
  assert.equal((await service.get(SEOUL)).stale, true);
  assert.deepEqual((await handleWeatherRequest(service, params({ lat: 35.16, lng: 126.85 }))).body, { available: false, reason: 'error' });
});

test('잘못된 좌표는 400, 예시 날씨는 demo 표시', async () => {
  const demo = createDemoWeatherService({ now: () => new Date('2026-12-30T04:30:00Z') });
  assert.equal((await handleWeatherRequest(demo, params({ lat: 0, lng: 0 }))).status, 400);
  assert.equal((await handleWeatherRequest(demo, params({}))).status, 400);
  const { body: b } = await handleWeatherRequest(demo, params(SEOUL));
  assert.equal(b.demo, true);
  assert.deepEqual(b.days.map((d) => d.dry), [true, true, false, true, true]);
});

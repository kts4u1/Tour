// 화면 코드 중 DOM 없이 확인할 수 있는 부분
import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshot } from '../public/js/favorites.js';
import { newYearSunriseDate, sunTimes } from '../public/js/sun.js';
import { fmtRange } from '../public/js/util.js';

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

test('일출 시각: 한국천문연구원 2027년 새해 발표와 1분 이내', () => {
  const cases = [
    ['독도', 37.2426, 131.8597, '07:26'],
    ['울산 간절곶', 35.359, 129.36, '07:31'],
    ['부산', 35.1796, 129.0756, '07:32'],
    ['광주', 35.1595, 126.8526, '07:41'],
    ['서울', 37.5665, 126.978, '07:47'],
  ];
  for (const [name, lat, lng, expected] of cases) {
    const { rise, set } = sunTimes('20270101', lat, lng);
    assert.ok(Math.abs(minutes(rise) - minutes(expected)) <= 1, `${name} ${rise} (발표 ${expected})`);
    assert.ok(minutes(set) > minutes('17:00') && minutes(set) < minutes('17:45'));
  }
});

test('일출 시각: 여름은 이르고, 이상한 값은 null', () => {
  const { rise, set } = sunTimes('20260621', 37.5665, 126.978);
  assert.ok(Math.abs(minutes(rise) - minutes('05:11')) <= 1);
  assert.ok(Math.abs(minutes(set) - minutes('19:57')) <= 1);
  assert.equal(sunTimes('20260621', null, 126.9), null);
  assert.equal(sunTimes('2026-06-21', 37.5, 126.9), null);
});

test('새해 첫 해돋이는 12월 20일부터 1월 1일까지만', () => {
  assert.equal(newYearSunriseDate('20261219'), null);
  assert.equal(newYearSunriseDate('20261229'), '20270101');
  assert.equal(newYearSunriseDate('20270101'), '20270101');
  assert.equal(newYearSunriseDate('20270102'), null);
});

test('행사 기간: 올해가 아닌 날짜에만 연도', () => {
  assert.equal(fmtRange('20261203', '20270101', '20261229'), '12.3(목) ~ 2027.1.1(금)');
  assert.equal(fmtRange('20270102', '20270102', '20261229'), '2027.1.2(토) 하루');
  assert.equal(fmtRange('20261001', '20261011', '20261005'), '10.1(목) ~ 10.11(일)');
});

test('찜 저장 내용: 금방 바뀌는 영업 여부는 빼고, 필요한 것만', () => {
  const food = snapshot('food', {
    id: '1', name: '식당', kind: 'restaurant', label: '한식', lat: 35, lng: 126, distanceM: 120, category: '음식점 > 한식',
    info: { rating: { score: 4.5, count: 10 }, quality: 4.2, tasty: true, open: { code: 'OPEN', text: '영업 중' }, menu: [], closed: false },
  }, 1000);
  assert.equal(food.t, 'food');
  assert.equal(food.savedAt, 1000);
  assert.equal(food.info.rating.score, 4.5);
  assert.equal('open' in food.info, false);
  assert.equal('distanceM' in food, false);
  assert.equal(snapshot('food', { id: '2', info: undefined }).info, null); // 평점을 받기 전에 찜한 경우

  const event = snapshot('tour', { id: '9', typeId: '15', title: '축제', start: '20270101', end: '20270102', distanceKm: 3 });
  assert.equal(event.end, '20270102');
  assert.equal('distanceKm' in event, false);
});

test('나들이 추천 날: 비 안 오는 날 중 덜 붐비는 날, 혼잡도가 없으면 맑은 날', async () => {
  // weather.js 는 화면 요소를 찾으면서 시작하므로 빈 document 로 대신함
  globalThis.document = { getElementById: () => null };
  const { pickBestDay } = await import('../public/js/weather.js');
  delete globalThis.document;
  const days = [
    { date: '20261229', kind: 'clear', dry: true, night: true },
    { date: '20261230', kind: 'overcast', dry: true },
    { date: '20261231', kind: 'rain', dry: false },
    { date: '20270101', kind: 'clear', dry: true },
  ];
  const crowd = new Map([['20261229', 5], ['20261230', 30], ['20261231', 10], ['20270101', 90]]);
  assert.deepEqual([pickBestDay(days, crowd).day.date, pickBestDay(days, crowd).by], ['20261230', 'crowd']);
  assert.deepEqual([pickBestDay(days).day.date, pickBestDay(days).by], ['20270101', 'sky']);
  assert.equal(pickBestDay(days.map((d) => ({ ...d, dry: false }))), null);
  // 모두 맑으면 겨울엔 덜 추운 날, 여름엔 덜 더운 날
  const clear = (max) => max.map((m, i) => ({ date: `2027010${i + 1}`, kind: 'clear', dry: true, max: m }));
  assert.equal(pickBestDay(clear([-8, -4, -2])).day.date, '20270103');
  assert.equal(pickBestDay(clear([35, 29, 33])).day.date, '20270102');
});

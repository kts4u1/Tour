// 날씨 서비스 (Node 서버와 Cloudflare Worker 공통)
//
// 같은 5km 칸에서는 예보가 새로 발표될 때(3시간마다)만 기상청에서 받고, 저장해 둔 것을 함께 씁니다.
// 날씨는 있으면 좋은 정보라, 활용신청 전이거나 오류가 나면 { available: false } 로 답하고 화면에서 숨깁니다.
import { todayKST } from '../lib/dates.js';
import { isKoreanCoord } from '../lib/geo.js';
import { TourApiError } from '../tourApi.js';
import { compactForecast, createKma, latestBase, summarizeForecast, toGrid } from './kma.js';

const AUTH_CODES = new Set(['20', '30', '31', '32']); // 활용신청 안 됨 / 키 문제
const AUTH_RETRY_MS = 5 * 60 * 1000; // 활용신청 전이면 5분에 한 번만 다시 확인
const isNoData = (err) => err.code === '03' || /NO_DATA/.test(err.message);

const sharedGate = { until: 0 };

export function createWeatherService({ serviceKey, store, apiBase, fetchImpl, now = () => new Date(), gate = sharedGate }) {
  const forecast = createKma({ serviceKey, apiBase, fetchImpl });

  async function fetchFresh(grid, base, cached) {
    let items;
    try {
      items = await forecast({ ...grid, ...base });
    } catch (err) {
      if (!isNoData(err)) throw err;
      items = await forecast({ ...grid, ...latestBase(now(), 1) }); // 아직 안 올라왔으면 바로 전 발표로
    }
    const fresh = compactForecast(items);
    if (!fresh.slots.length) throw new TourApiError('기상청 응답에 예보가 없습니다.', { code: '03' });

    // 오늘의 최저·최고는 이른 발표에만 들어 있어서, 저장해 둔 값이나 새벽 2시 발표에서 채움
    const today = todayKST(now());
    const merge = (from) => {
      if (from?.[today]) fresh.extremes[today] = { ...from[today], ...fresh.extremes[today] };
    };
    const complete = () => fresh.extremes[today]?.min != null && fresh.extremes[today]?.max != null;
    merge(cached?.extremes);
    if (!complete() && base.date === today && base.time !== '0200') {
      try {
        merge(compactForecast(await forecast({ ...grid, date: today, time: '0200' })).extremes);
      } catch {
        /* 없으면 오늘 최저·최고만 비워 둠 */
      }
    }
    return { base: base.date + base.time, ...fresh };
  }

  return {
    async get({ lat, lng }) {
      const grid = toGrid(lat, lng);
      const key = `w1:${grid.nx}:${grid.ny}`;
      const base = latestBase(now());
      const cached = await store.get(key);
      if (cached?.base === base.date + base.time) return { ...summarizeForecast(cached, now()), base: cached.base };
      try {
        if (gate.until > now().getTime()) throw new TourApiError('기상청 API 활용신청이 필요합니다.', { code: '30' });
        const fresh = await fetchFresh(grid, base, cached);
        await store.put(key, fresh).catch((err) => console.warn('[weather] 저장 실패:', err.message));
        return { ...summarizeForecast(fresh, now()), base: fresh.base };
      } catch (err) {
        if (err instanceof TourApiError && AUTH_CODES.has(String(err.code)) && gate.until <= now().getTime()) gate.until = now().getTime() + AUTH_RETRY_MS;
        const old = cached && summarizeForecast(cached, now());
        if (old) return { ...old, base: cached.base, stale: true };
        throw err;
      }
    },
  };
}

/** GET /api/weather?lat=&lng= */
export async function handleWeatherRequest(service, searchParams) {
  const lat = parseFloat(searchParams.get('lat'));
  const lng = parseFloat(searchParams.get('lng'));
  if (!isKoreanCoord(lat, lng)) return { status: 400, body: { error: '위치 좌표가 올바르지 않습니다.' } };
  if (!service) return { status: 200, body: { available: false, reason: 'off' } };
  try {
    const weather = await service.get({ lat, lng });
    if (!weather.now) return { status: 200, body: { available: false, reason: 'no-data' } };
    return { status: 200, body: { available: true, demo: Boolean(service.demo), ...weather } };
  } catch (err) {
    if (!(err instanceof TourApiError)) throw err;
    const reason = AUTH_CODES.has(String(err.code)) ? 'not-applied' : 'error';
    if (reason === 'error') console.warn('[weather]', err.message);
    return { status: 200, body: { available: false, reason } };
  }
}

/** 예시 날씨: 오늘 맑음, 내일 구름, 모레 비, 글피 맑음 */
export function createDemoWeatherService({ now = () => new Date() } = {}) {
  return {
    demo: true,
    async get() {
      const slots = [];
      const start = new Date(now().getTime() + 9 * 3600e3);
      start.setUTCHours(0, 0, 0, 0);
      const pattern = [[1, 0, 0], [3, 0, 20], [4, 1, 80], [1, 0, 0], [3, 0, 30]];
      for (let i = 0; i < pattern.length * 24; i++) {
        const at = new Date(start.getTime() + i * 3600e3).toISOString().replace(/[-T:]/g, '').slice(0, 12);
        const [sky, pty, pop] = pattern[Math.floor(i / 24)];
        slots.push([at, Math.round(4 - 6 * Math.cos((((i % 24) - 3) / 24) * 2 * Math.PI)), sky, pty, pop]);
      }
      return { ...summarizeForecast({ slots, extremes: { [slots[0][0].slice(0, 8)]: { min: -2, max: 10 } } }, now()), base: 'demo' };
    },
  };
}

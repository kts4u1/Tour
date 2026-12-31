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

const STALE_OK_MS = 12 * 60 * 60 * 1000; // 이 안에 발표된 예보면 먼저 보여 주고 뒤에서 새로 받음

const sharedGate = { until: 0 };
const sharedPending = new Map(); // 같은 칸을 동시에 여러 번 받지 않도록

const baseTime = (base) => Date.UTC(+base.slice(0, 4), +base.slice(4, 6) - 1, +base.slice(6, 8), +base.slice(8, 10)) - 9 * 60 * 60 * 1000;

/**
 * background(promise): 응답을 보낸 뒤에도 끝까지 처리할 일을 맡김 (Cloudflare 는 ctx.waitUntil)
 */
export function createWeatherService({
  serviceKey, store, apiBase, fetchImpl, now = () => new Date(), gate = sharedGate, pending = sharedPending, background = () => {},
}) {
  const forecast = createKma({ serviceKey, apiBase, fetchImpl });

  async function fetchFresh(grid, base, cached) {
    const today = todayKST(now());
    // 오늘의 최저·최고는 이른 발표에만 들어 있어서, 저장해 둔 값이 없으면 새벽 2시 발표도 함께 받음
    const known = cached?.extremes?.[today];
    const needsEarly = base.date === today && base.time !== '0200' && (known?.min == null || known?.max == null);
    const [items, early] = await Promise.all([
      forecast({ ...grid, ...base }).catch((err) => {
        if (!isNoData(err)) throw err;
        return forecast({ ...grid, ...latestBase(now(), 1) }); // 아직 안 올라왔으면 바로 전 발표로
      }),
      needsEarly ? forecast({ ...grid, date: today, time: '0200' }).catch(() => []) : [],
    ]);
    const fresh = compactForecast(items);
    if (!fresh.slots.length) throw new TourApiError('기상청 응답에 예보가 없습니다.', { code: '03' });
    const extremes = { ...compactForecast(early).extremes[today], ...known, ...fresh.extremes[today] };
    if (Object.keys(extremes).length) fresh.extremes[today] = extremes;
    return { base: base.date + base.time, ...fresh };
  }

  function refresh(key, grid, base, cached) {
    const id = `${key}@${base.date}${base.time}`;
    if (!pending.has(id)) {
      const job = (async () => {
        if (gate.until > now().getTime()) throw new TourApiError('기상청 API 활용신청이 필요합니다.', { code: '30' });
        try {
          const fresh = await fetchFresh(grid, base, cached);
          await store.put(key, fresh).catch((err) => console.warn('[weather] 저장 실패:', err.message));
          return fresh;
        } catch (err) {
          if (err instanceof TourApiError && AUTH_CODES.has(String(err.code))) gate.until = now().getTime() + AUTH_RETRY_MS;
          throw err;
        }
      })().finally(() => pending.delete(id));
      pending.set(id, job);
    }
    return pending.get(id);
  }

  return {
    async get({ lat, lng }) {
      const grid = toGrid(lat, lng);
      const key = `w1:${grid.nx}:${grid.ny}`;
      const base = latestBase(now());
      const cached = await store.get(key);
      if (cached?.base === base.date + base.time) return { ...summarizeForecast(cached, now()), base: cached.base };

      const old = cached && summarizeForecast(cached, now());
      const job = refresh(key, grid, base, cached);
      if (old && now().getTime() - baseTime(cached.base) < STALE_OK_MS) {
        background(job.catch((err) => console.warn('[weather] 새 예보를 받지 못함:', err.message)));
        return { ...old, base: cached.base };
      }
      try {
        const fresh = await job;
        return { ...summarizeForecast(fresh, now()), base: fresh.base };
      } catch (err) {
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

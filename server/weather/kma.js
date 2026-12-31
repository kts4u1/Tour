// 기상청 단기예보 조회서비스 (VilageFcstInfoService_2.0 / getVilageFcst)
// 문서: https://www.data.go.kr/data/15084084/openapi.do
//
// - 전국을 5km 격자(nx, ny)로 나눠 예보를 줍니다. 위경도는 toGrid 로 바꿉니다.
// - 하루 8번(02·05·08·11·14·17·20·23시) 발표하고, 약 10분 뒤부터 조회할 수 있습니다.
import { addDays, todayKST } from '../lib/dates.js';
import { TourApiError, normalizeServiceKey, parseResponse } from '../tourApi.js';

export const KMA_BASE = 'https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0';

const RAD = Math.PI / 180;
const KST_MS = 9 * 60 * 60 * 1000;

/** 위경도 → 기상청 격자 (람베르트 정각원추도법, 기상청 활용가이드의 변환식) */
export function toGrid(lat, lng) {
  const re = 6371.00877 / 5; // 지구 반지름 / 격자 간격(km)
  const slat1 = 30 * RAD;
  const slat2 = 60 * RAD;
  const half = (v) => Math.tan(Math.PI * 0.25 + v * 0.5);
  const sn = Math.log(Math.cos(slat1) / Math.cos(slat2)) / Math.log(half(slat2) / half(slat1));
  const sf = (half(slat1) ** sn * Math.cos(slat1)) / sn;
  const ro = (re * sf) / half(38 * RAD) ** sn;
  const ra = (re * sf) / half(lat * RAD) ** sn;
  const theta = (lng - 126) * RAD * sn;
  return { nx: Math.floor(ra * Math.sin(theta) + 43 + 0.5), ny: Math.floor(ro - ra * Math.cos(theta) + 136 + 0.5) };
}

/** 지금 조회할 수 있는 가장 최근 발표 시각. back 만큼 이전 발표로 */
export function latestBase(now = new Date(), back = 0) {
  // 발표 15분 뒤부터 조회 (자료가 올라오는 시간 여유)
  const kst = new Date(now.getTime() + KST_MS - 15 * 60 * 1000 - back * 3 * 60 * 60 * 1000);
  const slot = Math.floor((kst.getUTCHours() - 2) / 3); // 02시 = 0, 05시 = 1 …
  const date = kst.toISOString().slice(0, 10).replaceAll('-', '');
  if (slot < 0) return { date: addDays(date, -1), time: '2300' };
  return { date, time: `${String(2 + slot * 3).padStart(2, '0')}00` };
}

export function createKma({ serviceKey, apiBase = KMA_BASE, fetchImpl = (...args) => fetch(...args), timeoutMs = 10000, hedgeMs = 4500 }) {
  const key = normalizeServiceKey(serviceKey);
  async function once({ nx, ny, date, time }) {
    const query = new URLSearchParams({ pageNo: '1', numOfRows: '1500', dataType: 'JSON', base_date: date, base_time: time, nx: String(nx), ny: String(ny) });
    let res;
    let text;
    try {
      res = await fetchImpl(`${apiBase}/getVilageFcst?serviceKey=${encodeURIComponent(key)}&${query}`, { signal: AbortSignal.timeout(timeoutMs) });
      text = await res.text();
    } catch (err) {
      throw new TourApiError(`기상청에 연결하지 못했습니다: ${err.message}`, { code: 'NETWORK' });
    }
    // 활용신청 전이면 상태 코드만 401/403 으로 오고 본문이 제각각이라 먼저 확인
    if (res.status === 401 || res.status === 403) throw new TourApiError(`기상청 API 접근 거부 (HTTP ${res.status})`, { code: '30', status: res.status });
    return parseResponse(text, res.status).items;
  }
  const retryable = (err) => err.code === 'NETWORK' || err.status >= 500;

  // 보통 3~4초면 답이 오는데 가끔 아예 응답이 없어서, 늦어지면 새 요청을 하나 더 보내 먼저 온 답을 씀
  return async function forecast(params) {
    const first = once(params);
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, hedgeMs, { late: true });
    });
    const outcome = await Promise.race([first.then((items) => ({ items }), (err) => ({ err })), late]);
    clearTimeout(timer);
    if (outcome.items) return outcome.items;
    if (outcome.err) {
      if (!retryable(outcome.err)) throw outcome.err;
      return once(params);
    }
    try {
      return await Promise.any([first, once(params)]);
    } catch (all) {
      throw all.errors.find((err) => !retryable(err)) || all.errors[0];
    }
  };
}

/** 응답 행(시각 × 항목)을 저장용으로 줄임: { slots: [[시각, 기온, 하늘, 강수형태, 강수확률]], extremes: { 날짜: { min, max } } } */
export function compactForecast(items) {
  const byTime = new Map();
  const extremes = {};
  for (const it of items) {
    const value = Number(it.fcstValue);
    if (!Number.isFinite(value)) continue;
    const date = String(it.fcstDate);
    if (it.category === 'TMN' || it.category === 'TMX') {
      (extremes[date] ??= {})[it.category === 'TMN' ? 'min' : 'max'] = value;
      continue;
    }
    if (!['TMP', 'SKY', 'PTY', 'POP'].includes(it.category)) continue;
    const at = date + String(it.fcstTime).padStart(4, '0');
    if (!byTime.has(at)) byTime.set(at, {});
    byTime.get(at)[it.category] = value;
  }
  const slots = [...byTime]
    .filter(([, v]) => v.TMP != null && v.TMP > -90 && v.TMP < 90)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([at, v]) => [at, v.TMP, v.SKY ?? 1, v.PTY ?? 0, v.POP ?? 0]);
  return { slots, extremes };
}

// 하늘상태 1 맑음 · 3 구름많음 · 4 흐림 / 강수형태 1 비 · 2 비·눈 · 3 눈 · 4 소나기
const SKY = { 1: ['clear', '맑음'], 3: ['cloudy', '구름많음'], 4: ['overcast', '흐림'] };
const WET = { 1: ['rain', '비'], 2: ['sleet', '비·눈'], 3: ['snow', '눈'], 4: ['shower', '소나기'] };
const describe = (sky, pty) => WET[pty] || SKY[sky] || SKY[1];

/** 가장 많이 나온 값 (같으면 큰 값) */
function mostCommon(values) {
  const count = new Map();
  for (const v of values) count.set(v, (count.get(v) || 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
}

/**
 * 그날의 최저·최고 기온. 앞날은 기상청 발표값(아침 최저·낮 최고)을 그대로 씀.
 * 오늘은 새벽에 발표한 값이라, 지금보다 기온이 더 내려가거나 오르면 거기에 맞춤.
 * 발표값이 없으면 오늘은 비워 두고(지나간 시간을 모름), 앞날은 시간별 기온에서 구함.
 */
function range(published, temps, isToday) {
  const pick = (value, fn) => (value == null ? (isToday ? null : fn(...temps)) : isToday ? fn(value, ...temps) : value);
  return { min: pick(published?.min, Math.min), max: pick(published?.max, Math.max) };
}

/** 저장해 둔 예보에서 지금 날씨와 날짜별 낮(9~18시) 날씨 만들기 */
export function summarizeForecast({ slots, extremes = {} }, now = new Date()) {
  const today = todayKST(now);
  const hour = new Date(now.getTime() + KST_MS).getUTCHours();
  const nowAt = `${today}${String(hour).padStart(2, '0')}00`;
  const current = slots.filter((s) => s[0] <= nowAt).at(-1) || slots[0];
  // 너무 오래된 예보면 쓰지 않음
  if (!current || slots.at(-1)[0] < nowAt) return null;

  const dates = [...new Set(slots.map((s) => s[0].slice(0, 8)))].filter((d) => d >= today);
  const days = [];
  for (const date of dates) {
    const all = slots.filter((s) => s[0].startsWith(date));
    const isToday = date === today;
    const h = (s) => Number(s[0].slice(8, 10));
    let day = all.filter((s) => h(s) >= 9 && h(s) <= 18 && (!isToday || h(s) >= hour));
    const night = isToday && !day.length; // 저녁 7시부터는 남은 밤 날씨
    if (night) day = all.filter((s) => h(s) >= hour);
    // 마지막 날은 낮 시간이 일부만 있을 수 있어서 제외
    if (!day.length || (!isToday && (day.length < 3 || h(day.at(-1)) < 15))) continue;
    const wet = day.filter((s) => s[3] > 0);
    const pop = Math.max(...day.map((s) => s[4]));
    const [kind, name] = describe(mostCommon(day.map((s) => s[2])), wet.length ? mostCommon(wet.map((s) => s[3])) : 0);
    const temps = all.map((s) => s[1]);
    days.push({
      date,
      kind,
      label: wet.length && wet.length * 3 <= day.length ? `한때 ${name}` : name,
      pop,
      dry: !wet.length && pop < 60,
      ...(night ? { night: true } : {}),
      ...range(extremes[date], temps, isToday),
    });
  }
  const [kind, label] = describe(current[2], current[3]);
  return { now: { at: current[0], temp: current[1], kind, label, pop: current[4] }, days };
}

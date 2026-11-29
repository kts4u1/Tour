// 관광지 혼잡도 예측
//
// 한국관광공사 "관광지 집중률 방문자 추이 예측 정보"(TatsCnctrRateService)는 관광지별로 오늘부터 30일 동안의
// 예상 집중률을 줍니다 (그 기간에 가장 붐비는 날 = 100, KT 이동통신 데이터 기반).
// 관광지를 이름으로만 구분하므로, 같은 시군구 안에서 이름이 맞는 TourAPI 관광지와 짝지어 저장합니다.
//
// 저장 형식 (dist/data/crowd.json): { start: 'YYYYMMDD', builtAt, ids: { [관광지 id]: [집중률, ...] } }
//   ids 의 배열은 start 날짜부터 하루씩, 값이 없는 날은 null
import { addDays, daysBetween, isYmd } from './lib/dates.js';
import { TourApiError, createTourApi } from './tourApi.js';

export const CROWD_DAYS = 30;
// 공개된 명세에 오퍼레이션 이름이 없어서, 알려진 이름을 차례로 시도합니다.
export const CROWD_OPERATIONS = ['tatsCnctrRatedList', 'tatsCnctrRateList'];

const AUTH_CODES = new Set(['20', '30', '31', '32']); // 활용신청 안 됨 / 키 문제
const DAILY_LIMIT = '22'; // 하루 호출 한도
const PER_SECOND_LIMIT = '23'; // 초당 호출 한도 (잠깐 쉬었다 다시)
const isNoData = (err) => err.code === '03' || /NO_DATA/.test(err.message);

export class CrowdUnavailableError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'CrowdUnavailableError';
    this.reason = reason; // 'not-applied' | 'limit' | 'no-operation' | 'no-data'
  }
}

/** 이름 비교용: 괄호 안 설명, 띄어쓰기, 기호를 빼고 소문자로 */
export function normalizeName(name) {
  return String(name ?? '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .replace(/[\s·.,:'"`~!@#$%^&*_+=|\\/<>?-]/g, '')
    .toLowerCase();
}

function rateOf(row) {
  const value = Number(row.cnctrRate ?? row.cnctrRt ?? row.rate);
  return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null;
}

/**
 * API 응답 행(관광지 × 날짜)을 TourAPI 관광지 id 기준 30일 배열로 바꿉니다.
 * places: [{ id, title, sigungu: '51130' }]
 */
export function buildCrowdIndex(rows, places, { days = CROWD_DAYS } = {}) {
  const bySigungu = new Map();
  for (const p of places) {
    if (!p.sigungu) continue;
    const key = normalizeName(p.title);
    if (key.length < 2) continue;
    if (!bySigungu.has(p.sigungu)) bySigungu.set(p.sigungu, []);
    bySigungu.get(p.sigungu).push({ id: p.id, key });
  }

  const matchCache = new Map();
  function match(sigungu, name) {
    const cacheKey = `${sigungu}|${name}`;
    if (matchCache.has(cacheKey)) return matchCache.get(cacheKey);
    const list = bySigungu.get(sigungu) || [];
    const key = normalizeName(name);
    let found = key.length >= 2 ? list.find((p) => p.key === key) : null;
    // "OO관광지" ↔ "OO 관광지(OO동)" 처럼 한쪽이 다른 쪽을 품는 경우 (짧은 이름 오인을 막으려 3글자 이상)
    if (!found && key.length >= 3) {
      const candidates = list.filter((p) => p.key.length >= 3 && (p.key.includes(key) || key.includes(p.key)));
      if (candidates.length === 1) found = candidates[0];
    }
    const id = found ? found.id : null;
    matchCache.set(cacheKey, id);
    return id;
  }

  const byId = new Map();
  let start = null;
  for (const row of rows) {
    const date = String(row.baseYmd ?? '').trim();
    const rate = rateOf(row);
    const sigungu = String(row.signguCd ?? '').trim();
    if (!isYmd(date) || rate == null || !sigungu) continue;
    const id = match(sigungu, row.tAtsNm);
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, new Map());
    byId.get(id).set(date, rate);
    if (!start || date < start) start = date;
  }
  if (!start) return { start: null, ids: {} };

  const ids = {};
  for (const [id, dates] of byId) {
    const series = Array.from({ length: days }, (_, i) => dates.get(addDays(start, i)) ?? null);
    if (series.some((v) => v != null)) ids[id] = series;
  }
  return { start, ids };
}

/** 관광지가 있는 시군구 목록: [{ areaCd: '51', signguCd: '51130' }] */
export function sigunguList(places) {
  const set = new Set(places.map((p) => p.sigungu).filter((s) => /^\d{5}$/.test(s || '')));
  return [...set].sort().map((signguCd) => ({ areaCd: signguCd.slice(0, 2), signguCd }));
}

async function mapLimit(values, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < values.length) {
      const i = next++;
      await fn(values[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
}

/**
 * 시군구마다 집중률 예측을 받아 관광지와 짝지은 결과를 돌려줍니다.
 * 활용신청이 안 되어 있거나 오퍼레이션을 못 찾으면 CrowdUnavailableError.
 */
export async function fetchCrowd({ serviceKey, apiBase, mobileApp, places, fetchImpl, retries = 2, retryDelayMs = 2000, log = console.log }) {
  const api = createTourApi({ serviceKey, apiBase, mobileApp, fetchImpl, retries, retryDelayMs });
  const areas = sigunguList(places);
  if (areas.length === 0) throw new CrowdUnavailableError('관광지에 시군구 코드가 없습니다.', 'no-data');

  async function list(operation, area) {
    try {
      return await api.listAll(operation, area, { pageSize: 1000, concurrency: 1 });
    } catch (err) {
      if (!(err instanceof TourApiError) || String(err.code) !== PER_SECOND_LIMIT) throw err;
      await new Promise((r) => setTimeout(r, retryDelayMs));
      return api.listAll(operation, area, { pageSize: 1000, concurrency: 1 });
    }
  }

  // 1) 첫 시군구로 오퍼레이션 이름과 활용신청 여부 확인
  let operation = null;
  let lastError = null;
  const rows = [];
  for (const candidate of CROWD_OPERATIONS) {
    try {
      rows.push(...(await list(candidate, areas[0])));
      operation = candidate;
      break;
    } catch (err) {
      if (!(err instanceof TourApiError)) throw err;
      if (AUTH_CODES.has(String(err.code))) {
        throw new CrowdUnavailableError(`활용신청이 필요합니다 (${err.message})`, 'not-applied');
      }
      if (String(err.code) === DAILY_LIMIT) throw new CrowdUnavailableError(err.message, 'limit');
      if (isNoData(err)) {
        operation = candidate; // 이 시군구만 자료가 없음
        break;
      }
      lastError = err; // 없는 오퍼레이션 등: 다음 이름으로
    }
  }
  if (!operation) {
    throw new CrowdUnavailableError(`오퍼레이션을 찾지 못했습니다 (${CROWD_OPERATIONS.join(', ')}: ${lastError?.message})`, 'no-operation');
  }

  // 2) 나머지 시군구 (한도에 걸리면 받은 데까지만)
  let calls = 1;
  let limited = false;
  let failed = 0;
  await mapLimit(areas.slice(1), 2, async (area) => {
    if (limited) return;
    try {
      calls += 1;
      rows.push(...(await list(operation, area)));
    } catch (err) {
      if (err instanceof TourApiError && String(err.code) === DAILY_LIMIT) limited = true;
      else if (!(err instanceof TourApiError && isNoData(err))) failed += 1; // 자료 없는 시군구는 그냥 건너뜀
    }
  });

  const index = buildCrowdIndex(rows, places);
  const matched = Object.keys(index.ids).length;
  const names = new Set(rows.map((r) => `${r.signguCd}|${r.tAtsNm}`)).size;
  log(`  혼잡도: ${operation} · 시군구 ${areas.length}곳 중 ${calls}곳 조회${limited ? ' (호출 한도로 중단)' : ''}` +
    `${failed ? `, 실패 ${failed}` : ''} · 관광지 ${names}곳 중 ${matched}곳 연결`);
  if (rows[0]) log(`  혼잡도 응답 필드: ${Object.keys(rows[0]).join(', ')}`);
  return { ...index, operation, partial: limited };
}

/** 저장해 둔 예측을 오늘 기준으로 계속 써도 되는지 (며칠 지나면 앞부분만 잘라 씀) */
export function crowdUsable(crowd, today, { minDays = 7 } = {}) {
  if (!crowd?.start || !crowd.ids || !isYmd(crowd.start)) return false;
  const offset = daysBetween(crowd.start, today);
  return offset >= 0 && CROWD_DAYS - offset >= minDays;
}

// ===== 데모 =====

function seeded(seed) {
  let s = seed % 2147483647 || 1;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}

/** 예시 데이터: 주말에 붐비고 평일에 한산한 30일 패턴 */
export function demoCrowd(places, today) {
  const ids = {};
  for (const p of places) {
    if (!['12', '14', '28'].includes(p.typeId)) continue;
    const rand = seeded(Number(p.id) || 7);
    const base = 25 + rand() * 25;
    const raw = Array.from({ length: CROWD_DAYS }, (_, i) => {
      const date = addDays(today, i);
      const day = new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8))).getUTCDay();
      const weekend = day === 0 || day === 6 ? 35 + rand() * 25 : 0;
      return base + weekend + rand() * 18;
    });
    const max = Math.max(...raw);
    ids[p.id] = raw.map((v) => Math.round((v / max) * 100));
  }
  return { start: today, ids };
}

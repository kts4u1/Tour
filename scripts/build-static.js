// Cloudflare 배포용 파일(dist/) 만들기
//
//   npm run build:static                 TOUR_API_KEY 가 있으면 실제 데이터, 없으면 예시 데이터
//   npm run build:static -- --require-key 키가 없으면 실패 (GitHub Actions 에서 사용)
//
// 만드는 것
//   dist/            화면 파일(public/) + 지도 라이브러리
//   dist/core/       브라우저에서 반경 검색·월별 행사를 계산하는 공용 코드 (server/ 에서 복사)
//   dist/data/       전국 관광지·행사 데이터 (TourAPI 에서 받음)
//                    crowd.json: 관광지 혼잡도 예측 (활용신청이 되어 있을 때만, 하루 한 번 받고 같은 날은 다시 씀)
//   dist/_headers    보안 헤더
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PLACE_TYPES } from '../server/catalog.js';
import { ROOT_DIR, loadConfig, loadEnvFile } from '../server/config.js';
import { CROWD_FORMAT, CrowdUnavailableError, crowdUsable, demoCrowd, fetchCrowd, regionsWithoutData } from '../server/crowd.js';
import { DEMO_PLACES, buildDemoFestivals } from '../server/demo/data.js';
import { SECURITY_HEADERS } from '../server/headers.js';
import { monthRange, shiftMonth, todayKST } from '../server/lib/dates.js';
import { normalizeFestival, normalizePlace, uniqueById } from '../server/normalize.js';
import { encodeFestivals, encodePlaces } from '../server/staticData.js';
import { createTourApi } from '../server/tourApi.js';

const OUT = path.join(ROOT_DIR, 'dist');
// dist/data 파일 형식이 바뀌면 올림 (예전 형식의 데이터를 새 화면에 쓰지 않도록)
const DATA_FORMAT = 1;
// 지난 몇 달치 행사까지 담을지 (이달의 행사 화면에서 이전 달 보기용)
const FESTIVAL_HISTORY_MONTHS = 6;
// 브라우저에서 import 하는 공용 코드 (Node 전용 모듈을 쓰지 않는 파일만)
const CORE_FILES = ['services.js', 'catalog.js', 'staticData.js', 'lib/dates.js', 'lib/geo.js', 'lib/regions.js'];

const requireKey = process.argv.includes('--require-key');
loadEnvFile();
const config = loadConfig();
const demo = config.mode === 'demo';

if (demo && requireKey) {
  console.error('TOUR_API_KEY 가 없습니다. GitHub 저장소 Settings › Secrets and variables › Actions 에 TOUR_API_KEY 를 등록하세요.');
  process.exit(1);
}

const today = todayKST();
const ym = { year: Number(today.slice(0, 4)), month: Number(today.slice(4, 6)) };
const historyStart = shiftMonth(ym.year, ym.month, -FESTIVAL_HISTORY_MONTHS);
const festivalsFrom = monthRange(historyStart.year, historyStart.month).start;

async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data));
  const { size } = await fs.stat(file);
  console.log(`  ${path.relative(ROOT_DIR, file)}  ${(size / 1024).toFixed(0)}KB`);
}

async function loadLiveData() {
  // GitHub Actions 에서 잠깐 연결이 끊겨도 배포가 실패하지 않도록 여러 번 다시 시도
  const api = createTourApi({ serviceKey: config.serviceKey, apiBase: config.apiBase, mobileApp: config.mobileApp, retries: 5, retryDelayMs: 5000 });
  console.log(`TourAPI 에서 ${festivalsFrom} 이후 행사를 받는 중...`);
  const festivals = uniqueById(
    (await api.listAll('searchFestival2', { eventStartDate: festivalsFrom, arrange: 'A' }, { pageSize: 500 })).map(normalizeFestival),
  );
  const places = {};
  for (const typeId of PLACE_TYPES) {
    console.log(`TourAPI 에서 관광타입 ${typeId} 전국 목록을 받는 중...`);
    const raw = await api.listAll('areaBasedList2', { contentTypeId: typeId, arrange: 'A' }, { pageSize: 1000 });
    places[typeId] = uniqueById(raw.map(normalizePlace)).filter((p) => p.lat != null);
  }
  return { festivals, places };
}

function loadDemoData() {
  console.log('TOUR_API_KEY 가 없어 예시 데이터로 만듭니다 (데모).');
  const places = {};
  for (const typeId of PLACE_TYPES) places[typeId] = DEMO_PLACES.filter((p) => p.typeId === typeId);
  return { festivals: buildDemoFestivals(today).filter((f) => f.end >= festivalsFrom), places };
}

const CROWD_REASONS = {
  'not-applied': '공공데이터포털에서 "관광지 집중률 방문자 추이 예측 정보" 활용신청이 필요합니다',
  limit: '오늘 호출 한도를 넘었습니다',
  'no-operation': 'API 주소를 찾지 못했습니다',
  'no-data': '연결된 관광지가 없습니다',
};

/** 지금 배포된 사이트의 혼잡도 파일 (같은 날 다시 배포할 때 API 를 또 부르지 않으려고) */
async function previousCrowd() {
  const site = process.env.SITE_URL;
  if (!site) return null;
  try {
    const res = await fetch(new URL('/data/crowd.json', site), { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.start && data.ids && typeof data.ids === 'object' ? data : null;
  } catch {
    return null;
  }
}

/** 혼잡도 예측은 있으면 좋은 정보라, 어떤 오류가 나도 배포는 계속합니다. */
async function loadCrowd(places) {
  const all = Object.values(places).flat();
  // 다시 쓸 때도 '데이터 없는 시·도'는 지금 관광지 목록으로 다시 계산
  const reuse = (crowd) => ({ ...crowd, noData: regionsWithoutData(all, crowd.ids) });
  const previous = await previousCrowd();
  if (previous?.date === today && previous.v === CROWD_FORMAT) {
    console.log(`혼잡도 예측: 오늘 받은 것을 다시 씀 (관광지 ${Object.keys(previous.ids).length}곳)`);
    return { crowd: reuse(previous), status: 'ok' };
  }
  console.log('혼잡도 예측을 받는 중...');
  const apiBase = process.env.CROWD_API_BASE ||
    (/KorService2\/?$/.test(config.apiBase) ? config.apiBase.replace(/KorService2\/?$/, 'TatsCnctrRateService') : 'https://apis.data.go.kr/B551011/TatsCnctrRateService');
  let reason;
  try {
    const result = await fetchCrowd({ serviceKey: config.serviceKey, apiBase, mobileApp: config.mobileApp, places: all });
    if (Object.keys(result.ids).length > 0) {
      const crowd = { v: CROWD_FORMAT, date: today, start: result.start, ids: result.ids, noData: result.noData };
      return { crowd, status: result.partial ? 'partial' : 'ok' };
    }
    reason = 'no-data';
  } catch (err) {
    reason = err instanceof CrowdUnavailableError ? err.reason : 'error';
    console.log(`  혼잡도 예측 건너뜀: ${CROWD_REASONS[reason] || '알 수 없는 오류'} (${err.message})`);
  }
  if (previous && crowdUsable(previous, today)) {
    console.log(`  지난번 혼잡도 예측(${previous.start})을 계속 씀`);
    return { crowd: reuse(previous), status: 'kept' };
  }
  return { crowd: null, status: reason };
}

/** 지금 사이트에 올라가 있는 데이터 파일 그대로 (없거나 형식이 다르면 null) */
async function siteData() {
  const site = process.env.SITE_URL;
  if (!site) return null;
  const read = async (name) => {
    const res = await fetch(new URL(`/data/${name}`, site), { signal: AbortSignal.timeout(30000) });
    if (!res.ok || !/json/.test(res.headers.get('content-type') || '')) throw new Error(`${name} HTTP ${res.status}`);
    return res.json();
  };
  try {
    const meta = await read('meta.json');
    if (meta.demo || (meta.format ?? 1) !== DATA_FORMAT) return null;
    const names = ['festivals.json', ...PLACE_TYPES.map((t) => `places-${t}.json`), ...(meta.crowd?.count ? ['crowd.json'] : [])];
    return { meta, files: Object.fromEntries(await Promise.all(names.map(async (name) => [name, await read(name)]))) };
  } catch (err) {
    console.log(`  지금 사이트의 데이터를 가져오지 못함: ${err.message}`);
    return null;
  }
}

/** 화면 파일, 지도 라이브러리, 공용 코드, 보안 헤더 */
async function writeShell() {
  await fs.rm(OUT, { recursive: true, force: true });
  await fs.cp(path.join(ROOT_DIR, 'public'), OUT, { recursive: true });

  const require = createRequire(import.meta.url);
  const leafletDist = path.dirname(require.resolve('leaflet/dist/leaflet.js'));
  await fs.cp(leafletDist, path.join(OUT, 'vendor', 'leaflet'), { recursive: true });

  for (const file of CORE_FILES) {
    await fs.mkdir(path.dirname(path.join(OUT, 'core', file)), { recursive: true });
    await fs.copyFile(path.join(ROOT_DIR, 'server', file), path.join(OUT, 'core', file));
  }

  const securityLines = Object.entries(SECURITY_HEADERS).map(([k, v]) => `  ${k}: ${v}`).join('\n');
  await fs.writeFile(
    path.join(OUT, '_headers'),
    `/*\n${securityLines}\n\n/data/*\n  Cache-Control: public, max-age=600\n\n/vendor/*\n  Cache-Control: public, max-age=604800\n`,
  );
}

const commit = process.env.GITHUB_SHA || null;

/**
 * 코드를 고쳐서 배포하는데 공공데이터포털이 안 되면, 지금 사이트의 데이터로 배포합니다.
 * 데이터를 만든 시각(builtAt)은 그대로 두어서, 다음 예약 실행 때 새 데이터를 다시 받습니다.
 * 예약 실행은 새 데이터를 받는 것이 목적이라 그대로 실패하게 둡니다.
 */
async function deployWithSiteData(reason) {
  if (process.env.GITHUB_EVENT_NAME === 'schedule') return false;
  console.log(`${reason}\n새 데이터를 받지 못해, 지금 사이트에 있는 데이터로 배포합니다.`);
  const site = await siteData();
  if (!site) return false;
  await writeShell();
  for (const [name, data] of Object.entries(site.files)) await writeJson(path.join(OUT, 'data', name), data);
  await writeJson(path.join(OUT, 'data', 'meta.json'), { ...site.meta, commit });
  console.log(`\n완료: dist/ (지금 사이트의 데이터, ${site.meta.builtAt} 에 만든 것)`);
  return true;
}

async function main() {
  // 데이터를 먼저 받아서, 실패하면 아무것도 바꾸지 않고 끝냄 (배포도 되지 않음)
  let loaded;
  try {
    loaded = demo ? loadDemoData() : await loadLiveData();
  } catch (err) {
    if (await deployWithSiteData(err.message)) return;
    throw err;
  }
  const { festivals, places } = loaded;
  if (!demo && festivals.length === 0 && Object.values(places).every((list) => list.length === 0)) {
    throw new Error('TourAPI 에서 받은 데이터가 하나도 없습니다.');
  }
  const { crowd, status: crowdStatus } = demo
    ? { crowd: { date: today, ...demoCrowd(Object.values(places).flat(), today) }, status: 'demo' }
    : await loadCrowd(places);

  await writeShell();
  const builtAt = new Date().toISOString();
  console.log('데이터 파일:');
  await writeJson(path.join(OUT, 'data', 'festivals.json'), { from: festivalsFrom, rows: encodeFestivals(festivals) });
  for (const typeId of PLACE_TYPES) {
    await writeJson(path.join(OUT, 'data', `places-${typeId}.json`), { typeId, rows: encodePlaces(places[typeId]) });
  }
  if (crowd) await writeJson(path.join(OUT, 'data', 'crowd.json'), crowd);
  const counts = Object.fromEntries(PLACE_TYPES.map((t) => [t, places[t].length]));
  const crowdMeta = { status: crowdStatus, count: crowd ? Object.keys(crowd.ids).length : 0, start: crowd?.start ?? null };
  await writeJson(path.join(OUT, 'data', 'meta.json'), { format: DATA_FORMAT, demo, builtAt, commit, festivalsFrom, festivals: festivals.length, places: counts, crowd: crowdMeta });

  console.log(`\n완료: dist/ (${demo ? '예시 데이터' : '실제 데이터'}, 행사 ${festivals.length}개, ` +
    `관광지 ${counts[12]} · 문화시설 ${counts[14]} · 레포츠 ${counts[28]}, 혼잡도 예측 ${crowdMeta.count}곳)`);
}

main().catch((err) => {
  console.error(`\n빌드 실패: ${err.message}`);
  process.exit(1);
});

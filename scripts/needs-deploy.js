// GitHub Actions: 예약 실행 때 오늘 배포가 필요한지 확인
//
// 공공데이터포털 연결이 끊겨 배포가 실패하는 날이 있어서 하루에 여러 번 예약해 두었습니다.
// 지금 사이트의 데이터가 오늘(한국 시간) 만든 것이면 건너뛰고, 아니면 배포합니다.
// 표준 출력: needed=true | needed=false  ($GITHUB_OUTPUT 에 그대로 붙임)
import { pathToFileURL } from 'node:url';
import { todayKST } from '../server/lib/dates.js';

/** eventName: 'schedule' 이 아니면(push, 직접 실행) 항상 배포 */
export function needsDeploy({ eventName, builtAt, now = new Date() }) {
  if (eventName !== 'schedule') return true;
  const built = new Date(builtAt ?? NaN);
  if (Number.isNaN(built.getTime())) return true; // 사이트에서 확인하지 못했으면 배포
  return todayKST(built) !== todayKST(now);
}

async function siteBuiltAt(site) {
  if (!site) return null;
  try {
    const res = await fetch(new URL('/data/meta.json', site), { signal: AbortSignal.timeout(15000) });
    return res.ok ? (await res.json()).builtAt ?? null : null;
  } catch {
    return null;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  const builtAt = eventName === 'schedule' ? await siteBuiltAt(process.env.SITE_URL) : null;
  const needed = needsDeploy({ eventName, builtAt });
  console.error(`실행: ${eventName || '알 수 없음'}, 사이트 데이터: ${builtAt || '확인 안 함'} → ${needed ? '배포함' : '오늘 이미 배포되어 건너뜀'}`);
  console.log(`needed=${needed}`);
}

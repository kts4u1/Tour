// 찜하기: 관광지·행사·맛집·숙소를 이 기기(localStorage)에만 저장합니다.
// 하트 버튼은 data-fav="종류:id" 로 표시하고, 어느 화면에 있든 여기서 한꺼번에 처리합니다.
import { escapeHtml, storage, toast } from './util.js';

const KEY = 'favorites';
const MAX = 300;
const HEART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5S3.5 15.6 3.5 9.4A4.7 4.7 0 0 1 12 6.6a4.7 4.7 0 0 1 8.5 2.8c0 6.2-8.5 11.1-8.5 11.1Z"/></svg>';

const listeners = new Set();
const known = new Map(); // 화면에 그린 하트 버튼의 항목 (찜할 때 저장할 내용)
let saved = load();

function load() {
  const list = storage.get(KEY, []);
  return Array.isArray(list) ? list.filter((f) => f && (f.t === 'tour' || f.t === 'food') && f.id) : [];
}

const keyOf = (t, id) => `${t}:${id}`;

/** 저장할 내용만 추림 (영업 중 여부처럼 금방 바뀌는 정보는 빼고) */
export function snapshot(t, item, now = Date.now()) {
  if (t === 'food') {
    const { id, name, kind, group, label, address, phone, lat, lng, url, info } = item;
    const keep = info ? { rating: info.rating ?? null, quality: info.quality ?? null, tasty: Boolean(info.tasty), menu: info.menu || [] } : null;
    return { t, id, name, kind, group, label, address, phone, lat, lng, url, info: keep, savedAt: now };
  }
  const { id, typeId, typeLabel, title, addr, region, lat, lng, image, thumb, start, end, tel } = item;
  return { t, id, typeId, typeLabel, title, addr, region, lat, lng, image, thumb, start, end, tel, savedAt: now };
}

export const favorites = () => saved.slice();
export const isFavorite = (t, id) => saved.some((f) => f.t === t && f.id === id);

export function onFavoritesChange(fn) {
  listeners.add(fn);
}

/** 하트 버튼. label 을 주면 글자가 있는 버튼 (상세 화면용) */
export function favButton(t, item, { label = false } = {}) {
  const key = keyOf(t, item.id);
  known.set(key, item);
  const on = isFavorite(t, item.id);
  const name = item.title || item.name || '';
  return `<button type="button" class="${label ? 'fav-action' : 'fav-btn'}" data-fav="${escapeHtml(key)}" aria-pressed="${on}" ${
    label ? '' : `aria-label="${escapeHtml(name)} 찜하기"`
  }>${HEART}${label ? `<span data-fav-text>${on ? '찜했어요' : '찜하기'}</span>` : ''}</button>`;
}

export function toggleFavorite(t, id) {
  const key = keyOf(t, id);
  const on = isFavorite(t, id);
  if (on) {
    known.set(key, known.get(key) || saved.find((f) => f.t === t && f.id === id)); // 되돌릴 수 있게
    saved = saved.filter((f) => !(f.t === t && f.id === id));
  } else {
    const item = known.get(key);
    if (!item) return;
    if (saved.length >= MAX) {
      toast(`찜은 ${MAX}개까지 할 수 있어요. 안 쓰는 찜을 지워 주세요.`);
      return;
    }
    saved = [snapshot(t, item), ...saved];
  }
  storage.set(KEY, saved);
  sync();
  toast(on ? '찜에서 뺐어요' : '찜했어요 · 위쪽 하트에서 모아 보기');
}

function sync() {
  for (const btn of document.querySelectorAll('[data-fav]')) {
    const [t, id] = btn.dataset.fav.split(':');
    const on = isFavorite(t, id);
    btn.setAttribute('aria-pressed', String(on));
    const text = btn.querySelector('[data-fav-text]');
    if (text) text.textContent = on ? '찜했어요' : '찜하기';
  }
  for (const fn of listeners) fn(saved);
}

export function initFavorites() {
  // 카드 안의 하트를 눌렀을 때 카드(상세 열기)까지 눌리지 않도록 먼저 처리
  document.addEventListener(
    'click',
    (e) => {
      const btn = e.target.closest?.('[data-fav]');
      if (!btn) return;
      e.stopPropagation();
      const [t, id] = btn.dataset.fav.split(':');
      toggleFavorite(t, id);
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.closest?.('[data-fav]')) e.stopPropagation();
    },
    true,
  );
  // 다른 탭에서 찜을 바꾸면 여기도 맞춤
  window.addEventListener('storage', (e) => {
    if (e.key !== `tour:${KEY}`) return;
    saved = load();
    sync();
  });
  sync();
}

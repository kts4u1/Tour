// 해 뜨는 시각·지는 시각 계산 (NOAA 태양 위치 공식). 외부 서비스 없이 브라우저에서 바로 계산합니다.
// 해발 0m 의 탁 트인 지평선 기준이라 산이나 건물이 있으면 실제로는 조금 늦게 뜨고 일찍 집니다.

const RAD = Math.PI / 180;
const ZENITH = 90.833; // 태양 윗부분이 지평선에 닿을 때 (대기 굴절 포함)
const KST_MINUTES = 9 * 60;

/** 그 순간(율리우스 세기)의 태양 적위(도)와 균시차(분) */
function sunPosition(t) {
  const meanLong = (280.46646 + t * (36000.76983 + t * 0.0003032)) % 360;
  const anomaly = 357.52911 + t * (35999.05029 - 0.0001537 * t);
  const ecc = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  const center =
    Math.sin(anomaly * RAD) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * anomaly * RAD) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * anomaly * RAD) * 0.000289;
  const omega = 125.04 - 1934.136 * t;
  const apparent = meanLong + center - 0.00569 - 0.00478 * Math.sin(omega * RAD);
  const obliquity = 23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60 + 0.00256 * Math.cos(omega * RAD);
  const declination = Math.asin(Math.sin(obliquity * RAD) * Math.sin(apparent * RAD)) / RAD;
  const y = Math.tan((obliquity / 2) * RAD) ** 2;
  const eqTime =
    (4 / RAD) *
    (y * Math.sin(2 * meanLong * RAD) -
      2 * ecc * Math.sin(anomaly * RAD) +
      4 * ecc * y * Math.sin(anomaly * RAD) * Math.cos(2 * meanLong * RAD) -
      0.5 * y * y * Math.sin(4 * meanLong * RAD) -
      1.25 * ecc * ecc * Math.sin(2 * anomaly * RAD));
  return { declination, eqTime };
}

const hhmm = (minutes) => {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** 한국 시간 기준 { rise: '07:41', set: '17:31' }. 좌표나 날짜가 이상하면 null */
export function sunTimes(ymd, lat, lng) {
  if (!/^\d{8}$/.test(ymd || '') || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 60) return null;
  const midnightUtc = Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) - KST_MINUTES * 60000;
  const at = (sign) => {
    let kst = 12 * 60;
    // 시각에 따라 태양 위치가 조금씩 달라져서 두세 번 다시 계산
    for (let i = 0; i < 3; i++) {
      const julianDay = (midnightUtc + kst * 60000) / 86400000 + 2440587.5;
      const { declination, eqTime } = sunPosition((julianDay - 2451545) / 36525);
      const cosHour =
        Math.cos(ZENITH * RAD) / (Math.cos(lat * RAD) * Math.cos(declination * RAD)) - Math.tan(lat * RAD) * Math.tan(declination * RAD);
      const hourAngle = Math.acos(Math.max(-1, Math.min(1, cosHour))) / RAD;
      kst = 720 - 4 * (lng + sign * hourAngle) - eqTime + KST_MINUTES;
    }
    return hhmm(kst);
  };
  return { rise: at(1), set: at(-1) };
}

/** 새해 첫날이 가까우면(12월 20일~1월 1일) 그 날짜, 아니면 null */
export function newYearSunriseDate(today) {
  const year = Number(today.slice(0, 4));
  if (today.slice(4) === '0101') return today;
  return today.slice(4) >= '1220' ? `${year + 1}0101` : null;
}

// 日本の国民の祝日（祝日法）。予約状況の表と次回の予定で「祝日」を出すための暦。外部のデータは持たず、規則から計算する。
// 春分・秋分は天文の近似式（1980〜2099 年）。2019 年以前の改正前の日付（天皇誕生日 12/23 など）は扱わない。
// 2020・2021 年は東京大会の特例で海の日・スポーツの日・山の日が動いた。

const FIXED = [
  ["01-01", "元日"],
  ["02-11", "建国記念の日"],
  ["02-23", "天皇誕生日"],
  ["04-29", "昭和の日"],
  ["05-03", "憲法記念日"],
  ["05-04", "みどりの日"],
  ["05-05", "こどもの日"],
  ["11-03", "文化の日"],
  ["11-23", "勤労感謝の日"]
];
// 月の第 n 月曜日（ハッピーマンデー）: [月, n, 名前]
const HAPPY_MONDAYS = [[1, 2, "成人の日"], [7, 3, "海の日"], [9, 3, "敬老の日"], [10, 2, "スポーツの日"]];
const SPECIAL = {
  2020: { "07-23": "海の日", "07-24": "スポーツの日", "08-10": "山の日" },
  2021: { "07-22": "海の日", "07-23": "スポーツの日", "08-08": "山の日" }
};
const MOVED_IN_SPECIAL = new Set(["海の日", "スポーツの日", "山の日"]);
const cache = new Map();

const pad = (value) => String(value).padStart(2, "0");
const weekday = (year, month, day) => new Date(Date.UTC(year, month - 1, day)).getUTCDay();

function nthMonday(year, month, nth) {
  const first = weekday(year, month, 1);
  return 1 + ((8 - first) % 7) + (nth - 1) * 7;
}

function equinoxDay(year, base) {
  return Math.floor(base + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
}

// その年の祝日（振替休日・国民の休日を含む）: Map<"MM-DD", 名前>
export function holidaysOfYear(year) {
  if (cache.has(year)) return cache.get(year);
  const days = new Map();
  const special = SPECIAL[year] || null;
  for (const [date, name] of FIXED) days.set(date, name);
  if (!special) days.set("08-11", "山の日");
  for (const [month, nth, name] of HAPPY_MONDAYS) {
    if (special && MOVED_IN_SPECIAL.has(name)) continue;
    days.set(`${pad(month)}-${pad(nthMonday(year, month, nth))}`, name);
  }
  if (special) for (const [date, name] of Object.entries(special)) days.set(date, name);
  days.set(`03-${pad(equinoxDay(year, 20.8431))}`, "春分の日");
  days.set(`09-${pad(equinoxDay(year, 23.2488))}`, "秋分の日");

  // 国民の休日: 前後が祝日の平日（9 月の敬老の日と秋分の日の間など）
  const sorted = [...days.keys()].sort();
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const [month, day] = sorted[index].split("-").map(Number);
    const between = new Date(Date.UTC(year, month - 1, day + 1));
    const after = new Date(Date.UTC(year, month - 1, day + 2));
    const afterKey = `${pad(after.getUTCMonth() + 1)}-${pad(after.getUTCDate())}`;
    const betweenKey = `${pad(between.getUTCMonth() + 1)}-${pad(between.getUTCDate())}`;
    if (days.has(afterKey) && !days.has(betweenKey) && between.getUTCDay() !== 0 && after.getUTCFullYear() === year) days.set(betweenKey, "国民の休日");
  }
  // 振替休日: 日曜の祝日の後の、最初の祝日でない日
  for (const key of [...days.keys()].sort()) {
    const [month, day] = key.split("-").map(Number);
    if (weekday(year, month, day) !== 0) continue;
    let next = new Date(Date.UTC(year, month - 1, day + 1));
    while (days.has(`${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`)) next = new Date(next.getTime() + 86400000);
    if (next.getUTCFullYear() === year) days.set(`${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`, "振替休日");
  }
  cache.set(year, days);
  return days;
}

// "YYYY-MM-DD" が祝日なら名前、でなければ ""
export function holidayName(iso) {
  const match = /^(\d{4})-(\d{2}-\d{2})$/u.exec(String(iso || ""));
  if (!match || Number(match[1]) < 2020) return "";
  return holidaysOfYear(Number(match[1])).get(match[2]) || "";
}

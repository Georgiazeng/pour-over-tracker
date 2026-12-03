// ── Timemore import ───────────────────────────────────────────────────────────
// Everything that knows about Timemore's page layout lives in this file, so a
// redesign on their side only needs fixing here.
//
// Sources (no auth needed):
//   Share page  https://bm.timemore.com/v4/share/<id>            server-rendered HTML
//   Curve       https://bm.timemore.com/api/v3/work/<id>/data     [ms, beverage_g, scale_g] every 100 ms

const { segmentPours, cleanCurve } = require("./segmentPours");

const BASE = "https://bm.timemore.com";
const UNSET = "未选择"; // Timemore's "not selected"

const shareUrl = (id) => `${BASE}/v4/share/${id}`;

// Accepts a bare ID or any URL containing /share/<id> or /work/<id>
function extractWorkId(input) {
  const s = String(input || "").trim();
  if (/^\d+$/.test(s)) return s;
  const m = s.match(/\/(?:share|work)\/(\d+)/);
  return m ? m[1] : null;
}

// ── HTML → ordered text lines ─────────────────────────────────────────────────
function htmlToLines(html) {
  const text = String(html)
    .replace(/<!--[\s\S]*?-->/g, "\n")
    .replace(/<head[\s\S]*?<\/head>/gi, "\n") // page <title> etc.
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  return text.split(/\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
}

const num = (s) => {
  const m = String(s ?? "").match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
};
const isUnset = (s) => !s || s === UNSET || /^-+$/.test(s);
const clean = (s) => (isUnset(s) ? null : s);
// Removes every 未选择 ("not selected") from a value; null if nothing is left
const stripUnset = (s) => {
  const v = String(s ?? "").replace(/未选择/g, " ").replace(/\s+/g, " ").trim();
  return v && !/^-+$/.test(v) ? v : null;
};

// ── Share-page layouts ────────────────────────────────────────────────────────
// Timemore has used two layouts. The parser does not branch on version: it finds
// each label and takes the neighbouring value that has the right shape.
//   v1 (to Oct 2026): brew-data values come BEFORE their label ("15.2 g", "粉重");
//       title/comment follow the date; bean block is unlabelled lines; grinder 磨豆机.
//   v2 (seen Dec 2026, share 309731): labels come BEFORE values ("粉重", "14.9 g");
//       title sits above the date; bean fields are labelled (咖啡豆 产地 海拔 处理法
//       烘焙程度); grinder is 研磨参数, filter 滤纸类型.
const PATTERNS = {
  time: /^\d{1,2}:\d{2}$/,
  grams: /^\d+(?:\.\d+)?\s*g$/i,
  ratio: /^1\s*:\s*\d+(?:\.\d+)?$/,
};
const BREW_FIELDS = { 时间: "time", 粉重: "grams", 注水量: "grams", 萃取量: "grams", 粉水比: "ratio", 粉液比: "ratio" };
const BEAN_LABELS = ["烘焙程度", "咖啡豆", "处理法", "产地", "海拔"];
// Pour-over: grinder, smart kettle, dripper, filter. Espresso: machine, basket, WDT tool, distributor, tamper.
const OTHER_LABELS = ["研磨参数", "磨豆机", "智能壶", "滤杯", "滤纸类型", "滤纸", "咖啡机", "粉碗", "布粉针", "布粉器", "压粉锤", "水质", "咖啡粉状态"];

// "label" on its own line, or "label value" on one line
const matchLabel = (line, labels) => labels.find((l) => line === l || line.startsWith(l + " "));

// Brew data: time, dose, water, yield, ratios
function parseBrewData(lines) {
  const start = lines.indexOf("冲煮数据");
  if (start < 0) return null;
  const end = (() => { const i = lines.indexOf("其他数据", start); return i < 0 ? lines.length : i; })();

  // Which side of a label is its value? 时间's value (mm:ss) is unambiguous, so it decides.
  let labelFirst = true;
  for (let i = start + 1; i < end; i++) {
    if (lines[i].startsWith("时间 ") && PATTERNS.time.test(lines[i].slice(3).trim())) { labelFirst = true; break; }
    if (lines[i] !== "时间") continue;
    if (PATTERNS.time.test(lines[i + 1] || "")) { labelFirst = true; break; }
    if (PATTERNS.time.test(lines[i - 1] || "")) { labelFirst = false; break; }
  }

  const out = {};
  const labels = Object.keys(BREW_FIELDS);
  for (let i = start + 1; i < end; i++) {
    const label = matchLabel(lines[i], labels);
    if (!label || label in out) continue;
    const re = PATTERNS[BREW_FIELDS[label]];
    const sameLine = lines[i].slice(label.length).trim();
    const near = labelFirst
      ? [lines[i + 1], `${lines[i + 1]} ${lines[i + 2]}`] // "14.9 g" or "14.9" + "g"
      : [lines[i - 1], `${lines[i - 2]} ${lines[i - 1]}`];
    const value = (sameLine ? [sameLine] : near).find((c) => c && re.test(c.trim()));
    if (value) out[label] = value.trim();
  }
  return out;
}

// Labelled blocks ("label value…" until the next label)
function parseLabelled(lines, from, labels, stop = []) {
  const out = {};
  if (from < 0) return out;
  let cur = null, chunk = [];
  const flush = () => {
    if (!cur) return;
    const v = chunk.join(" ").trim();
    if (v || !(cur in out)) out[cur] = v; // a repeated heading must not wipe a value
  };
  for (let i = from; i < lines.length; i++) {
    if (i > from && stop.includes(lines[i])) break;
    const label = matchLabel(lines[i], labels);
    if (label) {
      flush();
      cur = label;
      chunk = [];
      const rest = lines[i].slice(label.length).trim();
      if (rest) chunk.push(rest);
    } else if (cur) chunk.push(lines[i]);
  }
  flush();
  return out;
}

function parseBean(lines) {
  const beanIdx = lines.indexOf("咖啡豆");
  if (beanIdx < 0) return null;
  const labelled = lines.some((l) => matchLabel(l, ["处理法", "烘焙程度", "产地"]));

  if (labelled) {
    // v2: labelled fields
    const f = parseLabelled(lines, beanIdx, BEAN_LABELS, ["其他数据", "冲煮数据", "风味表现"]);
    const bean = {
      name: stripUnset(f["咖啡豆"]),
      origin: stripUnset(f["产地"]),
      process: stripUnset(f["处理法"]),
      roast: stripUnset(f["烘焙程度"]),
      altitude: stripUnset(f["海拔"]),
    };
    bean.raw = [bean.name, bean.origin, bean.process, bean.roast].filter(Boolean).join(" · ") || null;
    return bean;
  }

  // v1: unlabelled lines between "咖啡豆" and "海拔"; guess which is which
  const altIdx = lines.findIndex((l, i) => i > beanIdx && l.startsWith("海拔"));
  const block = lines.slice(beanIdx + 1, altIdx > beanIdx ? altIdx : beanIdx + 5).filter((l) => !isUnset(l));
  const roastRe = /light|medium|dark|浅|中|深/i;
  const processRe = /natural|washed|honey|anaerobic|wash|carbonic|infused|ferment|decaf|日晒|水洗|蜜|厌氧|发酵/i;
  const bean = { name: block[0] || null, origin: null, process: null, roast: null, altitude: null };
  const rest = block.slice(1);
  bean.roast = rest.find((l) => roastRe.test(l) && l.length < 20) || null;
  bean.process = rest.find((l) => l !== bean.roast && processRe.test(l)) || null;
  bean.origin = rest.find((l) => l !== bean.roast && l !== bean.process) || null;
  bean.raw = block.join(" · ") || null;
  return bean;
}

function parseSharePage(html) {
  const lines = htmlToLines(html);
  const warnings = [];

  // Date, e.g. "2026-10-13 17:22:59" (time may be its own element)
  const dateLine = lines.find((l) => /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(l));
  const date = dateLine ? dateLine.slice(0, 10) : null;

  // Title + comment: the header before the first section ("自我评价" in v1,
  // "冲煮数据" in v2), minus the author name, date, counters and 未选择.
  const ends = ["冲煮数据", "自我评价"].map((l) => lines.indexOf(l)).filter((i) => i >= 0);
  const header = lines
    .slice(1, ends.length ? Math.min(...ends) : 0) // lines[0] is the author's name
    .filter((l) => l !== dateLine && !/^\d+$/.test(l) && !/^\d{1,2}:\d{2}(:\d{2})?$/.test(l) && !/^user_\w+$/.test(l))
    .map(stripUnset)
    .filter(Boolean);
  const title = header[0] || null;
  const comment = header.slice(1).join("\n") || null;

  // Self rating — "未选择" when not given
  const ratingIdx = lines.findIndex((l) => l === "自我评价" || l.startsWith("自我评价 "));
  const ratingText = ratingIdx < 0 ? null : lines[ratingIdx].slice(4).trim() || lines[ratingIdx + 1];
  const rating = num(stripUnset(ratingText));

  const bean = parseBean(lines) || { name: null, origin: null, process: null, roast: null, altitude: null, raw: null };
  if (!bean.name) warnings.push("Bean not found on the share page");

  const brew = parseBrewData(lines) || {};
  if (!Object.keys(brew).length) warnings.push("Brew data (冲煮数据) not found on the share page");

  const other = parseLabelled(lines, lines.indexOf("其他数据"), OTHER_LABELS);
  const splitPipe = (s) => {
    if (!s) return { name: null, value: null };
    const [a, ...b] = s.split("|").map((x) => x.trim());
    return b.length ? { name: stripUnset(a), value: stripUnset(b.join("|")) } : { name: null, value: stripUnset(a) };
  };
  const toSec = (s) => {
    const m = String(s || "").match(/(\d+):(\d{2})/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : num(s);
  };
  const ratioOf = (s) => {
    const m = String(s || "").match(/1\s*:\s*(\d+(?:\.\d+)?)/);
    return m ? Number(m[1]) : null;
  };

  const grinder = splitPipe(other["研磨参数"] ?? other["磨豆机"]);
  const kettle = splitPipe(other["智能壶"]);
  const dripper = splitPipe(other["滤杯"]);
  // Espresso machine reads "name | 93° | pressure"
  const machineParts = (other["咖啡机"] || "").split("|").map((x) => stripUnset(x));
  const isEspresso = "咖啡机" in other || ("萃取量" in brew && !("注水量" in brew));

  return {
    date,
    title,
    comment,
    rating,
    bean,
    dose: num(brew["粉重"]),
    water: num(brew["注水量"]),
    yield: num(brew["萃取量"]),
    ratio: ratioOf(brew["粉水比"]),
    brewRatio: ratioOf(brew["粉液比"]),
    totalTime: toSec(brew["时间"]),
    grind: num(grinder.value),
    grinderName: grinder.name,
    method: isEspresso ? "Espresso" : "Pour Over",
    temp: isEspresso ? num(machineParts[1]) : num(kettle.value),
    kettleName: kettle.name,
    machineName: machineParts[0] || null,
    pressure: num(machineParts[2]),
    basketName: stripUnset(other["粉碗"]),
    dripperName: dripper.name,
    filter: stripUnset(other["滤纸类型"] ?? other["滤纸"]),
    waterQuality: stripUnset(other["水质"]),
    warnings,
  };
}

// ── Network ───────────────────────────────────────────────────────────────────
const UA = { "User-Agent": "Mozilla/5.0", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" };

async function fetchShare(id) {
  const r = await fetch(shareUrl(id), { headers: UA });
  if (!r.ok) throw new Error(`Share page returned ${r.status}`);
  return parseSharePage(await r.text());
}

async function fetchCurve(id) {
  const r = await fetch(`${BASE}/api/v3/work/${id}/data`, { headers: { ...UA, Accept: "application/json" } });
  if (!r.ok) throw new Error(`Curve API returned ${r.status}`);
  const raw = await r.json();
  if (raw.status !== "success") throw new Error("Curve API did not return success");
  const triples = typeof raw.data === "string" ? JSON.parse(raw.data) : raw.data;
  // Timemore calls espresso "italian"; pour-over is "hand"
  return raw.brew_type === "italian" ? summariseEspresso(triples) : summariseCurve(triples);
}

// Espresso: the curve is the weight in the cup (column 1). There are no pours,
// so we describe the flow instead: average, peak, and a 10-second profile.
function summariseEspresso(triples) {
  const raw = triples.map((t) => ({ ms: Number(t[0]), w: parseFloat(t[1]) }))
    .filter((p) => Number.isFinite(p.ms) && Number.isFinite(p.w));
  if (!raw.length) return { method: "Espresso", rawPoints: [], pours: [] };
  const clean = cleanCurve(raw); // removes cup bumps/dips, as for pour-over
  const n = clean.length;
  const finalW = clean[n - 1].w;
  const r1 = (x) => Math.round(x * 10) / 10;

  // First drip: first point with ≥ 1 g; flow end: when the cup reaches its final weight
  const firstIdx = Math.max(0, clean.findIndex((p) => p.w >= 1));
  let endIdx = n - 1;
  while (endIdx > firstIdx && clean[endIdx - 1].w >= finalW - 0.3) endIdx--;
  const firstDrip = clean[firstIdx].ms / 1000;
  const flowEnd = clean[endIdx].ms / 1000;
  const flowSecs = flowEnd - firstDrip;

  // Peak flow over a 2 s window
  let peak = 0;
  for (let i = 0, j = 0; i < n; i++) {
    while (j < n && clean[j].ms - clean[i].ms < 2000) j++;
    if (j >= n) break;
    peak = Math.max(peak, (clean[j].w - clean[i].w) / ((clean[j].ms - clean[i].ms) / 1000));
  }

  // 10-second flow profile up to the end of flow
  const at = (sec) => {
    const k = clean.findIndex((p) => p.ms >= sec * 1000);
    return k < 0 ? finalW : clean[k].w;
  };
  const steps = [];
  for (let t = 0; t < flowEnd; t += 10) {
    const t2 = Math.min(t + 10, flowEnd);
    if (t2 - t < 2) break;
    steps.push(`${t}–${Math.round(t2)}s ${r1((at(t2) - at(t)) / (t2 - t))}`);
  }

  return {
    method: "Espresso",
    pours: [],
    totalTime: r1(clean[n - 1].ms / 1000),
    yield: r1(finalW),
    firstDrip: r1(firstDrip),
    flowEnd: r1(flowEnd),
    avgFlow: flowSecs > 0 ? r1(finalW / flowSecs) : null,
    peakFlow: r1(peak),
    brewLog: `Flow (g/s): ${steps.join(" · ")}\nFirst drip @${r1(firstDrip)}s · flow stopped @${r1(flowEnd)}s · peak ${r1(peak)} g/s`,
    rawPoints: raw.map((p) => [p.ms, p.w]),
  };
}

// Turns the raw curve into pours plus the numbers stored in Notion
function summariseCurve(triples) {
  const seg = segmentPours(triples);
  const pours = seg.pours;
  const pourSecs = pours.reduce((a, p) => a + p.durationSec, 0);
  const pourGrams = pours.reduce((a, p) => a + p.volume, 0);
  const finalYield = triples.length ? parseFloat(triples[triples.length - 1][1]) || null : null;
  const bloom = pours[0] || null;
  // Bloom time = from start of the first pour to start of the second
  const bloomTime = bloom ? Math.round(((pours[1]?.startSec ?? seg.totalTime) - bloom.startSec) * 10) / 10 : null;

  return {
    pours,
    method: "Pour Over",
    totalTime: seg.totalTime,
    totalWater: seg.totalWater,
    yield: finalYield,
    bloomGrams: bloom ? bloom.volume : null,
    bloomTime,
    pourCount: pours.length,
    avgFlow: pourSecs > 0 ? Math.round((pourGrams / pourSecs) * 10) / 10 : null,
    brewLog: formatBrewLog(pours),
    rawPoints: triples.map((t) => [Number(t[0]), parseFloat(t[2])]),
  };
}

function formatBrewLog(pours) {
  return pours
    .map((p) => `${p.label} | @${p.startSec}s → ${p.endSec}s | ${p.avgSpeedGps} g/s | ${p.volume} g`)
    .join("\n");
}

// Share page + curve, merged. Curve numbers win for water/time; share page for the rest.
async function importWork(id) {
  const [shareRes, curveRes] = await Promise.allSettled([fetchShare(id), fetchCurve(id)]);
  const warnings = [];
  const share = shareRes.status === "fulfilled" ? shareRes.value : null;
  const curve = curveRes.status === "fulfilled" ? curveRes.value : null;
  if (!share) warnings.push(`Share page: ${shareRes.reason?.message}`);
  if (!curve) warnings.push(`Curve: ${curveRes.reason?.message}`);
  if (share?.warnings) warnings.push(...share.warnings);
  if (!share && !curve) throw new Error(warnings.join("; "));

  const method = curve?.method || share?.method || "Pour Over";
  const espresso = method === "Espresso";
  return {
    workId: id,
    method,
    link: shareUrl(id),
    date: share?.date || null,
    title: share?.title || null,
    comment: share?.comment || null,
    rating: share?.rating ?? null,
    timemoreBean: share?.bean || null,
    dose: share?.dose ?? null,
    water: espresso ? null : curve?.totalWater ?? share?.water ?? null,
    yield: share?.yield ?? curve?.yield ?? null,
    totalTime: share?.totalTime ?? curve?.totalTime ?? null,
    grind: share?.grind ?? null,
    temp: share?.temp ?? null,
    timemoreEquipment: share
      ? { grinder: share.grinderName, kettle: share.kettleName, dripper: share.dripperName, machine: share.machineName, basket: share.basketName }
      : null,
    bloomGrams: curve?.bloomGrams ?? null,
    bloomTime: curve?.bloomTime ?? null,
    pourCount: curve?.pourCount ?? null,
    avgFlow: curve?.avgFlow ?? null,
    peakFlow: curve?.peakFlow ?? null,
    firstDrip: curve?.firstDrip ?? null,
    flowEnd: curve?.flowEnd ?? null,
    brewLog: curve?.brewLog || "",
    pours: curve?.pours || [],
    rawPoints: curve?.rawPoints || [],
    warnings,
  };
}

module.exports = { extractWorkId, parseSharePage, summariseCurve, summariseEspresso, formatBrewLog, importWork, shareUrl, htmlToLines };

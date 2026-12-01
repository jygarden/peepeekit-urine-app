// 🍱 사진 음식 인식 (Gemini) · 끼니즈 방식 그대로 옮긴 정리본 · 서버 전용 (Node 18+)
//
// 쓰는 법
//   const FV = require('./food-vision');
//   const out = await FV.analyzePhoto({ b64, mime }, { matchDb });   // matchDb 는 선택 (아래 설명)
//   → { not_food, foods: [{ name, portion, confidence, serving_label, nutrients_per_serving, source: 'db'|'ai', db_id?, alts: [] }] }
//
// 지켜야 할 것
//   - GEMINI_API_KEY 는 서버 환경변수에만 (클라이언트로 절대 X)
//   - 사진은 분석에만 쓰고 저장 X
//   - 앱에 음식 DB 가 있으면 matchDb 를 꼭 넘겨줘 → DB 에 있는 메뉴는 AI 추정값 대신 DB 영양값 사용 (정확도 제일 크게 오름)
//
// matchDb(name) → null | { id, name, serving_label, nutrients_per_serving }
//   이름이 "거의 같을 때만" 돌려줘야 함 (비슷한 이름으로 엉뚱한 메뉴 바꿔치기 X)

const MODEL = () => process.env.GEMINI_MODEL || 'gemini-3.6-flash';
const FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-3.5-flash-lite'];   // 기본 모델이 막히면 차례로
const MODELS = () => [...new Set([MODEL(), ...FALLBACK_MODELS])];
const DEADLINE_MS = 27000;      // 서버 함수 제한시간(예: Vercel 30초) 안에 끝내기
const ALT_SHOW_BELOW = 0.85;    // 이 확신도보다 낮을 때만 "이 음식 맞아?" 후보 보여줌
const ALT_MAX = 2;

// 영양 항목 · 앱에 맞게 바꿔도 됨 (키 · 단위 · 상한)
const NUTRIENTS = [
  { key: 'kcal', unit: 'kcal', max: 2500 }, { key: 'protein', unit: 'g', max: 150 }, { key: 'carbs', unit: 'g', max: 400 },
  { key: 'fat', unit: 'g', max: 200 }, { key: 'fiber', unit: 'g', max: 60 }, { key: 'sodium', unit: 'mg', max: 8000 },
];
const UNITS = NUTRIENTS.map(n => `${n.key}(${n.unit})`).join(', ');

class AiError extends Error { constructor(msg, code, status = 502) { super(msg); this.code = code; this.status = status; } }

// ── 응답 형식 강제 (JSON 스키마) · 설명 문장 없이 바로 답 → 짧고 빠르고 안 깨짐
const NUTRI_SCHEMA = { type: 'OBJECT', properties: Object.fromEntries(NUTRIENTS.map(n => [n.key, { type: 'NUMBER' }])), required: ['kcal', 'protein', 'carbs', 'fat', 'sodium'] };
const FOOD_SCHEMA = {
  type: 'OBJECT',
  properties: {
    name: { type: 'STRING', description: '한국에서 흔히 부르는 메뉴 이름 (예: 쌀국수, 제육덮밥)' },
    serving_label: { type: 'STRING', description: '1인분 기준 표기 (예: 1그릇, 1인분, 1개)' },
    portion: { type: 'NUMBER', description: '사진 속 양이 1인분의 몇 배인지 (0.5, 1, 1.5 …)' },
    confidence: { type: 'NUMBER', description: '0~1' },
    nutrients_per_serving: NUTRI_SCHEMA,
    alternatives: { type: 'ARRAY', items: { type: 'STRING' }, description: '사진만으로 헷갈리면 비슷해 보이는 다른 메뉴 이름 (최대 2개 · 확실하면 빈 배열)' },
  },
  required: ['name', 'portion', 'nutrients_per_serving'],
};
const PHOTO_SCHEMA = { type: 'OBJECT', properties: { not_food: { type: 'BOOLEAN' }, foods: { type: 'ARRAY', items: FOOD_SCHEMA } }, required: ['foods'] };

const PROMPT = `너는 한국 식단 기록 앱의 음식 인식기야. 사진 속 음식을 찾아줘.
- 음식이 아니면 not_food=true, foods=[]
- 한 상에 여러 음식이면 그릇마다 각각 (반찬·국·밥 따로 · 같은 반찬 두 그릇이면 portion 2) · 최대 20개 · 작은 반찬 그릇도 빠짐없이 세기
- name 은 한국에서 흔히 부르는 메뉴 이름 (브랜드명 X)
- portion 은 사진 속 양이 1인분의 몇 배인지 (0.5 단위)
- nutrients_per_serving 은 "1인분 기준" 추정 영양: ${UNITS}
- 모르면 지어내지 말고 confidence 를 낮게
- 비슷해 보이는 메뉴와 헷갈리면 (예: 칼국수/쌀국수, 제육볶음/오징어볶음) alternatives 에 다른 메뉴 이름 최대 2개 · 확실하면 빈 배열`;

// ── 생각 정도 · 3.x Flash = low (비슷한 음식 구분할 만큼만) · Lite = minimal · 2.5 = 512 토큰
const thinking = m => /lite/.test(m) ? { thinkingLevel: 'minimal' } : /^gemini-3/.test(m) ? { thinkingLevel: 'low' } : { thinkingBudget: 512 };
// 다음 모델로 넘어가도 되는 실패: 모델 없음(404·400) · 바쁨(429) · 서버 문제(5xx)
const retryable = (st, msg) => st === 404 || st === 429 || st >= 500 || (st === 400 && /model|not found|not supported|thinking/i.test(msg));

async function callModel(model, parts, schema, ms) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new AiError('GEMINI_API_KEY 가 없어.', 'AI_NOT_CONNECTED', 503);
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), ms);
  let r;
  try {
    r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json', responseSchema: schema, thinkingConfig: thinking(model) },
      }),
    });
  } catch (e) { return { fail: e.name === 'AbortError' ? 'timeout' : 'net', status: 0, msg: e.message }; }
  finally { clearTimeout(timer); }
  let data = null; try { data = await r.json(); } catch (_) {}
  if (!r.ok || !data || data.error) return { fail: 'http', status: r.status, msg: (data && data.error && data.error.message) || `HTTP ${r.status}` };
  const raw = ((data.candidates || [])[0]?.content?.parts || []).map(p => p.text || '').join('');
  try { return { out: JSON.parse(raw) }; } catch (_) { return { fail: 'parse', status: 200, msg: 'bad json' }; }
}

async function callGemini(parts, schema) {
  const t0 = Date.now(); let last = null;
  for (const model of MODELS()) {
    const left = DEADLINE_MS - (Date.now() - t0);
    if (left < 4000) break;
    const r = await callModel(model, parts, schema, left);
    if (r.out) return r.out;
    last = r; console.error('[gemini]', model, r.fail, r.status, String(r.msg).slice(0, 200));
    if (r.fail === 'timeout') break;
    if (r.fail === 'http' && !retryable(r.status, r.msg)) break;   // 키·요청 문제는 다른 모델도 똑같음
  }
  if (!last || last.fail === 'timeout') throw new AiError('분석이 너무 오래 걸려. 잠시 후 다시 해줘.', 'AI_TIMEOUT');
  if (last.fail === 'net') throw new AiError('연결을 못 했어. 잠시 후 다시 해줘.', 'AI_NET');
  if (last.fail === 'parse') throw new AiError('결과를 못 읽었어. 다시 해줄래?', 'AI_PARSE');
  throw new AiError(`분석을 못 했어. (오류 ${last.status})`, 'AI_ERROR');
}

// ── 정리 (숫자 · 0 이상 · 상한 · 이름 길이)
const cleanName = s => String(s || '').replace(/[\u0000-\u001f<>{}\[\]"`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
function cleanNutrients(n) {
  const out = {};
  for (const { key, max } of NUTRIENTS) { const v = Number(n && n[key]); out[key] = Number.isFinite(v) && v > 0 ? Math.min(max, Math.round(v * 10) / 10) : 0; }
  return out;
}

function toFood(f, matchDb) {
  const name = cleanName(f.name); if (!name) return null;
  const portion = Math.min(10, Math.max(0.5, Math.round((Number(f.portion) || 1) * 2) / 2));
  const confidence = Number.isFinite(Number(f.confidence)) ? Number(f.confidence) : null;
  const db = matchDb ? matchDb(name) : null;
  if (db) return { source: 'db', db_id: db.id, name: db.name, serving_label: db.serving_label || '1인분', portion, confidence, nutrients_per_serving: db.nutrients_per_serving };
  const per = cleanNutrients(f.nutrients_per_serving);
  if (!per.kcal) return null;
  return { source: 'ai', name, serving_label: cleanName(f.serving_label) || '1인분', portion, confidence, nutrients_per_serving: per };
}

// 헷갈릴 때 후보 · 확신도 낮을 때만 · DB 에 있는 메뉴만 (영양값 믿을 수 있게)
function altsFor(f, item, matchDb) {
  if (!matchDb || (item.confidence != null && item.confidence >= ALT_SHOW_BELOW)) return [];
  const seen = new Set([item.name]), out = [];
  for (const nm of Array.isArray(f.alternatives) ? f.alternatives : []) {
    const db = matchDb(cleanName(nm)); if (!db || seen.has(db.name)) continue;
    seen.add(db.name); out.push(toFood({ name: db.name, portion: item.portion }, matchDb));
    if (out.length >= ALT_MAX) break;
  }
  return out;
}

async function analyzePhoto({ b64, mime }, { matchDb } = {}) {
  const out = await callGemini([{ text: PROMPT }, { inline_data: { mime_type: mime, data: b64 } }], PHOTO_SCHEMA);
  const foods = [];
  for (const f of (Array.isArray(out.foods) ? out.foods : []).slice(0, 20)) {
    const it = toFood(f, matchDb); if (!it) continue;
    it.alts = altsFor(f, it, matchDb); foods.push(it);
  }
  return { not_food: !!out.not_food && !foods.length, foods };
}

// 사진 data URL → base64 (JPEG·PNG·WebP·HEIC · 4MB 이하) · 폰에서 1024px 정도로 줄여 보내면 더 빠름
function decodeImage(dataUrl) {
  const m = /^data:image\/(jpeg|jpg|png|webp|heic|heif);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new AiError('사진은 JPG·PNG·WebP·HEIC 만 돼.', 'BAD_IMAGE', 400);
  if (Math.floor(m[2].length * 3 / 4) > 4 * 1024 * 1024) throw new AiError('사진이 너무 커.', 'BAD_IMAGE', 400);
  return { b64: m[2], mime: m[1] === 'jpg' ? 'image/jpeg' : `image/${m[1]}` };
}

module.exports = { analyzePhoto, decodeImage, AiError, PROMPT, NUTRIENTS };

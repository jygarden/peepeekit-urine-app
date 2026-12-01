# 사진 음식 인식 · 끼니즈 방식 정리본

끼니즈의 `server/lib/aifood.js`에서 앱 전용 부분(서명 토큰, 술 인식, 끼니즈 음식표)을 빼고, 어떤 앱에든 붙일 수 있게 정리한 버전이야.

## 빠르고 정확한 이유 (중요한 순서대로)

| # | 설정 | 효과 |
|---|---|---|
| 1 | **음식표 먼저 확인** (`matchDb`) | AI가 이름만 맞히면 영양값은 앱 DB 값을 써. 숫자 정확도가 제일 크게 오르는 부분 |
| 2 | **모델 `gemini-3.6-flash` + 생각 `low`** | 비슷한 음식(칼국수/쌀국수)을 구분할 만큼만 생각해. 길게 생각시키면 몇 초만 더 걸리고 정확도는 비슷해 |
| 3 | **JSON 스키마 강제** (`responseSchema`) | 설명 문장 없이 바로 답해서 짧고 빠르고 결과가 안 깨져 |
| 4 | **온도 0.1** | 같은 사진은 거의 같은 답 |
| 5 | **그릇마다 따로 세기** (프롬프트) | 한 상 차림에서 반찬·국·밥을 빠뜨리지 않아 |
| 6 | **헷갈릴 때만 후보 2개** | 확신도 0.85 미만일 때만 "이 음식 맞아?"를 띄우고, 후보는 DB에 있는 메뉴만 |
| 7 | **예비 모델 자동 전환** | 기본 모델이 막히면 `2.5-flash` → `3.5-flash-lite` 순서, 전체 27초 안에 끝내 |

## 붙이는 법

1. `food-vision.js`를 서버 폴더에 넣어 (클라이언트 X).
2. 서버 환경변수에 `GEMINI_API_KEY`를 넣어. 모델을 바꾸려면 `GEMINI_MODEL`도 쓸 수 있어.
3. API에서 이렇게 불러:

```js
const FV = require('./food-vision');

const img = FV.decodeImage(req.body.photo);              // data:image/jpeg;base64,...
const out = await FV.analyzePhoto(img, { matchDb });     // matchDb 는 앱 음식 DB 찾기 함수
// out = { not_food, foods: [{ name, portion, confidence, serving_label, nutrients_per_serving, source, alts }] }
```

4. `matchDb(name)`은 앱 음식 DB에서 **이름이 거의 같을 때만** `{ id, name, serving_label, nutrients_per_serving }`을 돌려주게 만들어. 비슷한 정도로 넓게 잡으면 엉뚱한 메뉴로 바뀌어.
5. 영양 항목이 다르면 파일 위쪽 `NUTRIENTS` 목록만 고치면 돼.

## 같이 하면 좋은 것

- **사진 줄여 보내기:** 폰에서 긴 변 1024px, JPEG 80% 정도로 줄여 보내면 업로드랑 분석이 둘 다 빨라져.
- **하루 사용 횟수 제한:** 끼니즈는 한 사람당 하루 20번이야.
- **사진은 저장하지 않기:** 분석에만 쓰고 버려.
- **화면에 "AI 추정" 표시:** `source: 'ai'`인 항목에만 붙이면 돼.

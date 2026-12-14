# 광주대구선(남원~대구) CCTV 관제 — 배포·연동 메모

관심지역 8곳 + 도로관측소 11곳 = **19개 지점**의 최인접/보조 고속도로 CCTV를 한 화면에서 보고, 클릭하면 순수 HLS `<video>` 팝업에서 바로 재생합니다.

| 파일 | 역할 |
| --- | --- |
| `lib/cctv-its.js` | ITS Open API 응답 파싱, 19개 지점 이름 매칭(`exact`/`partial`), `CCTV_SOURCE_URL` 폴백 공통 모듈 |
| `cloudflare/worker.js` + `server.js` | `GET /api/cctv` (15분 캐시) 및 `GET /api/cctv?refresh=1` 엔드포인트 통합 제공 |
| `public/cctv-preview.html` + `public/cctv-preview.js` | 19개 지점 표 + 최인접/보조 CCTV 칩 + 로컬 `vendor/hls.min.js` 기반 `<video>` 팝업(방향 전환 탭, 실패 시 캐시 새로고침 재시도) |
| `README_cctv.md` | 이 문서 |

> 영상 트래픽은 Worker를 지나가지 않습니다. 목록(JSON)만 Worker가 15분 캐시로 중계하고 `.m3u8`/영상 조각은
> 브라우저의 `hls.js`가 각 스트리밍 서버(`*.hscdn.com` 등)에서 직접 받습니다.

---

## 1. 시크릿 등록 및 배포 (Cloudflare Workers / Pages)

### API 키 등록 (코드에 하드코딩 금지)

기존 `bionda` Cloudflare Worker(또는 Pages Functions 환경변수)에 `ITS_API_KEY` 시크릿을 등록합니다.

```bash
wrangler secret put ITS_API_KEY      # 프롬프트에 발급받은 ITS Open API 키 붙여넣기
```

- Cloudflare 대시보드: `Workers & Pages → bionda → Settings → Variables and Secrets`에서 `ITS_API_KEY` 추가(Secret 권장).
- 로컬 Node 테스트: 프로젝트 루트 `.env` 파일에 한 줄 추가 (`.env`는 `.gitignore`로 커밋 제외):
  ```
  ITS_API_KEY=발급받은키
  ```
- 단일 파일 번들(Quick Edit용) 생성:
  ```bash
  npm run build:worker
  # → dist/bionda-worker.standalone.js
  ```

### 바로 확인

```bash
curl -s "https://bionda.pages.dev/api/cctv" | head -40
curl -s "https://bionda.pages.dev/api/cctv?refresh=1" | head -5
```

정상이면 `"ok": true`, `"count": <CCTV 수>`, `"sites": [19개]` 가 보입니다.
`"cache": "MISS" → "HIT"` 로 바뀌면 15분 캐시가 동작하는 것입니다.

---

Pages는 연결된 Worker가 서버 오류를 반환하면 Pages에 설정된 CCTV 원본으로 다시 조회합니다. 원본 조회가 실패할 때는 같은 엣지에 보관한 최근 30분 이내 목록을 사용할 수 있습니다. 이때 응답은 `X-Cache: STALE`과 원래 수신 시각을 표시합니다. 처음 목록을 여는 뷰어는 502·503·504 응답을 최대 두 번 재시도합니다.

## 2. 대시보드 사용

- Cloudflare Pages: `https://bionda.pages.dev/cctv-preview` (기본 주소 `/api/cctv` 자동 연결)
- GitHub Pages 미러: `https://poeticecho.github.io/etc/bionda/cctv-preview.html` (기본 주소 `https://bionda.pages.dev/api/cctv` 자동 연결)
- 별도 단독 Worker를 배포한 경우에도 상단 **Worker 주소** 칸에 `https://<별도워커>.workers.dev/api/cctv` 를 입력하고 **저장**하면 브라우저 `localStorage`에 유지됩니다.

### 조작 방법
1. **목록 불러오기** → 19개 지점 표가 채워지고, 각 칩에 방향/후보 개수(`×2`)가 표시됩니다.
2. 칩을 누르면 순수 CCTV 영상 팝업에서 바로 재생됩니다.
   - 같은 이름의 방향별 CCTV가 여러 개면 팝업 상단 탭(예: `상행`, `하행`, `#1`)으로 전환
   - 재생 실패 시 **캐시 새로고침 후 다시 시도** → `?refresh=1` 로 최신 목록을 다시 받아 재시도
   - 목록에 이름이 없으면(개명·폐쇄) 비슷한 이름 후보를 추천
3. 키보드 `Esc` 또는 배경 클릭으로 팝업을 닫습니다.

---

## 3. 9443 포트가 막힐 때 (`CCTV_SOURCE_URL` 대안)

Cloudflare Workers에서 `https://openapi.its.go.kr:9443` 처럼 **비표준 포트**로 나가는 연결이
환경에 따라 막히거나 타임아웃될 수 있습니다. 그때 `/api/cctv` 는 `502`와 `UPSTREAM_UNREACHABLE` / `UPSTREAM_TIMEOUT`을 돌려줍니다.

이 경우 Worker 코드는 그대로 두고 **JSON만 다른 곳에서 받아** `CCTV_SOURCE_URL` 환경변수로 넘깁니다.
Worker가 그 주소에서 같은 형식(ITS 원본 JSON 또는 `{"cctvs":[…]}`)을 받아 똑같이 15분 캐시·매칭합니다.

```bash
wrangler secret put CCTV_SOURCE_URL   # 예: https://내NAS/cctv/its.json
```

### 3-1. 시놀로지 NAS 작업 스케줄러 (15분마다)

```sh
#!/bin/sh
# 키는 스크립트에 직접 쓰지 말고 /volume1/web/cctv/env.sh (chmod 600)에 ITS_API_KEY=... 보관
. /volume1/web/cctv/env.sh

OUT=/volume1/web/cctv/its.json
TMP=$OUT.tmp
/usr/bin/curl -sS --max-time 20 \
  "https://openapi.its.go.kr:9443/cctvInfo?apiKey=${ITS_API_KEY}&type=ex&cctvType=1&minX=127.25&maxX=128.65&minY=35.30&maxY=35.90&getType=json" \
  -o "$TMP" && [ -s "$TMP" ] && mv "$TMP" "$OUT"
```

### 3-2. GitHub Actions 스케줄러 (15분마다)

```yaml
name: fetch-its-cctv
on:
  schedule: [{ cron: "*/15 * * * *" }]
  workflow_dispatch:
jobs:
  fetch:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Fetch ITS CCTV list
        env:
          ITS_API_KEY: ${{ secrets.ITS_API_KEY }}
        run: |
          curl -sS --max-time 30 \
            "https://openapi.its.go.kr:9443/cctvInfo?apiKey=${ITS_API_KEY}&type=ex&cctvType=1&minX=127.25&maxX=128.65&minY=35.30&maxY=35.90&getType=json" \
            -o its.json
          test -s its.json
```

---

## 4. 문제 해결

| 증상 | 원인 / 조치 |
| --- | --- |
| `ITS_API_KEY_MISSING` (500) | `wrangler secret put ITS_API_KEY` 로 시크릿 설정 후 재배포 |
| `UPSTREAM_UNREACHABLE` / `UPSTREAM_TIMEOUT` (502) | 9443 포트 차단 가능성 → 3장의 `CCTV_SOURCE_URL` 대안 사용 |
| `UPSTREAM_BAD_JSON` (502) | 업스트림이 HTML(차단 페이지) 등을 반환. 키 상태·요청 URL 확인 |
| `ITS_API_ERROR` (502) | ITS가 오류 코드 반환(키 만료/트래픽 초과 등). `detail.resultMsg` 확인 |
| 칩이 "목록에 없음"으로 표시 | ITS에 그 이름이 없음(개명·폐쇄) → 캐시 새로고침 후 재확인, 팝업의 추천 후보 사용 |
| 영상만 안 나옴 | 스트림 서버 일시 장애 또는 주소 만료 → 팝업의 **캐시 새로고침 후 다시 시도** |
| `⚠ HTTP 스트림` 표시 / 영상 차단 | ITS가 `http://` 주소를 줄 때 https 페이지에서 브라우저가 혼합 콘텐츠로 차단 → 새 탭 열기 또는 HTTP 환경 확인 |

---

## 5. `/rwis` — 광주대구선 RWIS·CCTV 대시보드 API (같은 Worker에 통합)

`PoeticEcho/etc/rwis/` 의 대시보드가 쓰는 광주대구선(함양IC~옥포JC) RWIS·CCTV API를
같은 `bionda` Worker의 **`/rwis` 아래**로, 그리고 Pages 게이트웨이용 **`/api/rwis` 아래**로도 합쳤습니다.
별도 Worker를 하나 더 쓰지 않습니다.

| 파일 | 역할 |
| --- | --- |
| `cloudflare/rwis-worker.js` | 광주대구선 RWIS(16개 구간 = 8구간 × 2방향)·CCTV 123대 마스터 API (v2.3.0, 단독 배포도 가능) |
| `cloudflare/worker.js` | 진입점 맨 앞에서 `/rwis`·`/api/rwis` 와 그 하위를 잡아 프리픽스를 떼고 `handleRwisFetch()` 로 위임 |

| 요청 | 위임 대상 | 설명 |
| --- | --- | --- |
| `GET /rwis` · `GET /api/rwis/info` | `/` | 안내(JSON) |
| `GET /rwis/api/status` · `GET /api/rwis/api/status` | `/api/status` | CCTV(123대) + RWIS(16개 구간) 통합 응답 (권장) |
| `GET /rwis/api/cctv` · `GET /api/rwis/api/cctv` | `/api/cctv` | ITS 목록 + 123대 마스터 매칭 (15분 캐시) |
| `GET /api/rwis` · `GET /rwis/api/rwis` · `GET /api/rwis/api/rwis` | `/api/rwis` | 도로살얼음(FSM)·가시거리(VIR) 등급 (정상 120초, 이전 회차 45초, 일부 미수신 15초 캐시) |
| `GET /rwis/api/stream?cctvId=...` · `GET /api/rwis/api/stream?cctvId=...` | `/api/stream` | 로드플러스 HLS 주소 + 스냅샷 (2분 캐시) |

- 운영 감시는 `https://bionda.pages.dev/api/rwis/api/rwis`에서 16개 방향 구간과 `tm.FR`, `tm.VR`, `sources.FR`, `sources.VR`를 각각 확인합니다. `fallback`은 이전 회차, `unavailable`은 미수신입니다. `/api/rwis`도 동일한 자료를 반환합니다. 안내문은 `/api/rwis/info`에서 제공합니다.
- 전국 지도는 `/api/rwis/nationwide`의 `tmKst`와 `levels`, 관할 노면은 `/api/data-health`의 `pipelines.roadObs`에서 자료 지연과 `missingRoadStationIds`를 구분합니다. 거창휴는 `14208`입니다. 한 관측소의 결측으로 장비 고장이나 전체 수집 장애를 단정하지 않습니다.
- **`*.workers.dev` 가 막힌 사내망**에서는 Pages 게이트웨이를 쓰세요.
  Pages Functions(`functions/api/[[path]].js`)가 `/api/cctv` 만 정확 일치로 가로채고 나머지 `/api/*` 는
  Service Binding(`env.API_WORKER`)으로 Worker에 그대로 넘기므로 `/api/rwis/api/cctv` 도 그대로 도달합니다.
- 프리픽스를 떼고 넘기므로 기존 `bionda` 의 `/api/health`, `/api/cctv`(19지점 관제), `/api/forecast` 등과 **겹치지 않습니다.**
- `/rwis/*`·`/api/rwis/*` 는 bionda 자체의 `/api` 요청 한도(IP당 60초) 카운터를 쓰지 않습니다.
- 환경변수: `ITS_API_KEY`(이미 등록된 것을 그대로 사용), 필요하면 `RWIS_SOURCE_URL`·`RWIS_BASE`·`CCTV_SOURCE_URL` 추가.
  `RWIS_SOURCE_URL` 이 없으면 기상청 RWIS 3단계 API를 직접 호출합니다(무료 플랜 CPU 한도 주의).
- 단일 파일 번들(Quick Edit)에도 포함됩니다: `npm run build:worker`

```bash
# 직접 Worker (*.workers.dev)
curl -s "https://bionda.herego.workers.dev/rwis/api/status" | head -40
# Pages 게이트웨이 (사내망 우회 경로)
curl -s "https://bionda.pages.dev/api/rwis/api/status" | head -40
curl -s "https://bionda.pages.dev/api/rwis/api/cctv" | head -20
curl -s "https://bionda.pages.dev/api/rwis/api/stream?cctvId=cctv00005751" | head -20
```

테스트: `npm test` (`tests/rwis-route.test.js` 가 `/rwis`·`/api/rwis` 위임·프리픽스 제거·쿼리 전달·기존 `/api/*` 무영향을 확인)

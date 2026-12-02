# 비온다? × 날씨봇 (Bionda) 유지보수 · 아키텍처 · 변경 이력서

> 본 문서는 한국도로공사 고령지사 관할 **고속국도 제12호선 광주대구선(`함양IC 95.0k ~ 옥포JC 176.0k`, 기상청 도로노선 `var=14` / 위험기상 `012선`)** 실시간 기상·도로살얼음 관제 대시보드의 영구 유지보수 기준서입니다.
> - 전체 시스템 개요 및 실행 방법: [`README.md`](../README.md)
> - 페이지별 API 호출 주기·캐시·용량 분석: [`docs/API_REFRESH_AND_CAPACITY.md`](API_REFRESH_AND_CAPACITY.md)
> - 재난경보·도로살얼음 상시 수집 설계서: [`docs/재난경보-상시수집-작업지시서.md`](재난경보-상시수집-작업지시서.md)
> - 타 지사 전환(Multi-Branch) 설계 기준서: [`docs/BRANCH_MIGRATION_GUIDE.md`](BRANCH_MIGRATION_GUIDE.md)

---

## 1. 배포 토폴로지 및 안정판(`v1.0.0-stable`) 보존 현황

### 1.1 실운영 저장소 및 배포 경로

| 구분 | 저장소 / 경로 | 실서버 URL | 역할 |
|---|---|---|---|
| **주 저장소 (Primary)** | `PoeticEcho/bionda` (`main`) | `https://bionda.pages.dev` | Cloudflare Pages 정적 호스팅 + Pages Functions(`/api/*`, `/share/status.json`) + `API_WORKER` Service Binding 연동 |
| **미러 저장소 (Mirror)** | `PoeticEcho/etc` (`bionda/`) | `https://poeticecho.github.io/etc/bionda/` | GitHub Pages 정적 백업 프런트엔드 (`public/*` 동기화, API는 `bionda.pages.dev` 기본 호출) |
| **단일 파일 번들** | `dist/bionda-worker.standalone.js` | `npm run build:worker` | Cloudflare Worker 대시보드 Quick Edit 수동 복구용 독립 번들 |

### 1.2 기능 안정판(`v1.0.0-stable` · 2026-11-27) 보존 좌표
24×7 실운영 검증 기준이 되는 기능 안정판은 `main` 브랜치의 일일 브리핑 이미지 자동 커밋이나 향후 기능 작업과 무관하게 언제든 즉시 복원할 수 있도록 아래 브랜치·태그·릴리스로 동결 보존되어 있습니다.

| 구분 | 보존 브랜치 | 고정 태그 / 릴리스 | 기준 커밋 SHA (동결 시점) |
|---|---|---|---|
| **주 저장소 (`PoeticEcho/bionda`)** | `release/v1.0-stable-20261127` | [`v1.0.0-stable`](https://github.com/PoeticEcho/bionda/releases/tag/v1.0.0-stable) | `758c47238437279ccea100596b3163f026640f6b` |
| **미러 저장소 (`PoeticEcho/etc`)** | `release/bionda-v1.0-stable-20261127` | `bionda-v1.0.0-stable` | `1be6a39cac51ac4339ba94bfb0f158ed8f54fdc1` |

> **최신 실운영 반영본 (`2026-12-02` 기준)**: `PoeticEcho/bionda` (`main` · `1aa7039d` + 호출 주기 문서 최신화), Cloudflare Workers `bionda` (`[placement] mode = "smart"` + 분당 Cron `WeatherAlertCollection` SQLite DO 상시 경보 수집 1단계 병행 운영) 및 Cloudflare Pages `bionda.pages.dev` 자동 배포 연동.

### 1.3 5대 핵심 화면 구성
1. **`/` (`public/index.html`, `public/app.js`, `public/minimap.js`)**: 도로기상 상황판 (8개 관심지역 카드 + 남원~옥포 노선 미니맵 + 11개 도로관측소 스트립 + Windy/KMA HSR 레이더/CCTV + 지역 상세 `#region/...` 12h 타임라인·ICON 앙상블 6h·살얼음/제설 의사결정)
2. **`/hourly` (`public/hourly.html`, `public/hourly.js`)**: 13개 읍·면·동 1시간 단기·초단기예보 매트릭스 (기본 24시간, 고유 12격자, 기상청 날씨누리 10분 초단기 `nph-dfs_vsrt_grd` 자동 정합, Edge 공유 `Last-Good` 스냅샷 `<0.1s` 즉시표출 + 백그라운드 SWR, `hard=1` 10분 쿨타임, 지역별 날씨누리 읍·면·동 직행 딥링크)
3. **`/rwis` (`public/rwis.html`, `public/rwis.js`, `public/rwis-data.js`)**: 50인치 상황실 TV 전용 도로살얼음상황판 (`1920×1080` 단일 화면 무스크롤, RWIS 8개 콘존 양방향 지도 + 7개 관측소 콜아웃 + 13개 지역 기온 배지 + `6h 실측 + 2h 예측` 스파크라인 + 특이사항 속보 + 62지점 CCTV + 모바일 `[⛶ 지도 크게]` 회전·확대 뷰어)
4. **`/diagnostics.html` (`public/diagnostics.js`)**: 6대 데이터 파이프라인 시각 정합성·불변식 독립 병렬 진단 및 도로공사 공식 격상 알림·차임벨 시뮬레이터
5. **`/history-72h.html` (`public/history-72h.js`)**: 제설근무표(예비살포·본살포) 전·후 기상 매칭(`T-2h / T=0 / T+2h`) 사후분석 및 엑셀 호환 UTF-8 BOM CSV 추출 (**수동 실행 전용 · 평시 API 호출 `0`**)

---

## 2. 공간 범위 및 데이터 무결성 7대 불변식 (Invariants)

유지보수나 기능 수정 후에도 아래 **7가지 불변식**은 절대 깨져서는 안 됩니다 (`npm test` 106개 단위 테스트로 상시 검증).

1. **3단계 공간 스코프 분리 (`lib/bionda-core.js` → `buildRoadRiskPayload`)**
   - `allRouteSummary`: `무안IC~옥포JC(012선 전구간)` (`0.0k ~ 176.0k`)
   - `corridorSummary`: `남원(50.0k)~옥포JC(176.0k)` (서→동 기상 유입 선행 감시 포함)
   - `branchSummary`: **`함양IC(95.0k)~옥포JC(176.0k)`** (고령지사 관할 본선 — 8개 RWIS 콘존 `160~230` 및 7개 도로기상관측소 `14206, 14409, 14207, 14208, 14209, 14103, 14410`)
2. **`No False Safety` (결측 `null` vs 유효 `0등급` 엄격 분리)**
   - `normalizeRiskGrade(raw)`: 유효 정수 `0..3`만 등급으로 인정하며, `null / undefined / '' / -999`는 반드시 `null`(`정보 없음`)로 유지합니다 (`0등급 = 안전` vs `null = 정보 없음`).
   - **링크 합계 불변식**: 모든 공간 요약에서 항상 `total1km === sum(iceCounts) + missingIceCount`가 성립해야 합니다.
3. **기상청 공식 `SFS` 노면상태 코드(`1~15`) 및 위험도 순위(`surfaceSeverityRank`)**
   - `1:건조`, `2:습윤`, `3:적설`, `4:결빙`, `5:서리`, `6:슬러시`, `7:습윤(제설제)`, `10:저시정`, `11:수막`, `12:화학습윤`, `13:임계습윤`, **`14:습기(Damp)`**, `15:눈·결빙`.
   - 단순 수치 비교(`surfaceCode >= 4`)를 금지하며(영상 구간에서 `14 습기` 적색 오경보 방지), 복수 관측소 병합 시 반드시 `surfaceSeverityRank`(`결빙 9 > 임계습윤/서리 8 > 적설/슬러시 7 > 수막 6 > 습윤 5 > 화학습윤 4 > 습기 3 > 저시정 2 > 건조 1`)를 사용합니다.
4. **도로기상관측(`TR1·TA`) 단일 진실 공급원 (Monotonic SSOT)**
   - `SHARED_ROAD_OBS_KEY` (`weather-watch:shared-road-obs:v1`)를 통해 탭 간 관측시각(`tm1`)이 단조 증가(`incomingTm >= currentTm`)할 때만 갱신하여 페이지 간 온도 역전을 원천 차단합니다.
5. **단기예보 회차 역행 방지 (`Monotonic Forecast Generation`) · 날씨누리 10분 초단기 정합성**
   - `baseShort(now)`는 발표 시각 +11분(`02:11, 05:11, ..., 23:11 KST`)부터 신규 회차를 조회하며, 상류 일시 타임아웃 시에도 `-180분` 구회차로 후퇴하기 전에 `kma-stale` 및 `short12-last-verified` 최신 회차를 우선 보존합니다.
   - `typ02 getUltraSrtFcst`(:30 1회/시간)와 날씨누리 10분 초단기(`nph-dfs_vsrt_grd`) 간 시차로 인한 강수 오표출을 막기 위해 `reconcileShortTerm12WithVsrt10Min()`으로 `+1h~+6h`를 자동 정합화합니다. **주의**: KMA CGI는 2개 이상 병렬 호출 시 쓰로틀/타임아웃이 발생하므로 반드시 **순차 1연결 + `(tmfc, tmef, var)` 15분 불변 캐시**를 유지합니다.
   - `1mm 미만`은 가짜 `0.1mm`로 변환 표기하지 않으며(`formatPrecipLabel`: `<1mm`/`1mm 미만`, 미량 `PTY=5·6·7`은 `빗방울`·`눈날림`/`0.1mm 미만`), 상세 화면 `"앞으로 6시간 (ICON 앙상블)"` 표의 기온은 항상 기상청 예보 기온(`kh.temp`)으로 병합해 상단 타임라인과 `0.0°C` 오차로 일치해야 합니다.
   - 13개 전 지역은 공식 10자리 행정동 코드(`dongCode`)를 유지해 상세 모달에서 날씨누리 해당 읍·면·동(`#dong/{dongCode}/...`)으로 직접 연계되어야 합니다.
6. **한국도로공사 공식 격상 알림 및 50인치 TV·모바일 겸용 규격 (`public/ice-alert-modal.js`, `public/rwis.css`)**
   - `rwis.html`은 `1920×1080` 해상도에서 항상 `document.documentElement.scrollHeight === 1080` 무스크롤을 유지해야 합니다.
   - 주의(2단계)·위험(3단계) 격상 팝업은 **1분(`60초`) 자동 닫힘(스크롤/터치 시 최초 노출 기준 최대 5분 읽기 보호)**, **상단 8구간 현황바(TV 8칸 / 모바일 2열×4행 가로형 컴팩트 바)**, **TV 4칸 동시 격상 시각 그룹 그리드**, **모바일 `dvh` 3단 Flex + `safe-area-inset-bottom`**을 유지하며, 사용자 직접 확인(`ICE_ALERT_ACK_KEY`, 탭/페이지 간 `storage`·`visibilitychange`·`stnIds` 실시간 공유)과 자동 닫힘(`ICE_ALERT_DISMISS_KEY`)을 엄격 분리합니다. 닫힌 후에도 지도·카드 점멸은 지속됩니다.
7. **정기 브리핑 워킹트리 무결성 (`scripts/publish-share.py`)**
   - 매일 `08:00`·`18:00` KST GitHub Actions(`share-briefing.yml`) 실행 시 `git add` 대상(`public/share/{morning,night}.{png,json}`) 외의 파일을 수정하면 `git pull --rebase origin main`이 `exit code 128`로 실패하므로, `public/api/briefing.json` 생성은 반드시 `--write-briefing` 플래그가 명시된 경우에만 수행합니다.

---

## 3. 백엔드 API 엔드포인트 및 캐시 정책 요약

| 엔드포인트 | 원천 주기 | Worker / Pages Edge 캐시 | 비고 |
|---|---|---|---|
| `/api/road-obs?line=14` | 1분 | 메모리 `45s`, Edge `30~45s` (`Last-Good 15m` 백업) | `[1,2,3,5,8]분` 순차 탐색 |
| `/api/road-risk?roadNum=012` | 5분 | 메모리 `4m`, Edge `max-age=120, s-maxage=210` | `FRG`/`FOG` 개별 시각 추출 · 3종 공간 요약 |
| `/api/rwis/api/rwis` | 5분 | Edge `120s` · 콘존 마스터 `6h` | 5.6MB 위험표 `ReadableStream` 추출 (`FR`/`VR` 분리) |
| `/api/cctv` | 15분 | Pages/Worker Edge `15m` + Worker `30m STALE` 백업 | ITS Open API (`18s` 타임아웃 · Smart Placement) 19개 거점 + 본선 62지점 |
| `/api/short-term-12?roster=13` | 단기 3h / 초단기 10m (`nph-dfs_vsrt_grd` + `typ02`) | **Fresh `≤4m`(:05/:15/:25/:35/:45/:55 경계) + 공유 `Last-Good 12h` SWR + `hard=1` 10분 쿨타임 메타(`short-term-12-hard-meta`)** | 날씨누리 10분 초단기(+1h~+6h) 자동 정합 + 콜드 `<0.1s` 즉시 반환 + 정적 스냅샷 3시간 주기 갱신(`refresh-short-term-snapshot.yml`) |
| `/api/short-term-12?view=aws` | 1분 (`nph-aws2_min`, 화면 5분 확인) | Worker 메모리 `2m`, **정상 관측 한정 공유 Edge `90s`(`max-age=0, s-maxage=90`)**, 브라우저 탭 `5m` | 13개 지역 대표 AWS 추출 (KST 당일·`15m` 미만 유효값만 노출, 빈 응답·`502` 미캐싱) |
| `/api/alert-collection` (`/history`) | Worker Cron 매분 (`* * * * *`) | `no-store` (SQLite DO `WeatherAlertCollection`) | 무인 시간 포함 `warnings(2m)` · `fsm(5m +1/+14m)` · `frg(5m +3/+16m)` 영속 수집 및 공백·복구 조회 |
| `/api/road-obs-trend?line=14&hours=6` | 30분 슬롯 | 메모리 `5m`, Edge `10m` (과거 불변 슬롯 `6h`) | 8개 구간 카드 `6h 실측 + 2h 예측` 스파크라인용 |
| `/api/road-obs-history` | 수동 호출 | 과거 불변 슬롯 메모리·Edge `6h` | 72h 제설근무 매칭·CSV 전용 (1회 ≤37슬롯 제한) |
| `/api/data-health` | 진단 호출 | Edge `45s` (`?force=1` 시 `no-store`) | 파이프라인별 개별 데드라인(`6~11.5s`) 적용 |
| `/api/briefing` & `/share/status.json` | 일 2회 (`08:00`·`18:00` KST) | `/api/briefing` Edge `30m` · `status.json` `no-store` | `200 KiB` 이하 PNG + SHA-256 해시 검증 |

---

## 4. 단계별 개발 및 개선 이력 (Changelog)

- **P0 ~ P2.5 (초기 고도화)**:
  - `rwis.js` 응답 경량화 (`188KB → 13.4KB`), 영하(`<0°C`) vs 결빙경계(`0°C`) 판정 통일, 10분 통신 단절 시 통합인증 확인 팝업(`net-health.js`), 50인치 TV 잔상방지(`tv-guard.js`), 3탭 상단 실시간 배지 통일, 6h 실측 + 2h 열관성·복사냉각 예측 인라인 스파크라인 구축.
- **P3 ~ P4-4 (플래그십 지도 · 강제 새로고침 · 실시간 정합성 일원화)**:
  - RWIS 5.6MB 스트리밍 파서 전환, 7개 관측소 카드 `2·2·1·2` 무충돌 배치 및 최하위 지시선 레이어(`map-leader-underlay`), 5분 내 2회 이상 새로고침 클릭 시 전 계층 캐시 우회(`hard=1`), `SHARED_ROAD_OBS_KEY` SSOT 도입 및 Worker 요청 간 `INFLIGHT` 미결 Promise 교착 제거(`7debf5e2`).
- **3자 정밀 감사 대응 `P0` (`STEP 1` + `STEP 2` + 도로공사 공식 격상 알림, `dc349b02`)**:
  - 단기예보 회차 역행(`17:00 → 14:00`) 차단, RWIS `0(안전)` vs `null(정보 없음)` 분리, 이정 오표기 교정(`함양IC 95.0k ~ 옥포JC 176.0k`), `FR/VR` 및 `FRG/FOG` 개별 시각 병기, 도로공사 공식 `주의`·`위험` 격상 팝업 모달 및 점멸 표시 구현.
- **`STEP 3 · STEP 4 · STEP 5` 완성 (운영 진단 · 브리핑 채널 · 72h 제설 사후분석)**:
  - `STEP 3`: `publish-share.py` `force=1` 원천 강제 조회, `/api/briefing` 실시간 Edge 캐시 엔드포인트 추가 및 `llms.txt` 정비.
  - `STEP 4`: `/api/data-health` + `/diagnostics.html` 구축 및 메인 상황판 카드 `실측` / `모델` 원천 배지 명확화.
  - `STEP 5`: `/api/road-obs-history` + `/history-72h.html` 구축 (72시간 수동 분할 조회, 예비·본살포 `T-2h / T=0 / T+2h` 기상 근거 자동 매칭, 엑셀 호환 UTF-8 BOM CSV 다운로드).
- **모바일 긴급 버그 수정 (`e24b734b`)**:
  - `diagnostics.js` + `worker.js`: 모바일 콜드 PoP에서 발생하던 `signal timed out`을 해소하기 위해 프런트엔드를 6개 개별 Edge 캐시 엔드포인트 독립 병렬·점진 렌더링으로 전환하고 `/api/data-health`에 Edge 캐시 재사용 및 파이프라인별 개별 데드라인 적용.
  - `rwis.html` + `rwis.css` + `rwis.js` + `rwis-data.js`: 모바일·태블릿(`<= 1320px`) `[⛶ 지도 크게]` 클릭 시 `100vw × 100dvh` 전체화면 인터랙티브 지도 뷰어(`340%` 세로 채움 슬라이드 · 주의/위험 구간 자동 포커스 · 핀치줌 · `↻ 가로한눈에` 90° 회전 보기 · 안드로이드 뒤로가기 연동) 구현.
- **도로살얼음 격상 알림 팝업 50인치 TV 무조작 고도화 (`cc17e290`)**:
  - 확인 버튼 `확인 (60초)` → `0초` 1분 자동 닫힘 카운트다운, 상단 8개 전 구간 노선 현황바, 4칸(`4열`) 무스크롤 그리드 및 동일 격상 시각 자동 그룹화(`ICE_ALERT_STATE_KEY`) 반영.
- **실운영 모니터링 4대 개선 및 안정판 동결 (`b31fbf0b` → `758c4723` / `v1.0.0-stable`)**:
  - **`/hourly` 공유 Last-Good 스냅샷 즉시표출(`7~11초 → 51~82ms`) + 백그라운드 SWR**: Edge 공유 `Last-Good`(`12h`) 및 브라우저 로컬 캐시(`12h`) 도입, `alignShortTermSnapshotToNow` 시간열 자동 정렬, `mixedGeneration` 시 캐시 비활성화 병목 해소.
  - **`"앞으로 6시간 (ICON 앙상블)"` 기온 괴리 해소**: `weather.js`에서 기상청 시간별 예보 기온·습도·풍속을 병합하여 상단 타임라인과 `0.0°C` 오차로 일치.
  - **기상청 `SFS` 공식 코드(`1~15`) 정립 및 `SFS=14(습기)` 오표기·적색 오경보 수정**: `14: '습기'` 정식 반영 및 위험도 순위 `surfaceSeverityRank` 적용.
  - **`morning.png`·`night.png` 정기 발행 복구 및 `"기상청 시간별예보"` 문구 통일**: `publish-share.py`의 `--write-briefing` 분리로 CI `git pull --rebase` 충돌(`exit code 128`) 근절, 공유 PNG 섹션명을 `"기상청 시간별예보"`로 통일.
  - **타 지사 전환 설계 가이드 수립 (`docs/BRANCH_MIGRATION_GUIDE.md`)** 및 `v1.0.0-stable` 보존 브랜치·태그·릴리스 생성.
- **현장 모니터링 7대 핫픽스 (`2026-11-28`, `c26203ad` · `808078e3` / 미러 `0614c741`, 모달 UX 5건 + 단기예보 스냅샷/강제갱신 2건)**:
  - **Item 1 (탭/페이지 간 Ack 공유 & 자동 닫힘 분리)**: `evaluateBranchIceEscalations()`의 `jumpedUp` 조건에도 `unackedActive`·교차 `stnIds` 검사를 적용하고, `visibilitychange` + `storage` 이벤트로 타 탭 Ack 즉시 닫기 연동. 1분 자동 닫힘/5분 상한 만료는 `ICE_ALERT_DISMISS_KEY`로 분리해 사용자 직접 확인(`ICE_ALERT_ACK_KEY`, `mode: 'ack'`)과 혼동 방지.
  - **Items 2·3·4 (모바일 격상 모달 전면 최적화)**: `stripCells.style.gridTemplateColumns` 인라인 덮어쓰기 제거 후 `@media (max-width: 680px)`에서 2열×4행 가로형 컴팩트 바(무잘림 축약명 + 상태·시각)로 전환. `.kec-ice-modal`에 `max-height: min(90dvh, calc(100dvh - 24px))` + 3단 Flex(`.kec-ice-head`·`.kec-ice-foot-wrap` 고정 + `env(safe-area-inset-bottom)`, `.kec-ice-body` 단독 스크롤) 적용, 모바일 상단 배너 중복 문구 제거 및 카드 세로 부피 압축.
  - **Item 5 (클릭 포커스 & 스크롤/터치 5분 타이머 보호)**: 경보 타이틀 클릭 시 즉시 닫힘, 세부 카드·8구간 현황 셀 클릭 시 닫힘과 동시에 미니맵(`app.js`)/노선지도(`rwis.js`) 해당 구간으로 자동 포커싱. 본문 스크롤·터치 시 카운트다운 일시정지/연장(최초 노출 기준 최대 5분 상한 도달 시 닫힘 + 동일 격상 재오픈 방지).
  - **Item 6 (`public/api/short-term-12.json` 3시간 주기 자동 최신화)**: `scripts/build-static-snapshot.js`를 `/api/short-term-12?roster=13` 기준·`--short-term-only` 경량 모드로 정비하고, KMA 8회 발표 직후(+20분) 실행되는 `.github/workflows/refresh-short-term-snapshot.yml` 구축(월 ~240회, Cloudflare Pages 무료 500회/월 한도 내 유지).
  - **Item 7 (`hard=1` 10분 쿨타임 + 10분 격자 보강 + `hourly.js` 캐시 보호)**: `caches.default` 전용 메타 키(`https://bionda-edge-cache.internal/api/short-term-12-hard-meta`)에 마지막 강제갱신 시각(`lastHardSuccessAt`)·결과를 저장해 Isolate 재시작에도 10분 쿨타임(`HARD-COOLDOWN`) 유지, 10분 경과 시 `nph-dfs_vsrt_grd` 10분 격자(핵심 변수 `T1H/RN1`) 단일 패스 보강(실패 시 `typ02` 안전 폴백). `hourly.js`는 요청 성공 전 로컬 캐시 선삭제를 제거해 장애 시 구 정적 스냅샷 역행을 원천 차단하고 쿨타임 카운트다운 안내 표시.
- **CCTV `UPSTREAM_TIMEOUT` 핫픽스 (`2026-11-29`, `58f7f547`, `cctv-check.yml` 실패 대응)**:
  - `lib/cctv-its.js`: 해외 PoP/냉시동 TLS 구간에서 10초 직후 끊기던 `CCTV_UPSTREAM_TIMEOUT_MS`를 `10s → 18s`로 상향하고 `CCTV_STALE_MAX_SECONDS(30분)` 상수화.
  - `cloudflare/worker.js` + `lib/cctv-pages.mjs`: Worker `/api/cctv`에 30분 Last-Good `STALE` 백업 추가, `API_WORKER`가 이미 `UPSTREAM_TIMEOUT`인 경우 별도 `CCTV_SOURCE_URL`이 없을 때 Pages의 중복 18초 `local()` 재대기 차단.
  - `wrangler.toml`: `[placement] mode = "smart"` 활성화로 해외 GitHub Actions 러너·외부 호출 시에도 한국 상류(기상청·국토부 ITS) 인접 실행 최적화.
- **기상청 날씨누리 10분 초단기 정합화 및 지역별 딥링크 수정 (`2026-11-29`, `5a8354d5` / 미러 `32aa6254`)**:
  - **10분 초단기예보 자동 정합 (`lib/bionda-core.js`, `cloudflare/worker.js`, `server.js`, `lib/hourly-roster.mjs`)**: 매시 `:30` 1회만 발표되는 `typ02 getUltraSrtFcst`와 매 10분 발표되는 날씨누리(`nph-dfs_vsrt_grd`) 간 시차로 발생하던 취소 강수 오표출(예: `23:30` 남상면 눈날림·옥포읍 빗방울눈날림이 `23:40`에서 해제됐음에도 잔존)을 해소하기 위해 `reconcileShortTerm12WithVsrt10Min()`을 일반/강제 조회 모두에 적용. +1h~+6h `PTY` 순차 조회(1연결·15분 불변 캐시) 후 변동·강수 시간대만 `RN1`·`POP`·`SKY`와 근접 `T1H`를 정밀 보강하고, Edge 캐시 경계도 10분 발표 시각(`:05/:15/:25/:35/:45/:55`)에 정렬.
  - **`1mm 미만`·미량 강수(`PTY=5·6·7`) 정직 표기 (`public/hourly.js`, `public/rwis.js`, `public/share.js`, `public/diagnostics.js`)**: `1mm 미만`을 가짜 `0.1mm`로 오표기하던 로직을 `formatPrecipLabel()`로 교정(일반 강수 `<1mm` / `1mm 미만`, 미량 `빗방울`·`눈날림` / `0.1mm 미만`), 상단·상세·브리핑·진단 시각 표시에 최신 10분 `vsrt10mBase` 우선 반영.
  - **기상청 날씨누리 읍·면·동 직행 딥링크 (`lib/bionda-core.js`, `public/hourly.js`)**: 13개 전 지역에 날씨누리 공식 10자리 행정동 코드(`dongCode`, `fullAdmin`)를 매핑하고 `buildKmaShortTermUrl(region)`으로 `#dong/{dongCode}/{lat}/{lon}/{시도 시군구 읍면동}/SEL/{읍면동}` 해시 링크를 동적 생성해, 지역 상세 모달의 `기상청 날씨누리 (...) ↗` 클릭 시 해당 읍·면·동 예보 화면으로 바로 연계(구 캐시·스냅샷 폴백 지원).
  - **테스트 시간 결정성 보강 (`lib/cctv-its.js`, `tests/kma-nuri-parity.test.js`)**: `fetchedAt`에 `new Date(Date.now())` 적용 및 날씨누리 정합·딥링크 회귀 테스트 3건 추가(총 `106/106` 통과).
- **RWIS 결측·지연 핫픽스, API 호출 최적화(1~4순위), 데스크톱 `100dvh` 무스크롤 비례 레이아웃 및 P0 재난경보 상시 수집 1단계 (`2026-12-01 ~ 12-02`, `85432702` ~ `1aa7039d`)**:
  - **RWIS 무관측소 구간·센서 결측(`-999`)·상류 지연 배지 (`85432702`)**: 경보 판정용 `stnIds`와 표시 참고용 `nearStnIds`(`180·200·220` `인접 … 참고`)를 엄격 분리하고, `-999` 결측 배지(`⚠ 센서 미수신` / `미수신 / 센서 결측 · 점검중`) 및 `25분+` RWIS 상류 지연 배지(`RWIS HH:MM ⚠지연`) 추가.
  - **API 호출·캐시 1~4순위 및 3탭 주·야간 테마 동기화 (`a29e1b61`, `eceedbf4`)**: `hourly.js` 전 자동 타이머 가시성 가드 통일 + 정각(`HH:00`) 로컬 시간축 이동(`applyTopOfHourShiftOrFetch`) 분리(단기 `+11분20초` 일 8회 · 초단기 `:36분15초` 전용 조회), `rwis.js` `fetchRoadObsShared` 중복 병합 + 5분 경계 `0~3.5초` 미세 지터 및 추세·CCTV `1.5~7.5초` 지연 분산, `view=aws` 정상 관측 한정 공유 Edge 캐시(`90초`), `/api/road-obs` `1분 전` 대기기온 미병합 시 `2분 전` 보완, 전 탭 주·야간 모드(`weather-watch:settings:v2`, 기본 야간) 연동.
  - **데스크톱 `100dvh` 즉시 무스크롤 & 우측 13개 읍·면·동 비례 맞춤 (`74ef8209`, `41e378ff`)**: `@media (min-width: 1321px) and (min-height: 860px)`에서 전체화면 진입 전에도 즉시 `100dvh` 무스크롤 비례 레이아웃 적용 및 우측 `#sidePanelShort6` 13개 행 균등 비례 확장(특보 카드 증가 시 자동 축소·스크롤 전환, 모바일 영향 `0`).
  - **P0 재난경보·도로살얼음 무인 상시 수집 1단계 (`1aa7039d`)**: `wrangler.toml` 분당 Cron(`* * * * *`) 및 SQLite Durable Object `WeatherAlertCollection`(`cloudflare/weather-alert-collection.js`) 도입으로 접속자 `0명` 시에도 5개 시·군 특보(`2m`, `#7777END` 완결 검증)·RWIS `FSM`(`5m +1m`, `+14m` 백필)·012선 `FRG`(`5m +3m`, `+16m` 백필) 변동·공백 이력을 영속 저장하고 `/api/alert-collection`·`/history` 제공 ([`docs/API_REFRESH_AND_CAPACITY.md`](API_REFRESH_AND_CAPACITY.md)).

---

## 5. 일상 유지보수 및 장애 대응 명령어

### 5.1 빌드 및 전체 단위 테스트 (`106개`)
```powershell
# 1. lib/bionda-core.js 또는 cloudflare/worker.js 수정 시 단독 번들 동기화 (필수)
npm run build:worker

# 2. 전체 단위 테스트 실행 (Node 20+, Windows 시스템 루트 CA 사용)
node --use-system-ca --test tests/*.test.js
```

### 5.2 `git.exe` 차단 환경에서의 배포 및 안정판 복원 (`gitless-github`)
사내 보안 정책으로 `git.exe` / `gh.exe`가 제한된 환경에서는 `gh_api_helper.py`를 사용하여 원격 커밋·푸시 및 안정판 다운로드를 수행합니다.

```powershell
# A. 변경 파일 원자적 커밋 & 푸시 (PoeticEcho/bionda)
python "$env:USERPROFILE\.gemini\config\skills\gitless-github\scripts\gh_api_helper.py" commit `
  --repo "PoeticEcho/bionda" `
  --branch "main" `
  --base-dir "c:\Download\bionda" `
  --message "유지보수 내역 요약" `
  --files "수정한파일1" "수정한파일2"

# B. 비상시 v1.0.0-stable 보존 브랜치 전체 원본 내려받기
python "$env:USERPROFILE\.gemini\config\skills\gitless-github\scripts\gh_api_helper.py" download `
  --repo "PoeticEcho/bionda" `
  --branch "release/v1.0-stable-20261127" `
  --dest "c:\Download\bionda-restore"
```

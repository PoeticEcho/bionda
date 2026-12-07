# BIONDA — Durable Objects SQL Read Efficiency Audit

감사 기준일 2026-12-07 · 코드 `f3905e0` · 분석 전용

이 문서의 본문과 SQL 인벤토리는 수정 전 기준이다. 후속 수정 및 검증 결과는 마지막 절에 기록했다.

## 결론

**가장 먼저 줄일 읽기는 `WeatherAlertCollection`의 종료 이력 조회, 특보 상태 집계, 복구 후보 조회, 푸시 임대 만료 조회다.** 격리 환경에서 다음 네 가지 비용을 각각 재현했다.

| 후보 | 격리 실측 | 먼저 검토할 개선 |
|---|---:|---|
| P0 · `/dashboard` 종료 이력 | 90일 이력에서 요청당 142,568행. 같은 ETag의 `304`도 142,568행 | 기존 부분 인덱스로 최근 24시간에 검색 범위를 한정하고, 응답 버전과 유효시간이 같은 요청은 SQL 전에 처리 |
| P0 · `/warning-notices` 특보 상태 집계 | 요청당 724행 중 한 집계가 721행 | 같은 회차·저장 세대의 정확한 집계를 공유하고, 완료 회차 카운트는 창 이동과 백필 때 갱신 |
| P0 · `/tick` 복구 후보 | 30일 적체 모의에서 후보 SQL 한 종류만 1,478,146행/일 | 기존의 재시도 순서를 인덱스로 지원하고, 선택 결과 일치 검증 |
| P0 · `/tick` 푸시 임대 정리 | 보관 발송 3,000건 중 만료 대상 0건에서 4,320,000행/일 | `sending` 부분 인덱스로 만료 후보만 조회 |

비온다가 차지한 계정 총량은 사용자 캡처로 확인했다. **어느 운영 쿼리가 469만 행을 얼마나 차지했는지는 미확정**이다. 같은 한도에 도달할 수 있는 경로가 둘 이상 재현됐다. 객체별 요청 건수에는 SQL당 비용과 요청 종류가 없으므로 비용 비중을 계산하는 데 쓰지 않았다.

## 1. 계정 관측과 감사 범위

| 지표 | 사용자 캡처 기준 |
|---|---:|
| SQL rows read | 4,690,000 / 5,000,000 · 93.8% |
| 남은 읽기 | 310,000행 |
| SQL rows written | 22,950행 |
| Requests | 1,240건 |
| Duration | 647 GB-sec |
| Storage | 13.26 MB |
| 두 객체의 최근 24시간 오류 | 0건 |

두 대상은 `WeatherAlertCollection / goryeong-012`와 `AwsRefresh / kma-aws-r13`이다. 수치는 캡처의 관측값이며, 쿼리별 운영 측정값이나 완전한 24시간 총량으로 환산하지 않았다. 무료 일일 한도는 UTC 자정에 초기화된다. 목표는 두 객체 합산 **500,000행/UTC 일 이하**, 즉 화면에 표시된 읽기 한도의 **10% 이하**다. [Cloudflare Durable Objects 과금](https://developers.cloudflare.com/durable-objects/platform/pricing/)

**원 감사 변경 범위.** 운영 요청·부하 테스트, 운영 SQL 계측, 수집 중단, 배포, 데이터 삭제, 유료 전환은 수행하지 않았다. 원 감사에서는 이 보고서만 작성했다.

## 2. 측정 방법과 적용 범위

- 실제 번들의 수집기·푸시·AWS 코드를 Miniflare **4.20260730.0**, workerd **1.20260730.1**의 SQLite Durable Object에서 실행했다. 계측은 임시 복사본에만 삽입했다. 런타임이 지원하는 호환일은 **2026-08-06**, 운영 설정은 **2026-11-01**이다. 수치는 로컬 엔진 계수로 보고하며 운영 청구 대조에는 별도 확인이 필요하다.
- 원본 코드와 번들에 있는 호출 위치를 비교해 SQL 진입점 87개를 식별했다. **SQL을 정의하는 85개 위치에서 실측**했고, 나머지 2개는 실행이 해당 SQL 위치에 귀속된 위임 함수다. 각 호출의 SQL 문자열, 함수·행, 실행 횟수, 네이티브 `rowsRead`·`rowsWritten`을 수집했다. 전체 결과를 소비하는 호출은 소비를 마친 뒤 기록했다. 첫 행만 쓰는 호출은 원본의 소비 방식으로 둬 실제 경로에 추가 읽기가 생기지 않도록 했다. 별도 복제에서 쿼리 결과 전체를 소비하는 비교 실측도 수행했다. [Cloudflare SQLite 커서 규격](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- `EXPLAIN QUERY PLAN`은 실측 집계에서 제외하고, 격리 DB에 같은 바인드 값으로 별도 실행했다. 표현식 인덱스, 부분 인덱스, 정렬용 임시 B-tree를 기록했다. `LIMIT`이나 반환 행수와 네이티브 읽기 수를 구분했다.
- **정상 모의일**은 가상 시계로 1,440회 `/tick`을 실행했다. 이력은 일 1,584행을 사전 적재하고 1·7·30·90일로 크기를 변경했다. 1,584는 소스 주기상 특보 현황 720 + FSM·VIR·FRG 각각 288회로 잡은 입력 가정이다. 종료 이력은 적재 시 198행당 1건, 공백 기록은 80행당 1건으로 배치했다. 실제 실행에서는 기상 상태 전이와 시각 경과로 이력·응답이 추가된다.
- **적체 모의일**은 30일의 슬롯에서 소스별 13번째마다 미완료를 넣고, 매 240분마다 12~35분 구간에 원천 실패를 모의했다. 특보 통보 백필 구간도 넣었다. **보관 이력 모의일**은 처리 완료된 푸시 발송 3,000건으로 시작했다. **푸시 live 부하**는 모의 구독 1·10·100·500개에서 190회 `/tick`과 통보 팬아웃을 실행했다. 기상청·푸시 전송은 로컬 모의 응답으로 대체했다.
- 대시보드·통보 동시 조회는 같은 시각의 1·10·100·500 요청 전체를 계산하되, 실행기는 50개 단위로 나눴다. 따라서 행 증폭 측정에는 사용할 수 있다. 인터넷 RTT, 500개 동시 연결 지연, Cloudflare 리전별 캐시 적중률을 이 값으로 판정할 수는 없다.

## 3. 실제 SQL 경로와 호출 빈도

| 진입점 | 코드 경로 | 확인한 빈도와 비용 |
|---|---|---|
| 예약 수집 | `cloudflare/worker.js`의 `scheduled()` → `AlertCollection.fetch('/tick')` → `collect`, `collectWarningNotices`, `auditStoredFsm`, `RoadPushStore.tick` | Cron은 매분이다. 공식 통보 시도·지연 제어와 현황·FSM·VIR·FRG 회차 판정이 별도로 실행된다. 저장 코드에서 `alarm()`, `setAlarm()` 경로는 발견되지 않았다. |
| 대시보드 | `public/shared-alerts.js` → Worker → `AlertCollection.fetch('/dashboard')`, `dashboardHeads()`, `fsmDisplay()` | 활성 탭에서 1분마다 조회한다. 첫 진입과 다시 보이는 시점에도 조회한다. `304` 판정 전에 종료 이력, 헤드, FSM 표시자료를 읽는다. `live`에서는 푸시 이벤트 연결 조회가 추가된다. |
| 공식 통보 이력 | `public/official-warning-notices.js` → `fetch('/warning-notices')` → `warningHealth()`, `warningNoticeStatus()` | 화면이 보일 때 1분마다 조회한다. 진단 화면에도 이 경로가 있다. 최근 통보 행은 제한되지만 상태 판정용 24시간 집계가 요청마다 실행된다. |
| 진단·이력 | `fetch('/status')`, `fetch('/history')`, Worker `/api/data-health` | 일반 진단과 별개로 `/api/data-health`도 내부 `/status`를 조회한다. `/history`는 호출자가 준 source·종류·시각·cursor에 따라 비용 차이가 크다. 보통 표시 개수만 제한되므로 희소 조건은 읽기 상한이 되지 않는다. |
| 공백 복구 | `claim()`, `retryGap()`, `claimFsmRecovery()`, `collectClaim()`, `recoverWarningNotices()` | 특보 현황은 최근·오래된 회차를 번갈아 고른다. FSM은 최근 120분 창과 오프셋을 사용한다. 공식 통보 백필은 수집이 성공한 시점의 복구 조건과 5분 간격을 따른다. |
| 푸시 | `RoadPushStore.tick()`, `observe()`, `observeWarning()`, `route()`, `status()` | 배포 설정은 `shadow`. 실제 전송용 due 쿼리는 `live` 조건을 거치지만, 보관 발송의 임대 만료 검사와 정리는 그 전에 실행된다. `/push/ops`는 관리자 요청에서 실행하며, 매분 `tick`의 내장 단계가 아니다. |
| AWS | Worker `serveAwsObservations()` → `AwsRefresh.fetch('/snapshot')`, `claim()`, `refresh()` | 정상 엣지 캐시에는 최대 90초 TTL을 설정한다. 캐시 미스·강제 옵션 요청은 DO에 도달한다. 대기 요청은 100ms부터 최대 750ms 간격으로 같은 한 행을 다시 확인한다. |

**같은 상태의 반복 읽기.** 정상일 `/tick`에서 헤드 기본키 조회 `W228`은 **24,081회·24,079행**, 푸시 기준 상태의 구간별 조회 `P101`은 **16,072회·16,064행**이었다. FSM·FRG 처리 직후와 푸시 tick 양쪽에서 대시보드 상태를 조합하는 경로가 있다. 같은 틱 안에서도 앞선 단계가 헤드나 기준 상태를 변경할 수 있어, 캐시 재사용 후보는 쓰기 경계를 확인한 뒤 검증해야 한다. 브라우저 조회에서는 `/dashboard`의 `304`와 `/warning-notices`의 반복 응답 모두 기존 SQL을 다시 실행했다.

## 4. 발견 사항과 개선 검증

### P0-1 · 종료 이력 스캔과 늦은 ETag 판정

- **SQL 및 실측.** `cloudflare/weather-alert-collection.js`의 `AlertCollection.fetch()` `W651`은 `recorded_at >= ?`와 종료종류를 조건으로 `ORDER BY id DESC LIMIT 100`을 실행한다. 90일 입력에서 쿼리 **142,562 읽기 / 0 쓰기**, 요청 전체 **142,568 / 0**이다. 동일 ETag의 `304`도 같은 값이었다. 실행 계획은 `SCAN alert_history`. 종료 이벤트가 적으면 100개를 찾기 위해 오래된 행까지 훑는다.
- **현재 일 추정.** 90일 입력에서 활성 탭 하나가 8시간 분당 한 번 대시보드를 보면 대시보드만 **68,432,640행/일**이다. 운영 이력의 건수·구성이 확인될 때까지 이 수치는 재현 입력의 스트레스 추정으로 사용한다.
- **개선 후 실측·추정.** 같은 쿼리에 기존 `alert_history_ended` 부분 인덱스를 지정한 격리 실험은 **16행/쿼리**, **22행/요청**이었다. 실행 계획은 날짜 범위 인덱스 검색과 제한된 후보 정렬이었다. 같은 90일 입력에서 기존·후보의 응답 ETag가 일치했고, 둘 다 후속 조건부 요청에 `304`를 반환했다. 단순 적용 모델은 8시간/탭 **10,560행/일**이다. 500탭에서는 여전히 **5,280,000행/일**이므로, 보고서 재사용과 조기 `304`를 함께 고려해야 한다.
- **비회귀 검증.** `id DESC` 순서와 100건 제한, 24시간 경계, `reduced`의 원래 JSON 조건을 유지한다. 사후에 저장된 과거 이력, FSM 신선도·지연 전환, 시각 경계에서의 만료, 푸시 이벤트 ID 연결이 바뀌면 이전 ETag를 무효화해야 한다. 동일 결과를 검증한 뒤 `200`과 `304`의 본문·헤더·SQL 호출 수를 각각 대조한다.

### P0-2 · 공식 특보 상태의 반복 COUNT

- **SQL 및 실측.** 같은 파일 `warningHealth()`의 `W281`은 `source='warnings'`, 24시간 슬롯 범위, `status='complete'`에 대한 `COUNT(*)`다. 인덱스 범위 검색이어도 준비된 회차를 훑는다. 요청당 **721 / 0**, 공식 통보 요청 전체 **724 / 0**이었다. `/status`도 이 함수를 부른다.
- **현재 일 추정.** 8시간/탭 기준 COUNT만 **346,080행/일**, 24시간이면 **1,038,240행/일**이다. 사용자 500명이 같은 회차에 요청해도 500번 실행됐다.
- **개선 후 모델.** 응답 또는 집계를 완료 슬롯 범위와 저장 변경에 따라 공유한다. 단순히 2분마다 COUNT를 한 번 실행하는 방식도 **721 × 720 = 519,120행/일**로 단독 목표를 넘는다. 따라서 정상 실행은 정확한 이동 창 카운트를 사용하고, 전체 범위 재집계는 재시작·정합성 검증 시 점검 경로로 한정한다. 목표 예산은 관련 창 유지에 **분당 20 SQL 읽기 이하**로 잡았으며 해당 수는 아직 구현 실측 전이다.
- **비회귀 검증.** 현재 식은 `예상 슬롯 수 − 완료 슬롯 수`이므로 아직 슬롯 행이 생성되지 않은 시간도 결측이다. 미완료 행만 세는 방식은 이 경우를 누락한다. 두 단계로 동일 회차를 완료하는 백필, 중복 완료, 재시작, 시각 이동, 24시간 만료, 빈 정상 회차를 대조한다. `warningHealth` 필드와 공식 발표·해제 자료 형식은 보존한다.

### P0-3 · 적체 상태에서 오래된 복구 후보를 정렬

- **SQL 및 실측.** `retryGap()`의 `W302`는 미완료 슬롯에서 임대와 재시도 조건을 검사하고 `ORDER BY COALESCE(attempt_minute,-1), slot LIMIT 1`로 후보를 한 개 고른다. 정상일은 **3,012회·6,024행**, 적체일은 **2,235회·1,478,146행**이었다. 적체 상태의 쿼리당 최대는 **3,342행**이다. SQL 전체 비용은 각각 **83,787행/일**, **1,567,751행/일**이었다.
- **개선 후 실측.** 같은 우선순위를 표현한 `(source, COALESCE(attempt_minute,-1), slot)` 미완료 부분 인덱스 실험에서 **2,235회·2,253행**, 최대 **3행**이었다. 연관 인덱스 후보들을 함께 적용한 적체일 전체는 **93,298행**이었다. 인덱스는 추가 쓰기 비용을 만들었다. 해당 재현에서 전체 `rowsWritten`은 **46,723 → 50,683행/일**이었다.
- **비회귀 검증.** 오래된 회차 기아, 최근/오래된 회차 교대, 동일 회차 중복 claim, lease 만료·재획득, 재시도 간격, 원천 `429`, 현재 회차 우선 조건을 재생한다. 격리 실험의 마지막 상태는 두 경우 모두 미복구 **42회**, 가장 오래된 공백 시각 동일이었다. 적용 전에는 회차별 선택 로그까지 일치하는지 확인한다.

### P0-4 · 푸시 임대 만료 검사

- **SQL 및 실측.** `cloudflare/road-push-store.js`의 `RoadPushStore.tick()` `P400`은 `state='sending' AND lease_until<=?`를 갱신한다. 3,000건 모두 이미 처리된 fixture에서 1,440회 실행해 **4,320,000행 읽기 / 0 쓰기**였다. `SCAN road_push_deliveries`. 발송 이력이 비어 있는 정상 fixture에서는 동일 경로가 **1,440행/일**이었다.
- **개선 후 실측.** 동일한 조건의 `(lease_until) WHERE state='sending'` 부분 인덱스로 격리 재시험 시 **2,880행/일**, 대상 없음에 따른 쓰기는 그대로 0이었다. 같이 시험한 인덱스가 포함된 전체 보관 이력 시나리오는 **4,402,347 → 82,215행/일**이었다.
- **비회귀 검증.** 임대 만료 후 `result_unknown`으로 바뀌어도 이미 수락된 통보가 재발송되지 않아야 한다. 반대로 아직 전송 가능한 pending/retry는 유지한다. 상태 변경, 동일 발송 fencing, 기기 등록·해지, 이전 배포의 보관 이력, 부분 인덱스 초기 생성 비용을 검증한다.

### P1 · 보조 경로의 변동 비용

| 경로와 호출 빈도 | 실측과 일일 예시 | 후보 및 검증 |
|---|---|---|
| `AlertCollection.fetch('/status')`, `warningRecovery()` · 진단 요청 및 `/api/data-health` 경유 | 90일 정상 fixture **1,695행/회**. 30분마다 조회한다면 **81,360행/일**. 저장 이력의 최근 공백을 찾는 쿼리와 24시간 집계가 포함된다. | 특보 상태 집계를 통보 API와 공유하고 최근 공백 조회의 인덱스를 점검한다. 같은 호출이 완료 후 집계를 1회 덜 수행하는 경우만 계산하면 **46,752행/일**까지 내려간다. 공백 생김·해결, 최근 수신 시간 및 stale 표기가 바뀌는 경우를 검증한다. |
| `AlertCollection.fetch('/history')` · 진단·조회 요청 | 7일 fixture에서 동일 API가 소스 포함 `attempt` **51행**, 희소 `event` **11,092행**, 시간 범위 조회 **9,555행**. 희소 요청 48회라면 **532,416행/일**이다. | `source,id` 인덱스와 조회 조건을 조합하고 희소 종류의 후보를 먼저 좁히는 실행 계획을 비교한다. 예산은 운영에서 반복되는 조건 기준 **500행/회 이하**를 검토한다. 실제 감소율은 미측정. cursor 순서, 건너뛰기, `hasMore`, 필터까지 API 계약을 유지한다. |
| `RoadPushStore.status()` · 관리자 `/push/ops` | 보관 발송 이력이 적은 fixture **17~45행/회**, 보관 3,000건에서 **15,963행/회**. 관리자 조회 48회면 **766,224행/일**이다. 매분 Cron과 별개다. | 기간별 대상 조회를 재사용하고 동일 집합의 p95를 중복 계산하는 부분을 측정한다. 10초 동안 동일 요청 10개를 하나로 합칠 수 있으면 동일 구간 **159,630 → 15,963행** 모델이다. 재계산 시각과 p95·전송 상태의 정확도를 검증한다. |
| `RoadPushStore.tick()`의 due·expiry, `enqueue()`, 발송 수명주기 · live 조건 또는 이벤트 발생 | live 500개 등록, 190분 모의 실행 **924,867행**. due만 **118,488행**, expiry만 **94,810행**이다. 공식통보 1건의 500구독 팬아웃은 **1,001 읽기 / 2,004 쓰기**였다. 190분의 이벤트 빈도를 확인하기 전 일일 사용량으로 외삽하지 않는다. | 임대 인덱스 적용 후 expiry·due의 우선순위 정렬과 pending 수를 별도로 최적화한다. due+expiry의 재현 총량 절반인 **106,649행/190분**을 후보 예산으로 두며 실측 개선치는 미확정이다. 중요도, 배치 제한, TTL, 백오프, 허용된 구독 범위를 검증한다. |
| `auditStoredFsm()` · 이력 재구성 재개 | 재구성 진행 상태에서 처음 10분 **1,745행**. 평상시에는 진행 헤드 확인만 남는다. | 재개 지점의 반복 처리와 제한 배치 수를 확인한다. 완료 이후 하루에 1행씩만 확인하는 경우 **1,440행/일** 경로로 남는다. 감사 단계에서 배치 수·재구성 정책을 변경할 필요가 없다. |

### P2 · AWS 단일 행과 대기자 증폭

- `cloudflare/aws-refresh.js`의 `read()` `A66`은 기본키로 **1행/회**, warm DO 요청도 **1행**이다. 이력 기간이 늘어나도 이 경로의 조회 폭은 동일하다.
- Worker→DO→모의 상류를 정상 경로로 실행했다. 콜드 엣지 MISS는 **6 읽기 / 4 쓰기**로 초기 스키마 작업을 포함한다. 다음 같은 요청은 HIT로 **SQL 0회**, 일반 `force=1` 엣지 우회 뒤 DO가 warm인 경우 **1 읽기 / 0 쓰기**였다. 캐시 응답 TTL은 90초였다.
- 갱신 응답에 170ms의 모의 지연을 넣었다. 강제/대기 동시 요청이 **1 / 10 / 100 / 500개**일 때 **5 / 32 / 302 / 1,502행**을 읽었고, 각 버스트의 상류 호출은 **1회**였다. 일반 요청 10개가 직전 정상값을 활용하는 갱신 중 버스트는 **14행**이었다. 500명 일반 사용자와 500명 동시 강제 요청은 다른 부하다. 후자의 버스트가 2분마다 반복되면 해당 경로만 **1,081,440행/일** 모델이다.
- 상류 갱신과 DO 호출을 모두 한 번으로 공유할 수 있는 조건의 이론상 하한은 **500명 버스트 5행**이다. 기존 lease·정상값 제공·429 대기·최신성·재시작 복구를 보존하면서 워커 캐시와 대기 로직을 재사용할 수 있는지 검증한다. AWS는 일반적인 1차 개선 우선순위에서 뒤에 둔다.


## 5. 이력 증가와 사용자 규모

### 실제 쿼리·요청 실측

아래는 정상 입력을 사용한 단일 요청 비용이다. 사용자 접속과 관계없이 실행되는 정상 `/tick`은 이력 1·7·30·90일 모두 **83,787 읽기 / 24,459 쓰기**였다. 종료 이력이 들어가는 기간과 정렬 조건의 차이는 화면 조회 쪽에서 크게 나타났다.

| 사전 이력 | `/dashboard` 200 | `/dashboard` 304 | `/warning-notices` | `/status` |
|---:|---:|---:|---:|---:|
| 1일 | 1,592 | 1,592 | 724 | 1,679 |
| 7일 | 11,096 | 11,096 | 724 | 1,663 |
| 30일 | 47,528 | 47,528 | 724 | 1,695 |
| 90일 | 142,568 | 142,568 | 724 | 1,695 |


동일 상태 요청의 읽기가 사용자 수에 비례하는지 30일·90일 입력에서 재현했다. 아래 표는 30일 입력이며 각 사용자가 대시보드와 통보 이력을 한 번씩 요청한다. 화면 부하의 대시보드 요청은 모두 동일 ETag의 `304`였다.

| 동시 사용자 | `/dashboard` 반복 읽기 | `/warning-notices` 반복 읽기 | 두 요청 합계 |
|---:|---:|---:|---:|
| 1 | 47,528 | 724 | 48,252 |
| 10 | 475,280 | 7,240 | 482,520 |
| 100 | 4,752,800 | 72,400 | 4,825,200 |
| 500 | 23,764,000 | 362,000 | 24,126,000 |


### 일일 및 기간 누적 모델

**모델 입력**은 사용자당 분당 대시보드·공식 통보 각 1회, 동일 상태에서도 현재 서버가 SQL을 실행하는 조건, 위 표의 이력 크기별 읽기다. 정상 `tick`을 포함하고 별도 진단·AWS·푸시 live 비용은 제외한다. 표는 운영 예측의 확정치가 아니라, 명시한 접속과 이력 조건에서 생기는 규모를 비교하기 위한 모델이다. 각 칸은 **하루 8시간 / 24시간** 사용 시의 읽기 행수다.

| 이력 | 1명 | 10명 | 100명 | 500명 |
|---:|---:|---:|---:|---:|
| 1일 | 1,195,467 / 3,418,827 | 11,200,587 / 33,434,187 | 111,251,787 / 333,587,787 | 555,923,787 / 1,667,603,787 |
| 7일 | 5,757,387 / 17,104,587 | 56,819,787 / 170,291,787 | 567,443,787 / 1,702,163,787 | 2,836,883,787 / 8,510,483,787 |
| 30일 | 23,244,747 / 69,566,667 | 231,693,387 / 694,912,587 | 2,316,179,787 / 6,948,371,787 | 11,580,563,787 / 34,741,523,787 |
| 90일 | 68,863,947 / 206,424,267 | 687,885,387 / 2,063,488,587 | 6,878,099,787 / 20,634,131,787 | 34,390,163,787 / 103,170,323,787 |


기간 누적 모델은 위 네 시점 사이의 요청당 읽기를 일별로 선형 보간한 뒤, 8시간 사용을 매일 합산했다. 데이터 보관 정책을 바꿔 오래된 이력을 정리하는 상황은 가정하지 않았다.

| 기간 누적 · 8시간/일 | 1명 | 10명 | 100명 | 500명 |
|---:|---:|---:|---:|---:|
| 1일 | 1,195,467 | 11,200,587 | 111,251,787 | 555,923,787 |
| 7일 | 24,334,989 | 238,071,309 | 2,375,434,509 | 11,874,826,509 |
| 30일 | 366,603,210 | 3,643,409,610 | 36,411,473,610 | 182,047,313,610 |
| 90일 | 3,152,673,630 | 31,458,868,830 | 314,520,820,830 | 1,572,573,940,830 |


### 개선 조합과 50만 행 목표

| 모델 항목 | 산식 | 배정/일 |
|---|---|---:|
| 적체 수집기, 복구·임대 인덱스 후보 동시 적용 | 격리 재생 1,440회 합계 | 93,298 |
| 대시보드, 통보 응답 및 특보 집계 유지 | 분당 1회 재생성 가정 × 1,440 × (대시보드 22 + 통보 잔여 3 + 집계 갱신 예산 20) | 64,800 |
| 일반 AWS 갱신 | 하루 720회 × 갱신당 5행 모델 | 3,600 |
| 운영 상태 진단 예시 | 하루 48회 × 1,695행, 현재 쿼리 비용 사용 | 81,360 |
| **합계** | 위 가정하의 읽기 예산 | **243,058** |

**243,058행은 상한 보장이 아닌 개선 조합의 조건부 예산**이다. 계정 집계에서 사용자의 실제 열린 시간, 배포·재기동 빈도, 원천 장기 장애, 강제 AWS 동시 조회, 관리자 이력 조회를 추가로 확인해야 한다. 특히 한 분 안에 유효한 상태 변경이 여러 번 발생하거나 임시 저장 응답이 재시작 때 사라지면 재생성 횟수가 늘어난다. 실제 상태 변경률로 다시 재생해 500명 조건과 복구 적체일에서도 **500,000행/일 이하**인지 검증한다. 푸시 live 전환과 전국 지사 특보 확대는 각각 새 데이터 분포로 다시 측정한다.

## 6. 개선 적용 전 검증 기준

1. **1차 후보**는 대시보드 인덱스, 실패 슬롯 우선순위 인덱스, 푸시 임대 부분 인덱스다. 같은 입력에서 정렬·필터·lease 변경 결과가 일치할 때만 채택한다. 인덱스 생성 중 예상 읽기·쓰기와 소요 시간을 별도 측정한다.
2. **2차 후보**는 공통 결과 재사용과 특보 이동 창 집계다. 재시작·차갑게 시작·한 회차 내 다중 쓰기·24시간 및 회차 경계·강제 새로고침을 시험한다. 화면 갱신 주기, `ETag`·`304` 계약, stale 표기, 배열 순서와 가시거리·살얼음 데이터는 기존 응답과 일치해야 한다.
3. **회귀 검증**에서 기존 1분 공식 특보 수집과 지연 허용 범위를 비교한다. 발표·변경·해제 동시 처리, 재수신 중복 방지, Gap Recovery 순서와 실패 후 재개, 이전 이력 유지, API 응답 및 지도·상황판 UI를 대조한다. 이 감사 중 원본 테스트 **167개가 통과**했다.
4. 다음 구현은 실제 계정에 배포하기 전에, 반복 워크로드별 SQL 총량 및 영향 상위 쿼리를 전후 비교한다. 전국 지사 특보 확대는 기존 운영 리듬에서 읽기 예산을 충족하고 회귀 검증을 통과한 뒤 진행한다.

## 부록 A. 전체 SQL 인벤토리

아래는 각 SQL 위치에서 관측한 **호출당 읽기 상한이 가장 큰 기준 실행 묶음**을 한 가지씩 뽑은 것이다. 해당 묶음의 호출 수·총 읽기·총 쓰기와 실행 계획을 적었다. 묶음이 하루, 단일 API, 동시 요청 또는 짧은 복구 구간 중 어느 것인지는 측정 열에 표시했다. 점근적 상한이나 운영 일일 호출 수를 뜻하지 않는다. (현황 모델의 주기를 적용할 때는 본문을 참조한다.)

`W` = `cloudflare/weather-alert-collection.js`, `P` = `cloudflare/road-push-store.js`, `A` = `cloudflare/aws-refresh.js`. 번호는 원본 파일 행이다.

| 위치·함수 | SQL | 실측 단계 · 호출 | 읽기 총합 / 최대·회 | 쓰기 총합 | 실행 계획 |
|---|---|---|---:|---:|---|
| W201 `constructor()` | `CREATE TABLE IF NOT EXISTS alert_heads ( source TEXT PRIMARY KEY, data TEXT NOT NULL ); CREATE TABLE IF NOT EXISTS alert_slots ( source TEXT NOT NULL, slot INTEGER NOT NULL, attempts INTEGER NOT NULL, token TEXT, lease_until INTEGER, attempt_minute INTEGER, status TEXT NOT NULL, checked_at INTEGER, data TEXT, error TEXT, PRIMARY KEY (source, slot) ); CREATE INDEX IF NOT EXISTS alert_slots_unfinished ON alert_slots(source, slot) WHERE status <> 'complete'; CREATE TABLE IF NOT EXISTS alert_history ( id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, slot INTEGER NOT NULL, recorded_at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL ); CREATE INDEX IF NOT EXISTS alert_history_source_slot ON alert_history(source, slot, kind); CREATE INDEX IF NOT EXISTS alert_history_source_id ON alert_history(source, id); CREATE INDEX IF NOT EXISTS alert_history_ended ON alert_history(recorded_at, id) WHERE kind IN ('no_longer_listed', 'reduced'); CREATE TABLE IF NOT EXISTS warning_notices ( id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, announced_at INTEGER NOT NULL, received_at INTEGER NOT NULL, data TEXT NOT NULL ); CREATE INDEX IF NOT EXISTS warning_notices_announced ON warning_notices(announced_at);` | legacy-7-shadow-0 cold-weather-init · 1회 | 2 / 2 | 1 | DDL. 스키마 초기화 묶음 |
| W228 `head()` | `SELECT data FROM alert_heads WHERE source = ?` | backlog-30-shadow-0 ticks · 25,613회 | 25,612 / 1 | 0 | SEARCH alert_heads USING INDEX sqlite_autoindex_alert_heads_1 (source=?) |
| W233 `saveHead()` | `INSERT INTO alert_heads VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET data = excluded.data` | backlog-30-shadow-0 ticks · 9,530회 | 9,530 / 1 | 9,530 | 해당 없음 |
| W238 `history()` | `INSERT INTO alert_history(source, slot, recorded_at, kind, data) VALUES (?, ?, ?, ?, ?)` | backlog-30-shadow-0 ticks · 5,562회 | 5,562 / 1 | 22,380 | 해당 없음 |
| W244 `recordFsmTransition()` | `SELECT data FROM alert_slots WHERE source = 'fsm' AND status = 'complete' AND slot IN (?, ?) ORDER BY slot` | backlog-30-shadow-0 ticks · 315회 | 1,236 / 4 | 0 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot=?) |
| W251 `recordFsmTransition()` | `SELECT kind, data FROM alert_history WHERE source = 'fsm' AND slot = ? AND kind IN ('reduced','escalated','historical_transition')` | backlog-30-shadow-0 ticks · 11회 | 220 / 20 | 0 | SEARCH alert_history USING INDEX alert_history_source_slot (source=? AND slot=? AND kind=?) |
| W267 `auditStoredFsm()` | `SELECT MAX(slot) AS slot FROM alert_slots WHERE source = 'fsm'` | resume-7-shadow-0 reconstruct-fsm-history · 10회 | 10 / 1 | 0 | SEARCH alert_slots USING COVERING INDEX sqlite_autoindex_alert_slots_1 (source=?) |
| W269 `auditStoredFsm()` | `SELECT slot FROM alert_slots WHERE source = 'fsm' AND status = 'complete' AND slot > ? AND slot <= ? ORDER BY slot LIMIT 24` | resume-7-shadow-0 reconstruct-fsm-history · 10회 | 240 / 24 | 0 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot>? AND slot<?) |
| W281 `warningHealth()` | `SELECT COUNT(*) AS count FROM alert_slots WHERE source = 'warnings' AND slot >= ? AND slot < ? AND status = 'complete'` | loads-30-shadow-0 burst-500-notices · 500회 | 360,500 / 721 | 0 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot>? AND slot<?) |
| W298 `retryGap()` | `SELECT slot FROM alert_slots WHERE source = 'warnings' AND status <> 'complete' AND slot BETWEEN ? AND ? AND COALESCE(lease_until,0) <= ? AND COALESCE(attempt_minute,-1) < ? ORDER BY slot DESC LIMIT 1` | backlog-30-shadow-0 ticks · 108회 | 114 / 2 | 0 | SEARCH alert_slots USING INDEX alert_slots_unfinished (source=? AND slot>? AND slot<?) |
| W302 `retryGap()` | `SELECT slot FROM alert_slots WHERE source = ? AND status <> 'complete' AND slot <= ? AND COALESCE(lease_until,0) <= ? AND COALESCE(attempt_minute,-1) < ? ORDER BY COALESCE(attempt_minute,-1), slot LIMIT 1` | backlog-30-shadow-0 ticks · 2,235회 | 1,478,146 / 3,342 | 0 | SEARCH alert_slots USING INDEX alert_slots_unfinished (source=? AND slot<?); USE TEMP B-TREE FOR ORDER BY |
| W309 `retryGap()` | `UPDATE alert_slots SET attempts = attempts + 1, token = ?, lease_until = ?, attempt_minute = ? WHERE source = ? AND slot = ?` | backlog-30-shadow-0 ticks · 1,546회 | 1,546 / 1 | 1,546 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot=?) |
| W331 `claim()` | `SELECT status FROM alert_slots WHERE source = ? AND slot = ?` | backlog-30-shadow-0 ticks · 1,584회 | 1,584 / 1 | 0 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot=?) |
| W338 `claim()` | `WITH RECURSIVE missing(tm) AS (SELECT ? UNION ALL SELECT tm + ? FROM missing WHERE tm + ? < ?) INSERT OR IGNORE INTO alert_slots(source, slot, attempts, status) SELECT ?, tm, 0, 'not_attempted' FROM missing` | backlog-30-shadow-0 ticks · 1,584회 | 3,168 / 2 | 0 | CO-ROUTINE missing; SETUP; SCAN CONSTANT ROW; RECURSIVE STEP; SCAN missing; SCAN missing |
| W357 `claim()` | `SELECT * FROM alert_slots WHERE source = ? AND slot = ?` | day-1-shadow-0 ticks · 6,048회 | 4,468 / 1 | 0 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot=?) |
| W362 `claim()` | `INSERT INTO alert_slots(source, slot, attempts, token, lease_until, attempt_minute, status) VALUES (?, ?, 1, ?, ?, ?, 'pending') ON CONFLICT(source, slot) DO UPDATE SET attempts = attempts + 1, token = excluded.token, lease_until = excluded.lease_until, attempt_minute = excluded.attempt_minute` | backlog-30-shadow-0 ticks · 1,960회 | 380 / 1 | 5,120 | 해당 없음 |
| W378 `claimFsmRecovery()` | `SELECT slot, attempt_minute FROM alert_slots WHERE source = 'fsm' AND status <> 'complete' AND slot > ? AND slot <= ? AND COALESCE(lease_until,0) <= ? ORDER BY slot` | backlog-30-shadow-0 ticks · 1,432회 | 1,435 / 3 | 0 | SEARCH alert_slots USING INDEX alert_slots_unfinished (source=? AND slot>? AND slot<?) |
| W390 `claimFsmRecovery()` | `UPDATE alert_slots SET attempts = attempts + 1, token = ?, lease_until = ?, attempt_minute = ? WHERE source = 'fsm' AND slot = ?` | backlog-30-shadow-0 ticks · 2회 | 2 / 1 | 2 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot=?) |
| W416 `collectClaim()` | `SELECT token, status FROM alert_slots WHERE source = ? AND slot = ?` | backlog-30-shadow-0 ticks · 3,508회 | 3,508 / 1 | 0 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot=?) |
| W425 `collectClaim()` | `UPDATE alert_slots SET status = ?, checked_at = ?, data = COALESCE(?, data), error = ?, token = NULL, lease_until = NULL WHERE source = ? AND slot = ?` | backlog-30-shadow-0 ticks · 3,508회 | 3,508 / 1 | 3,960 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot=?) |
| W492 `fsmDisplay()` | `SELECT slot, data FROM alert_slots WHERE source = 'fsm' AND slot BETWEEN ? AND ? AND status = 'complete' ORDER BY slot DESC LIMIT 1` | loads-30-shadow-0 burst-500-dashboard · 500회 | 500 / 1 | 0 | SEARCH alert_slots USING INDEX sqlite_autoindex_alert_slots_1 (source=? AND slot>? AND slot<?) |
| W539 `collectWarningNotices()` | `DELETE FROM warning_notices WHERE announced_at < ?` | day-1-shadow-0 ticks · 1,440회 | 1,446 / 2 | 6 | SEARCH warning_notices USING INDEX warning_notices_announced (announced_at<?) |
| W549 `storeWarningNotices()` | `INSERT OR IGNORE INTO warning_notices (event_key, announced_at, received_at, data) VALUES (?, ?, ?, ?) RETURNING id` | day-1-shadow-0 ticks · 254회 | 761 / 3 | 296 | 해당 없음 |
| W598 `warningRecovery()` | `SELECT MIN(slot) AS oldest FROM alert_slots WHERE source = 'warnings' AND slot >= ? AND slot < ? AND status <> 'complete'` | backlog-30-shadow-0 end-status · 1회 | 1 / 1 | 0 | SEARCH alert_slots USING INDEX alert_slots_unfinished (source=? AND slot>? AND slot<?) |
| W629 `fetch()` | `INSERT INTO alert_heads VALUES ('scheduler', ?) ON CONFLICT(source) DO UPDATE SET data = excluded.data` | backlog-30-shadow-0 ticks · 1,440회 | 1,439 / 1 | 1,441 | 해당 없음 |
| W641 `fetch()` | `SELECT MAX(id) AS id FROM alert_history` | backlog-30-shadow-0 end-status · 1회 | 1 / 1 | 0 | SEARCH alert_history |
| W642 `fetch()` | `SELECT source, slot, kind FROM alert_history WHERE kind IN ('gap', 'gap_recovered') ORDER BY id DESC LIMIT 12` | day-30-shadow-0 end-status · 1회 | 2,821 / 2,821 | 0 | SCAN alert_history |
| W650 `fetch()` | `SELECT MAX(id) AS id FROM alert_history` | loads-30-shadow-0 burst-500-dashboard · 500회 | 500 / 1 | 0 | SEARCH alert_history |
| W651 `fetch()` | `SELECT id, source, slot, recorded_at, data FROM alert_history WHERE recorded_at >= ? AND kind IN ('no_longer_listed', 'reduced') AND (kind = 'no_longer_listed' OR (kind = 'reduced' AND json_extract(data, '$.previous.level') >= 2 AND json_extract(data, '$.value.level') <= 1)) ORDER BY id DESC LIMIT 100` | loads-90-shadow-0 burst-500-dashboard · 500회 | 71,281,000 / 142,562 | 0 | SCAN alert_history |
| W666 `fetch()` | `SELECT id, received_at, data FROM warning_notices WHERE announced_at >= ? ORDER BY id DESC LIMIT 200` | loads-30-shadow-0 burst-500-notices · 500회 | 500 / 1 | 0 | SCAN warning_notices |
| W698 `fetch()` | `SELECT * FROM alert_history WHERE [동적 SQL] ORDER BY id LIMIT ?` | routes-7-live-0 history-event · 1회 | 11,092 / 11,092 | 0 | SEARCH alert_history USING INTEGER PRIMARY KEY (rowid>?) |
| P50 `constructor()` | `CREATE TABLE IF NOT EXISTS road_push_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS road_push_installations ( credential TEXT PRIMARY KEY, endpoint_hash TEXT UNIQUE, subscription TEXT, key_id TEXT, scopes TEXT, levels TEXT, categories TEXT, recovery INTEGER NOT NULL DEFAULT 0, duration INTEGER, started_at INTEGER, ends_at INTEGER, enabled INTEGER NOT NULL DEFAULT 0, changed_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0, last_test INTEGER, last_write INTEGER ); CREATE INDEX IF NOT EXISTS road_push_active ON road_push_installations(enabled, ends_at); CREATE TABLE IF NOT EXISTS road_push_baseline (section TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS road_push_events ( id TEXT PRIMARY KEY, section TEXT, episode TEXT, kind TEXT NOT NULL, source_at INTEGER, detected_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, data TEXT NOT NULL ); CREATE INDEX IF NOT EXISTS road_push_event_time ON road_push_events(detected_at); CREATE INDEX IF NOT EXISTS road_push_event_episode ON road_push_events(episode, kind); CREATE TABLE IF NOT EXISTS road_push_deliveries ( credential TEXT NOT NULL, event TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, checked_at INTEGER, requested_at INTEGER, lease TEXT, lease_until INTEGER, code TEXT, PRIMARY KEY(credential, event) ); CREATE INDEX IF NOT EXISTS road_push_due ON road_push_deliveries(next_at) WHERE state IN ('pending','retry_wait'); CREATE INDEX IF NOT EXISTS road_push_delivery_event ON road_push_deliveries(event); CREATE TABLE IF NOT EXISTS road_push_limits (bucket TEXT PRIMARY KEY, resets_at INTEGER NOT NULL, count INTEGER NOT NULL);` | backlog-30-shadow-0 cold-push-init · 1회 | 1 / 1 | 3 | DDL. 스키마 초기화 묶음 |
| P75 `constructor()` | `PRAGMA table_info(road_push_installations)` | backlog-30-shadow-0 cold-push-init · 1회 | 0 / 0 | 0 | 해당 없음 |
| P76 `constructor()` | `ALTER TABLE road_push_installations ADD COLUMN categories TEXT` | legacy-7-shadow-0 legacy-push-schema · 1회 | 33 / 33 | 1 | 해당 없음 |
| P81 `row()` | 쿼리 위치에 귀속하는 실행 위임 함수 | — | — | — | — |
| P87 `syncMode()` | `SELECT value FROM road_push_meta WHERE key = 'mode'` | day-1-shadow-0 ticks · 2,023회 | 2,022 / 1 | 0 | SEARCH road_push_meta USING INDEX sqlite_autoindex_road_push_meta_1 (key=?) |
| P88 `syncMode()` | `INSERT INTO road_push_meta VALUES ('mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value` | backlog-30-shadow-0 ticks · 1회 | 0 / 0 | 2 | 해당 없음 |
| P89 `syncMode()` | `DELETE FROM road_push_baseline` | backlog-30-shadow-0 ticks · 1회 | 0 / 0 | 0 | 해당 없음 |
| P90 `syncMode()` | `UPDATE road_push_deliveries SET state = 'cancelled', checked_at = ?, code = 'mode_change' WHERE state IN ('pending','retry_wait')` | backlog-30-shadow-0 ticks · 1회 | 2 / 2 | 0 | SCAN road_push_deliveries USING INDEX road_push_due |
| P101 `observe()` | `SELECT data FROM road_push_baseline WHERE section = ?` | day-1-shadow-0 ticks · 16,072회 | 16,064 / 1 | 0 | SEARCH road_push_baseline USING INDEX sqlite_autoindex_road_push_baseline_1 (section=?) |
| P104 `observe()` | `INSERT INTO road_push_baseline VALUES (?, ?) ON CONFLICT(section) DO UPDATE SET data = excluded.data` | day-1-shadow-0 ticks · 2,301회 | 2,293 / 1 | 2,309 | 해당 없음 |
| P140 `enqueue()` | `INSERT OR IGNORE INTO road_push_deliveries(credential,event,revision,state,next_at) SELECT i.credential, ?, i.revision, 'pending', ? FROM road_push_installations i WHERE i.enabled = 1 AND i.subscription IS NOT NULL AND i.key_id = ? AND i.started_at <= ? AND (i.ends_at IS NULL OR i.ends_at > ?) AND ([동적 SQL])` | live-30-live-500 live-ticks · 8회 | 8,000 / 1,000 | 16,000 | SEARCH i USING INDEX road_push_active (enabled=?); CORRELATED SCALAR SUBQUERY 1; SCAN json_each VIRTUAL TABLE INDEX 1:; CORRELATED SCALAR SUBQUERY 2; SCAN json_each VIRTUAL TABLE INDEX 1:; CORRELATED SCALAR SUBQUERY 3; SEARCH d USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=?); SEARCH e USING INDEX sqlite_autoindex_road_push_events_1 (id=?) |
| P149 `attachEventIds()` | `SELECT section, data FROM road_push_baseline` | routes-7-live-0 live-dashboard · 1회 | 1 / 1 | 0 | SCAN road_push_baseline |
| P159 `currentEvent()` | `SELECT data FROM road_push_baseline WHERE section = ?` | live-30-live-100 live-ticks · 300회 | 300 / 1 | 0 | SEARCH road_push_baseline USING INDEX sqlite_autoindex_road_push_baseline_1 (section=?) |
| P164 `recordEvent()` | `INSERT OR IGNORE INTO road_push_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)` | backlog-30-shadow-0 ticks · 96회 | 0 / 0 | 384 | 해당 없음 |
| P170 `installation()` | `SELECT * FROM road_push_installations WHERE credential = ?` | live-30-live-500 live-ticks · 1,380회 | 1,380 / 1 | 0 | SEARCH road_push_installations USING INDEX sqlite_autoindex_road_push_installations_1 (credential=?) |
| P188 `rate()` | `SELECT count, resets_at FROM road_push_limits WHERE bucket = ?` | backlog-30-shadow-0 ticks · 1,440회 | 1,439 / 1 | 0 | SEARCH road_push_limits USING INDEX sqlite_autoindex_road_push_limits_1 (bucket=?) |
| P190 `rate()` | `INSERT INTO road_push_limits VALUES (?, ?, 1) ON CONFLICT(bucket) DO UPDATE SET count = CASE WHEN resets_at <= ? THEN 1 ELSE count + 1 END, resets_at = CASE WHEN resets_at <= ? THEN excluded.resets_at ELSE resets_at END` | backlog-30-shadow-0 ticks · 1회 | 0 / 0 | 2 | 해당 없음 |
| P213 `route()` | `SELECT COUNT(*) AS count FROM road_push_installations` | routes-7-live-0 push-install · 1회 | 0 / 0 | 0 | SCAN road_push_installations USING COVERING INDEX road_push_active |
| P216 `route()` | `INSERT INTO road_push_installations(credential, changed_at) VALUES (?, ?)` | routes-7-live-0 push-install · 1회 | 0 / 0 | 4 | 해당 없음 |
| P234 `route()` | `SELECT e.data, d.state, d.code, d.attempts, d.checked_at FROM road_push_deliveries d JOIN road_push_events e ON e.id = d.event WHERE d.credential = ? ORDER BY e.detected_at DESC LIMIT 25` | routes-7-live-0 push-read-history · 1회 | 6 / 6 | 0 | SEARCH d USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=?); SEARCH e USING INDEX sqlite_autoindex_road_push_events_1 (id=?); USE TEMP B-TREE FOR ORDER BY |
| P247 `route()` | `DELETE FROM road_push_deliveries WHERE credential = ?` | routes-7-live-0 push-remove · 1회 | 3 / 3 | 3 | SEARCH road_push_deliveries USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=?) |
| P248 `route()` | `DELETE FROM road_push_installations WHERE credential = ?` | routes-7-live-0 push-remove · 1회 | 1 / 1 | 1 | SEARCH road_push_installations USING INDEX sqlite_autoindex_road_push_installations_1 (credential=?) |
| P250 `route()` | `UPDATE road_push_installations SET enabled = 0, revision = revision + 1, changed_at = ? WHERE credential = ? AND enabled = 1` | routes-7-live-0 push-pause · 1회 | 1 / 1 | 2 | SEARCH road_push_installations USING INDEX sqlite_autoindex_road_push_installations_1 (credential=?) |
| P252 `route()` | `UPDATE road_push_deliveries SET state = 'cancelled', checked_at = ?, code = 'paused' WHERE credential = ? AND state IN ('pending','retry_wait')` | routes-7-live-0 push-pause · 1회 | 2 / 2 | 0 | SEARCH road_push_deliveries USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=?) |
| P295 `savePreferences()` | `SELECT credential FROM road_push_installations WHERE endpoint_hash = ?` | routes-7-live-0 push-configure-legacy · 1회 | 1 / 1 | 0 | SEARCH road_push_installations USING INDEX sqlite_autoindex_road_push_installations_2 (endpoint_hash=?) |
| P298 `savePreferences()` | `UPDATE road_push_installations SET endpoint_hash = ?, subscription = ?, key_id = ?, scopes = ?, levels = ?, categories = ?, recovery = ?, duration = ?, started_at = ?, ends_at = ?, enabled = 1, changed_at = ?, revision = revision + 1, last_write = ? WHERE credential = ?` | routes-7-live-0 push-configure · 1회 | 1 / 1 | 3 | SEARCH road_push_installations USING INDEX sqlite_autoindex_road_push_installations_1 (credential=?) |
| P303 `savePreferences()` | `UPDATE road_push_deliveries SET state = 'cancelled', checked_at = ?, code = 'settings_changed' WHERE credential = ? AND state IN ('pending','retry_wait')` | routes-7-live-0 push-configure-legacy · 1회 | 2 / 2 | 0 | SEARCH road_push_deliveries USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=?) |
| P315 `testDelivery()` | `UPDATE road_push_installations SET last_test = ? WHERE credential = ?` | routes-7-live-0 push-test · 1회 | 1 / 1 | 1 | SEARCH road_push_installations USING INDEX sqlite_autoindex_road_push_installations_1 (credential=?) |
| P318 `testDelivery()` | `INSERT INTO road_push_deliveries(credential,event,revision,state,next_at) VALUES (?, ?, ?, 'pending', ?)` | routes-7-live-0 push-test · 1회 | 0 / 0 | 4 | 해당 없음 |
| P325 `testDelivery()` | `SELECT state, code FROM road_push_deliveries WHERE credential = ? AND event = ?` | routes-7-live-0 push-test · 1회 | 1 / 1 | 0 | SEARCH road_push_deliveries USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=? AND event=?) |
| P331 `claimDelivery()` | `SELECT d.state, d.next_at, d.revision AS delivery_revision, d.attempts, e.data, i.* FROM road_push_deliveries d JOIN road_push_installations i USING(credential) JOIN road_push_events e ON e.id = d.event WHERE d.credential = ? AND e.id = ?` | live-30-live-500 live-ticks · 1,380회 | 4,140 / 3 | 0 | SEARCH i USING INDEX sqlite_autoindex_road_push_installations_1 (credential=?); SEARCH d USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=? AND event=?); SEARCH e USING INDEX sqlite_autoindex_road_push_events_1 (id=?) |
| P341 `claimDelivery()` | `UPDATE road_push_deliveries SET state = ?, checked_at = ?, code = ? WHERE credential = ? AND event = ?` | routes-7-live-0 push-cancel-stale-revision · 1회 | 1 / 1 | 1 | SEARCH road_push_deliveries USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=? AND event=?) |
| P347 `claimDelivery()` | `UPDATE road_push_deliveries SET state = 'sending', attempts = attempts + 1, lease = ?, lease_until = ? WHERE credential = ? AND event = ?` | live-30-live-500 live-ticks · 1,380회 | 1,380 / 1 | 1,380 | SEARCH road_push_deliveries USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=? AND event=?) |
| P369 `deliver()` | `UPDATE road_push_deliveries SET requested_at = COALESCE(requested_at, ?) WHERE credential = ? AND event = ? AND lease = ?` | live-30-live-500 live-ticks · 1,380회 | 1,380 / 1 | 1,380 | SEARCH road_push_deliveries USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=? AND event=?) |
| P380 `deliver()` | `SELECT lease FROM road_push_deliveries WHERE credential = ? AND event = ?` | live-30-live-500 live-ticks · 1,380회 | 1,380 / 1 | 0 | SEARCH road_push_deliveries USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=? AND event=?) |
| P387 `deliver()` | `UPDATE road_push_deliveries SET state = ?, code = ?, next_at = ?, checked_at = ?, lease = NULL, lease_until = NULL WHERE credential = ? AND event = ?` | live-30-live-500 live-ticks · 1,380회 | 1,380 / 1 | 1,380 | SEARCH road_push_deliveries USING INDEX sqlite_autoindex_road_push_deliveries_1 (credential=? AND event=?) |
| P390 `deliver()` | `UPDATE road_push_installations SET enabled = 0, subscription = NULL, endpoint_hash = NULL, changed_at = ?, revision = revision + 1 WHERE credential = ? AND revision = ?` | routes-7-live-0 push-test-expired-device · 1회 | 1 / 1 | 3 | SEARCH road_push_installations USING INDEX sqlite_autoindex_road_push_installations_1 (credential=?) |
| P400 `tick()` | `UPDATE road_push_deliveries SET state = 'result_unknown', code = 'interrupted', checked_at = ?, lease = NULL, lease_until = NULL WHERE state = 'sending' AND lease_until <= ?` | live-30-live-500 live-ticks · 190회 | 678,000 / 5,500 | 0 | SCAN road_push_deliveries |
| P402 `tick()` | `UPDATE road_push_deliveries SET state = 'expired', code = 'ttl', checked_at = ? WHERE state IN ('pending','retry_wait') AND EXISTS (SELECT 1 FROM road_push_events e WHERE e.id = event AND e.expires_at <= ?)` | live-30-live-500 live-ticks · 190회 | 94,810 / 15,400 | 3,920 | SCAN road_push_deliveries USING INDEX road_push_due; CORRELATED SCALAR SUBQUERY 1; SEARCH e USING INDEX sqlite_autoindex_road_push_events_1 (id=?) |
| P406 `tick()` | `DELETE FROM road_push_limits WHERE resets_at <= ?` | backlog-30-shadow-0 ticks · 1회 | 1 / 1 | 0 | SCAN road_push_limits |
| P407 `tick()` | `DELETE FROM road_push_deliveries WHERE event IN (SELECT id FROM road_push_events WHERE detected_at < ?)` | backlog-30-shadow-0 ticks · 1회 | 2 / 2 | 0 | SEARCH road_push_deliveries USING COVERING INDEX road_push_delivery_event (event=?); LIST SUBQUERY 1; SEARCH road_push_events USING INDEX road_push_event_time (detected_at<?); CREATE BLOOM FILTER |
| P408 `tick()` | `DELETE FROM road_push_events WHERE detected_at < ?` | backlog-30-shadow-0 ticks · 1회 | 1 / 1 | 0 | SEARCH road_push_events USING INDEX road_push_event_time (detected_at<?) |
| P409 `tick()` | `DELETE FROM road_push_installations WHERE (subscription IS NULL AND changed_at < ?) OR (enabled = 0 AND changed_at < ?) OR ends_at < ?` | live-30-live-500 live-ticks · 1회 | 500 / 500 | 0 | SCAN road_push_installations |
| P417 `tick()` | `SELECT d.credential, d.event FROM road_push_deliveries d JOIN road_push_events e ON e.id = d.event WHERE d.state IN ('pending','retry_wait') AND d.next_at <= ? AND e.expires_at > ? ORDER BY json_extract(e.data,'$.level') DESC, e.detected_at, d.event LIMIT ?` | live-30-live-500 live-ticks · 190회 | 118,488 / 12,000 | 0 | SEARCH d USING INDEX road_push_due (next_at<?); SEARCH e USING INDEX sqlite_autoindex_road_push_events_1 (id=?); USE TEMP B-TREE FOR ORDER BY |
| P427 `status()` | 쿼리 위치에 귀속하는 실행 위임 함수 | — | — | — | — |
| P431 `status()` | `WITH delays AS ( SELECT json_extract(data,'$.receivedAt') - source_at AS ms FROM road_push_events WHERE source_at IS NOT NULL AND detected_at >= ? ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)` | retained-30-shadow-0 retained-ops · 1회 | 288 / 288 | 0 | SCALAR SUBQUERY 2; SEARCH road_push_events USING INDEX road_push_event_time (detected_at>?); SEARCH road_push_events USING INDEX road_push_event_time (detected_at>?); USE TEMP B-TREE FOR ORDER BY |
| P435 `status()` | `WITH delays AS ( SELECT detected_at - json_extract(data,'$.receivedAt') AS ms FROM road_push_events WHERE source_at IS NOT NULL AND detected_at >= ? ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)` | retained-30-shadow-0 retained-ops · 1회 | 288 / 288 | 0 | SCALAR SUBQUERY 2; SEARCH road_push_events USING INDEX road_push_event_time (detected_at>?); SEARCH road_push_events USING INDEX road_push_event_time (detected_at>?); USE TEMP B-TREE FOR ORDER BY |
| P439 `status()` | `WITH delays AS ( SELECT requested_at - detected_at AS ms FROM road_push_deliveries d JOIN road_push_events e ON e.id = d.event WHERE e.source_at IS NOT NULL AND e.detected_at >= ? AND requested_at IS NOT NULL ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)` | retained-30-shadow-0 retained-ops · 1회 | 193 / 193 | 0 | SCALAR SUBQUERY 2; SEARCH e USING INDEX road_push_event_time (detected_at>?); SEARCH d USING INDEX road_push_delivery_event (event=?); SEARCH e USING INDEX road_push_event_time (detected_at>?); SEARCH d USING INDEX road_push_delivery_event (event=?); USE TEMP B-TREE FOR ORDER BY |
| P443 `status()` | `WITH delays AS ( SELECT checked_at - requested_at AS ms FROM road_push_deliveries WHERE checked_at >= ? AND requested_at IS NOT NULL AND state = 'accepted' ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)` | retained-30-shadow-0 retained-ops · 1회 | 6,001 / 6,001 | 0 | SCALAR SUBQUERY 2; SCAN road_push_deliveries; SCAN road_push_deliveries; USE TEMP B-TREE FOR ORDER BY |
| P451 `status()` | `SELECT COUNT(*) AS count FROM road_push_installations WHERE enabled = 1 AND key_id = ? AND (ends_at IS NULL OR ends_at > ?)` | routes-7-live-0 push-ops · 1회 | 1 / 1 | 0 | SEARCH road_push_installations USING INDEX road_push_active (enabled=?) |
| P453 `status()` | `SELECT kind, json_extract(data,'$.level') AS level, COUNT(*) AS count FROM road_push_events WHERE detected_at >= ? GROUP BY kind, level` | retained-30-shadow-0 retained-ops · 1회 | 192 / 192 | 0 | SEARCH road_push_events USING INDEX road_push_event_time (detected_at>?); USE TEMP B-TREE FOR GROUP BY |
| P455 `status()` | `SELECT state, code, COUNT(*) AS count FROM road_push_deliveries JOIN road_push_events ON road_push_events.id = road_push_deliveries.event WHERE detected_at >= ? OR state IN ('pending','retry_wait','sending') GROUP BY state, code` | retained-30-shadow-0 retained-ops · 1회 | 6,001 / 6,001 | 0 | SCAN road_push_deliveries; SEARCH road_push_events USING INDEX sqlite_autoindex_road_push_events_1 (id=?); USE TEMP B-TREE FOR GROUP BY |
| P458 `status()` | `SELECT COUNT(*) AS count FROM road_push_deliveries WHERE state = 'sending' AND lease_until <= ?` | retained-30-shadow-0 retained-ops · 1회 | 3,000 / 3,000 | 0 | SCAN road_push_deliveries |
| A62 `constructor()` | `CREATE TABLE IF NOT EXISTS aws_refresh (id INTEGER PRIMARY KEY, state TEXT NOT NULL)` | aws-edge-1-shadow-0 aws-edge-miss · 1회 | 1 / 1 | 2 | DDL. 스키마 초기화 묶음 |
| A66 `read()` | `SELECT state FROM aws_refresh WHERE id = 1` | aws-1-shadow-0 aws-concurrent-wait-500 · 1,500회 | 1,500 / 1 | 0 | SEARCH aws_refresh USING INTEGER PRIMARY KEY (rowid=?) |
| A71 `save()` | `INSERT INTO aws_refresh VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state` | aws-1-shadow-0 aws-cold · 2회 | 2 / 1 | 2 | 해당 없음 |


### 동적 SQL의 별도 확인

- `W698`은 소스·종류·시각·cursor 조합에 따라 쿼리를 만든다. 소스별 attempt, gap 검색, 전체 일반 이력, 희소 event, 시각 범위를 각각 실행했다. 본문의 `/history` 비용 편차는 이 변형에서 관측했다.
- `P140`의 수신자 SQL은 통보·살얼음 종류, 기존 기기 설정, 위험 등급, 복구 조건을 조합한다. 신규 통보와 기존 위험 단계 변경, 실제 전송 없이 처리한 기기별 요청을 계측했다. 전국 확대에서 추가되는 구독·특보 종류는 이 부록의 측정 범위를 벗어나므로 다시 부하를 계측한다.
- `P81`과 `P427`은 각각 행 조회와 p95의 공통 실행 위치다. 실제 SQL의 비용은 호출자 `P87`, `P169` 및 `P431` 이후의 p95 SQL처럼 각각의 원문 위치로 집계했다. 따라서 이 두 위임 위치의 비용을 합계에 다시 더하지 않는다.

## 후속 수정 — 469만 행 역산과 수정 검증

| 쿼리 | 469만 행과 비교한 비용 | 운영 확인 항목 |
|---|---|---|
| **대시보드 종료 이력 ORDER BY id DESC LIMIT 100** | 90일 모의 이력 한 응답에 142,568행, **33회에 4,704,744행**. 30일 이력은 47,528행, **99회에 4,705,272행**. 변경 없는 304도 같은 비용. | 캡처와 같은 UTC 구간의 대시보드 200·304 요청 수와 해당 시점의 이력 규모. 몇 개 탭의 정상 폴링만으로도 설명 가능한 최우선 후보다. |
| **tick의 sending 임대 만료 UPDATE** | 3,000건 보관 fixture에서 만료 대상 0건이어도 매분 3,000행, 일 1,440회에 **432만 행**. 전체 tick 합계 약 **440만 행**. | 대상 객체의 보관 발송 행 수와 tick 호출 수. 보관량이 작으면 기여도도 작다. |
| **retryGap의 오래된 미완료 슬롯 정렬** | 30일 복구 적체 fixture에서 후보 조회 단독 **147.8만 행**, tick 합계 약 **156.8만 행**. | 같은 구간의 미완료 수, 복구 시도 횟수와 원천 장애 기간. |
| **warningHealth의 완료 슬롯 COUNT** | 공식 통보 API 약 724행/회. 이 비용만으로 469만 행을 읽으려면 **6,478회**가 필요하다. | 공식 통보 API 및 진단 호출 수. 캡처의 1,240건과 집계 범위가 같다면 이 경로 단독으로는 설명하기 어렵다. |

계정의 469만 행은 사용자 캡처 관측치다. 표의 계산은 **격리에서 측정한 쿼리 비용을 대입한 설명 가능 조건**이다. 그날의 경로별 로그와 실제 이력 건수를 확보하지 못했으므로 운영 쿼리별 비중은 확정하지 않았다.

### 적용한 수정

- 종료 이력에 기존 날짜 부분 인덱스를 적용했다. 새 종료 이력이 쓰이거나 목록 항목이 만료될 때 종료 목록을 갱신한다. 다른 SQL이 대시보드 상태를 바꿔도 같은 종료 목록을 재사용한다.
- 대시보드와 공식 통보의 응답은 동일 상태·유효 시간 동안 메모리에서 재사용한다. 수집 상태와 푸시 기준 이벤트가 바뀌거나 조회 시각이 경계에 도달하면 갱신한다. 대시보드 ETag는 기존과 같은 본문 해시를 사용한다.
- 24시간 특보 집계는 창이 움직일 때 들어오고 나간 슬롯만 센다. 창 안에서 완료된 백필은 트랜잭션 성공 뒤 반영하고, 시계 역행이나 불연속 창은 DB에서 다시 계산한다.
- 복구 우선순위와 푸시 임대 만료에 부분 인덱스를 추가했다. 회차별 선택 조건, 발행·백필 스케줄과 기존 보관 코드가 그대로 동작한다.

| 격리 시험 | 수정 전 읽기 | 수정 후 읽기 |
|---|---:|---:|
| 90일 이력 · 대시보드 첫 조회 | 142,568 | 22 |
| 동일 상태 · 대시보드 304 500건 | 71,284,000 | 0 |
| 동일 상태 · 공식 통보 반복 500건 | 362,000 | 0 |
| 정상일 · tick 1,440회 | 83,787 | 82,215 |
| 30일 적체 · tick 1,440회 | 1,567,751 | 93,298 |
| 푸시 3,000건 보관 · tick 1,440회 | 4,402,347 | 82,215 |
| 정상일 · tick + 매분 두 화면 조회 및 반복 조회 | 위 수정 전 모형 참조 | **111,198** |
| 적체일 · tick + 매분 두 화면 조회 및 반복 조회 | 위 수정 전 모형 참조 | **119,313** |

24시간 재생 총량에는 AWS와 별도 관리자 진단을 포함하지 않았다. 24시간 재생과 동일 상태 500건 반복은 각각 별도 실측이다. 90일 모의 이력이 담긴 스키마에 최초 인덱스를 생성하는 실험에서는 **142,561행 + 3,001행**을 일회성으로 읽었다. 운영 비용은 실제 데이터 크기에 따라 달라진다.

회귀 테스트 **170개**가 통과했다. 신규 검증은 SQL 없는 조건부 재조회, 이력 만료·신규 통보, 특보 이동 창과 백필, 푸시 기준 이벤트 변경 시 ETag 갱신을 포함한다. Worker 번들도 원본과 일치한다.

**배포 상태.** 작업공간 수정과 격리 검증까지 완료했다. 배포 전 최신 잔여 읽기 한도와 초기 인덱스 생성 여유를 확인한다. 배포 뒤에는 UTC 일일 합계와 같은 시간대의 대시보드 200·304 및 tick 건수를 대조한다.

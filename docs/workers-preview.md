# 비온다 Workers 미리보기

Workers Free 네임스페이스 한도(오류 10067)에 도달한 계정에서도 HTTP 경로를 검증할 수 있도록 별도 설정을 제공한다.

- Workers Builds의 `codex/bionda-warning-reliability`, `codex/bionda-warning-freshness-15`, `codex/bionda-safety`, `codex/bionda-consistency`, `codex/bionda-operations` 브랜치에서는 설치 단계가 임시 체크아웃에 `wrangler.json`을 만든다. Wrangler는 이 파일을 `wrangler.toml`보다 먼저 읽는다.
- 설치 스크립트를 생략하거나 다른 브랜치에서도 이 설정을 쓰려면 **비운영 브랜치 배포 명령**에만 `npx wrangler preview --config wrangler.preview.json`을 지정한다.
- 운영 배포는 기존 `wrangler.toml`을 사용한다. Pages 빌드와 일반 로컬 설치에서는 설정을 생성하지 않는다.

이 미리보기는 새 Durable Object를 만들지 않고 예약 수집과 웹 푸시를 실행하지 않는다. 저장소에 의존하는 수집 대시보드는 204, 수집 상태와 푸시 운영 API는 503을 반환한다. 원천 API는 별도 인증키가 필요할 수 있다. 저장·복구·예약 실행은 운영 반영 전에 격리된 로컬 Worker 또는 저장소가 있는 별도 검증 환경에서 확인한다.

`npm test`와 `npm run check:worker`로 코드와 번들을 검증한다. `npx wrangler deploy --dry-run --config wrangler.preview.json`의 바인딩 목록에는 Durable Object가 없어야 하며, `npx wrangler deploy --dry-run --config wrangler.toml`에는 기존 두 바인딩이 모두 있어야 한다.

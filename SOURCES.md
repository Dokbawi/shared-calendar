# 둘이 쓰는 달력 참고 자료

2026-12-18 확인. 사용자 선택은 기획 문서에서 관리한다. 다음은 구현을 검토할 때 참고할 외부 문서다.

- 자료 A · https://www.xdiarys.com/ko/features — 투명 월간 달력, 더블클릭 입력, 완료, 반복, 알림, 카운트다운. 공개 기능이며 설치판의 개별 동작은 미검증.
- 자료 B · https://www.data.go.kr/data/15012690/openapi.do — 한국천문연구원 특일 정보의 공휴일 날짜·이름·휴일 여부. 실제 API 키와 응답은 미확인.
- 자료 C · https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html 및 https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html — 링크 토큰의 만료·일회성 원칙을 초대에 적용하고 요청별 권한을 검사하는 설계 제안.
- 자료 D · https://v2.tauri.app/plugin/updater/ 및 https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API/Using_Service_Workers — PC 서명 검증과 웹앱 새 버전 대기 동작의 참고 자료. 기술 선택 미정.
- 자료 E · https://webkit.org/blog/13878/ — iOS·iPadOS 16.4 이상 홈 화면 웹앱의 알림 허용 절차. 설치 후 사용자가 직접 켜야 한다.

- 자료 F · [GitHub 릴리스](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) — 버전별 배포물과 소스 공개.
- 자료 G · [Google 서버 검증](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token) — Google 로그인 선택 시 서버에서 서명·발급처·대상·만료를 검사하고 sub로 사용자 구분.
- 자료 H · [웹앱 설치 지원](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable) — 플랫폼별 설치 흐름 확인.

## 공유 방식 검토 · 2026-12-18

- 자료 I · [Google 운영 앱 정책](https://developers.google.com/identity/verification/authentication-policy-compliance)과 [사용자 유형](https://support.google.com/cloud/answer/15544987) — 기본 로그인은 민감·제한 권한을 요청하지 않는다. 운영 시 브랜드 검증 신청을 안내한다. Personal 모드는 생성자 한 명만 허용한다.
- 자료 J · [Google OAuth 상태별 동작](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview) — 기본 신원 정보만 요청하면 테스트 사용자 명단 밖에서도 로그인할 수 있다. 달력의 접근 허가는 서버에서 별도로 관리한다.
- 자료 K · [OWASP 세션 관리](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)와 자료 C — 일회용 초대와 기기별 세션을 분리하고 만료·회수는 서버에서 집행한다. 초대 수명과 숫자 대조는 제품 설계 제안이다.

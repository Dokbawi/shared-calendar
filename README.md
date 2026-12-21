# 둘이 쓰는 달력

두 사람이 한국 공휴일과 일정을 함께 관리하는 달력입니다. Windows 바탕화면 앱과 Android·iPhone 홈 화면 웹앱을 지원합니다.

## 설치와 기기 연결

[최신 릴리즈 및 설치 안내](https://github.com/Dokbawi/shared-calendar/releases/latest)

Android와 iPhone은 APK나 IPA 없이 홈 화면 웹앱으로 설치합니다. **달력 소유자가 개인 메시지로 보낸 달력 주소**를 여세요. 이 GitHub 페이지를 홈 화면에 추가하면 달력이 열리지 않습니다.

### Android

1. Chrome에서 달력 주소를 엽니다. 메신저 안에서 열렸다면 주소를 복사해 Chrome에 붙여넣으세요.
2. 오른쪽 위 **⋮ → 홈 화면에 추가 → 설치**를 누릅니다. 기기에 따라 **앱 설치**로 표시됩니다.
3. 홈 화면의 달력 아이콘을 눌러 앱을 엽니다.

### iPhone

1. Safari에서 달력 주소를 엽니다.
2. **공유 → 홈 화면에 추가**를 선택합니다. **웹 앱으로 열기**가 보이면 켠 뒤 **추가**를 누릅니다.
3. 홈 화면의 달력 아이콘을 눌러 앱을 엽니다.

### Windows x64

1. 기존 버전이 열려 있으면 작업 표시줄의 달력 아이콘을 우클릭하고 **종료**하세요. [Windows 설치 프로그램](https://github.com/Dokbawi/shared-calendar/releases/latest/download/SharedCalendar-Windows-Setup.exe)을 실행하세요. Microsoft Edge WebView2 Runtime이 필요합니다.
2. 처음 열 때 소유자가 개인 메시지로 보낸 HTTPS 달력 주소를 입력하세요. 이후에는 현재 Windows 계정으로 보호해 둔 주소로 자동 연결됩니다. 초대 링크는 **기기 연결** 화면에서만 사용하세요.
3. 로그인 시 자동 실행은 기본으로 켜져 있습니다. 작업 표시줄의 달력 아이콘을 우클릭해 **Windows 로그인 시 자동 실행**을 바꾸세요. 자동 실행을 끈 상태로 제거하면 다시 설치해도 꺼진 상태가 유지됩니다. **달력 주소 설정**에서는 다음 실행부터 쓸 주소를 바꾸거나 삭제할 수 있습니다.

기존 ZIP 사용자는 설치 프로그램을 한 번 실행하세요. 같은 Windows 계정과 주소를 사용하면 기기 연결을 이어 씁니다. ZIP만 사용하는 경우 주소 설정은 `CalendarStart.exe --settings`로 열 수 있습니다. 주소 삭제와 프로그램 제거 후에도 기존 기기 인증과 웹 데이터가 남을 수 있습니다. PC를 넘겨줄 때는 먼저 기기 연결을 해제하세요.

### 기기 연결

1. 설치한 앱에서 **기기 연결** 화면이 열리면 소유자에게 초대 링크를 요청하세요.
2. **초대 링크**에 링크를 붙여넣고 **기기 이름**을 입력하세요.
3. 받은 초대에 맞춰 연결하세요.
   - **일반 초대**는 **연결 요청**을 누르고 소유자와 통화로 화면의 6자리 숫자를 대조하세요. 승인이 끝날 때까지 앱을 열어 두세요.
   - **간편 초대**는 소유자에게 다른 경로로 받은 6자리 번호를 직접 입력하고 연결하세요. 번호가 맞으면 즉시 연결됩니다. 다른 기기를 추가할 때도 같은 링크와 번호를 사용하세요. 아이폰에서는 먼저 홈 화면에 앱을 추가하고 그 앱에서 진행하세요.

일반 초대는 기본 10분 동안 한 번만 유효합니다. 기존 친구의 기기를 추가할 때 소유자는 **초대 유효 시간**에서 1시간을 선택할 수 있습니다. 일반 초대는 새 기기마다 따로 요청하세요. 달력 주소, 초대 링크, 확인 숫자, 복구 코드는 공개 게시판에 남기지 마세요.

설치 ZIP에는 달력 주소가 포함되지 않습니다. 달력 소유자의 승인 후에만 일정에 접근할 수 있습니다. 별도 달력을 운영하려면 아래 서버 설치 및 빌드 절차를 이용하세요.

## 지원 범위

한 서버에서 소유자 한 명과 친구 한 명의 기기를 연결·해제하고 한국 공휴일을 조회한다. 같은 사람의 기기는 여러 대 등록할 수 있다. 기존 일정은 소유자 개인 일정으로 가져올 수 있다. 새로운 기기는 소유자 승인 후 연결한다.

Windows 바탕화면 앱에서 창 크기와 투명도를 조절할 수 있습니다. 승인된 Windows 브라우저에서도 **기기 설정 → 업데이트 → 설치 방법**에서 설치 ZIP을 받을 수 있습니다. 브라우저와 전용 앱은 각각 연결해야 합니다.

## 기능 업데이트

**기기 설정 → 업데이트**에서 현재 버전과 변경점을 확인한다. 자동 업데이트는 기기별로 기본 켜짐이다. 앱을 열거나 복귀할 때, 온라인으로 전환할 때, 앱이 보이는 동안 한 시간마다 확인한다. 끄면 업데이트 버튼으로 새 버전을 확인하고 적용한다. 편집·전송이 끝나야 화면을 다시 열며 다른 달력 창이 열려 있으면 닫을 때까지 기다린다. 업데이트 중 문제가 생기면 연결을 확인하고 다시 누른다. 서비스 워커가 없는 브라우저는 업데이트 버튼으로 새 창에서 최신 달력을 연다. 정상 동작을 확인한 뒤 이전 창을 닫는다. Android와 iPhone은 APK를 설치하지 않는다. 새 웹 버전이 배포되면 실행 중인 앱에서 확인한 뒤 적용한다.

지원되는 Windows 앱은 같은 버튼과 자동 설정으로 프로그램도 갱신한다. 최초 실행 폴더와 바로가기를 유지한다. 새 버전의 서명, 파일 크기, 해시, 압축 내용과 버전을 확인한 후 다른 폴더에서 실행한다. 새 앱이 시작에 실패하면 직전 앱으로 돌아온다. 같은 버전은 자동으로 재시작하지 않으며 설정에서 수동으로 다시 시도한다. 종료하거나 숨겨 둔 앱에는 별도의 업데이트 예약 작업을 설치하지 않는다.

새 기능을 배포할 때마다 `client/updates/release.mjs`의 버전을 올리고 변경점을 적는다. 같은 버전으로 다른 파일을 배포하면 기존 기기의 캐시가 갱신되지 않는다. `npm.cmd run cf:check`로 공개 파일과 SHA-256 목록을 만들고 `node tests/updates/browser.mjs`로 수동·자동 적용과 실패 복구를 확인한다. 서비스 워커는 공개 정적 파일만 저장한다. 파일 해시는 다운로드 누락을 확인하고 배포 출처는 HTTPS와 운영 계정으로 보호한다.

## Windows 프로그램 배포

Windows x64 버전 0.4.0부터 실행기와 바탕화면 창은 Rust로 실행한다. 기존 모바일 웹앱과 같은 WebView2 달력을 표시한다. ZIP에는 Rust 실행 파일, x64 WebView2 로더, 주소 입력용 CalendarStart.exe, 시작 스크립트와 안내문이 들어간다. 0.3.0을 통해 갱신한 PC는 기존 .NET 실행기가 이전 형식의 서명과 동반 파일을 확인하고 Rust 창을 연다. 기존 설치 경로는 복구용으로 유지한다.

빌드에는 Rust stable `x86_64-pc-windows-gnu`, MinGW-w64의 gcc와 windres, Python 3.13, 서명 도구와 0.3 호환 파일용 .NET 10 SDK가 필요하다. 버전은 `client/windows/Cargo.toml`과 Cargo.lock에서 함께 관리한다. 아래 명령은 저장소 루트에서 실행한다. 표준 Rust 설치를 쓰면 rustup으로 GNU 도구 체인을 선택한다. 프로젝트에만 도구를 설치했다면 해당 셸에서 CARGO_HOME과 RUSTUP_HOME, 실행 경로를 먼저 지정한다. `dist/rust-sdk`로 격리한 환경의 예를 든다.

```powershell
$env:CARGO_HOME = "$PWD/dist/rust-sdk/cargo"
$env:RUSTUP_HOME = "$PWD/dist/rust-sdk/rustup"
$env:CARGO_TARGET_DIR = "$PWD/dist/rust-build"
$mingwBin = Read-Host 'MinGW-w64 bin 폴더 경로'
$env:Path = "$env:CARGO_HOME/bin;$mingwBin;$env:Path"
```

시험용 앱은 가상 주소와 일회성 시험 키를 사용한다. `tests/windows`의 Python 검사에는 psutil, comtypes가 필요하다. 창 시험에는 test 빌드가 출력한 폴더의 `windows/SharedCalendar.Desktop.exe`를 지정한다. 비교 시에는 운영 프로필과 분리된 동일한 미리보기 창을 순서대로 연다.

```powershell
py -3.13 -B tests/windows/installer.py
cargo test --locked --release --manifest-path client/windows/Cargo.toml
dotnet run --file tools/windows/release.cs -- test https://calendar.invalid 0.7.0 --rust
$testExe = Read-Host '방금 만든 test 폴더의 windows/SharedCalendar.Desktop.exe 경로'
py -3.13 -B tests/windows/controls.py $testExe
# 창 복귀 시험은 미리보기 창을 잠시 앞으로 가져온다.
py -3.13 -B tests/windows/controls.py $testExe --exercise-restore
py -3.13 -B tests/windows/compare.py $testExe
py -3.13 -B tests/windows/migrate.py
```

실제 발행은 운영자가 승인한 경우에만 진행한다. 아래 예시 주소를 운영 HTTPS 주소로 바꾼다. `init`은 최초 한 번만 사용한다. Windows 사용자 키 저장소에 이 서버 전용 내보내기 금지 키를 만든다. 업데이트 서명을 검증하는 키이며 Windows에서 발행자를 인증하는 Authenticode 인증서는 별도다. 키를 잃으면 새 키로 만든 최초 설치본을 신뢰할 수 있는 경로로 다시 제공해야 한다. 서버에 개인 키를 올리지 않는다.

```powershell
$origin = 'https://calendar.example.com'
dotnet run --file tools/windows/release.cs -- init $origin
```

발행할 때마다 같은 계정과 주소에서 Windows 버전을 올린다. 각 명령이 성공했는지 확인하고 다음 명령으로 넘어간다.

```powershell
$version = '0.7.0'
$env:CARGO_ENCODED_RUSTFLAGS = "--remap-path-prefix=$PWD=calendar"
$env:PathMap = "$PWD=calendar"
$env:DebugType = 'None'
$env:DebugSymbols = 'false'
dotnet run --file tools/windows/release.cs -- build $origin $version --rust
npm.cmd run cf:check
npm.cmd run cf:test
$entry = "dist/windows-$version/worker.mjs"
.\node_modules\.bin\wrangler.cmd deploy $entry --dry-run --var "CALENDAR_ORIGIN:$origin"
```

Windows 설치 프로그램을 만들 때는 앞의 빌드를 마친 후 NSIS 3.13 환경에서 다음 명령을 실행한다. `tests/windows/setup.py`는 별도 이름으로 현재 사용자에 설치·재설치한 후 제거를 검사한다.

```powershell
makensis.exe /INPUTCHARSET UTF8 "/DRELEASE=$PWD\dist\windows-$version" "/DVERSION=$version" tools/windows/setup.nsi
py -3.13 -B tests/windows/setup.py "dist/windows-$version"
```

`dist/windows-<버전>/install/SharedCalendar-Windows.zip`에 최초 설치용 파일이 들어 있다. 배포 전 압축을 풀어 운영 주소나 키가 포함되지 않았는지 확인한다. 최초 설치는 위 GitHub 릴리즈나 승인된 서버에서 받는다. 이후 앱은 설치본에 고정된 공개 키로 새 배포 목록의 서명을 확인한다. Cloudflare 배포에서는 설치 ZIP과 업데이트 자료를 Worker 내부 모듈로 묶고 공개 웹 폴더나 서비스 워커 캐시에 넣지 않는다.

현재 서버를 갱신할 때는 아래 Cloudflare 절차에서 대상 이름을 확인하고 실제 발행 명령에 `deploy $entry --name $name --var "CALENDAR_ORIGIN:$origin"`을 사용한다. 웹만 변경해도 마지막 Windows 버전의 진입 파일을 지정한다. 생략하면 서버에서 설치와 업데이트 파일 제공이 중단된다. 미승인 세션의 `/api/desktop/release`, `/api/desktop/install`, `/api/desktop/package` 응답이 401인지 확인한다.

## Windows 월간 달력

### 바탕화면 위젯

Windows 0.7.0부터 작업 표시줄 알림 영역의 달력 아이콘을 오른쪽 클릭하고 **바탕화면 위젯**을 선택한다. 처음에는 기존 일반 창을 유지한다.

- 위젯으로 고정하면 상단 도구가 접히고 클릭이 달력 아래로 통과한다.
- 일정을 편집하거나 위치·크기·불투명도를 바꾸려면 알림 영역의 달력 아이콘을 더블클릭하거나 **달력 편집**을 선택한다. 조정한 뒤 **위젯 복귀**로 다시 고정한다.
- 일반 창으로 계속 쓰려면 메뉴의 **바탕화면 위젯** 체크를 끈다. 현재 Windows 바탕화면에 고정할 수 없을 때는 일반 창으로 돌아간다.

### 달력 창 사용법

0.7.0 새 설치본은 Windows x64와 WebView2 Runtime을 사용한다. .NET Desktop Runtime은 구버전 실행기를 사용할 때만 필요하다. 새 PC에서 설치 프로그램을 실행하고 주소를 입력한 뒤 승인받는다. 같은 Windows 계정과 서버 주소에서 기존 설치본을 교체하면 달력의 WebView2 프로필과 `window.json`을 이어 쓴다. 새 앱은 처음 설치한 폴더의 기본 실행기를 유지하고 업데이트를 사용자별 폴더에서 검증한다. 오류가 나면 직전 정상 버전으로 돌아간다.

- 제작용 windows 폴더에서 `CALENDAR_ORIGIN`이 없으면 번들한 www 폴더의 예시 일정으로 시작한다. 설치 ZIP에는 예시 자료가 포함되지 않는다. 미리보기에서 바꾼 예시 일정은 앱을 종료하면 사라진다. 창의 위치·크기·불투명도는 다음 실행에 유지된다.
- 실제 공유 달력은 아래 서버를 준비하고 Windows 앱을 시작할 때 같은 HTTPS 주소를 `CALENDAR_ORIGIN`에 지정한다. 이미 실행 중이면 알림 영역에서 앱을 종료한 뒤 다시 연다. 기기 연결 화면에 초대 링크를 붙여넣고 초대 방식에 따라 연결한다.
- 제목 표시줄을 끌어 옮기고 창 모서리로 크기를 바꾼다. 상단 슬라이더로 불투명도를 55~100%에서 조절한다. 기본값은 88%다. 다른 창을 활성화하면 달력이 뒤로 이동한다.
- **클릭 통과**를 켜면 달력 아래의 바탕화면 아이콘을 누를 수 있다. 작업 표시줄 알림 영역의 달력 아이콘을 더블클릭하거나 같은 앱을 다시 실행하면 편집으로 돌아간다. **숨기기**는 창만 감추며 종료는 알림 영역 메뉴에서 한다.
- 이전·다음 달과 오늘 버튼으로 이동한다. 날짜를 더블클릭하거나 키보드로 선택하고 Enter를 누르면 일정을 추가한다. 창이 작아지면 날짜별 표시 개수가 줄고 더보기나 점이 나타난다. 더보기를 누르거나 날짜를 선택하고 달력 아래로 스크롤하면 그날의 전체 목록이 보인다. 개인 일정 제목 옆에는 자물쇠를 표시한다.
- 공유 일정은 승인된 두 사람이 함께 고친다. 기념일을 선택하면 남은 날짜가 표시된다. 매주 반복 일정은 완료 여부만 회차별로 저장하며 제목·시간·메모·공개 범위와 삭제는 전체 회차에 적용한다.

## 휴대폰과 알림

HTTPS 주소를 휴대폰에서 열어 홈 화면에 추가한다. 설치된 앱에서 초대를 붙여넣고 기기를 연결한 뒤 날짜를 눌러 하단 목록과 일정 추가를 사용한다. 기기 설정에서 시간 일정의 사전 알림을 선택할 수 있다. 알림은 기본적으로 꺼져 있고 기기별로 설정한다. 권한을 거절해도 달력은 계속 사용할 수 있다. 알림에는 일정 내용을 표시하지 않는다. 앱이 실행 중일 때의 로컬 알림으로, OS가 앱을 중지하거나 종료하면 전달을 보장하지 않는다.

## 서버 시작

Node.js 22.18 이상이 필요하다. Windows에서 Node 22.23.1로 확인했다. 런타임은 Node 내장 기능만 사용한다. SQLite API는 이 버전에서 실험적이다. 브라우저가 신뢰하는 호스트용 HTTPS 인증서와 개인 키를 사용한다. 인증서 경고를 우회하거나 개인 키를 저장소 안에 두지 않는다.

PowerShell에서 저장소 루트를 열고 실제 환경 값으로 설정한다. 기본 바인딩은 이 PC 안에서만 접근 가능한 127.0.0.1이다.

```powershell
$env:CALENDAR_ORIGIN = 'https://localhost:8443'
$env:CALENDAR_CERT = Read-Host '인증서 체인 파일 경로'
$env:CALENDAR_KEY = Read-Host '개인 키 파일 경로'
$env:CALENDAR_DATA = "$HOME\.shared-calendar"
$displayName = Read-Host '소유자 표시 이름'
node server/access/main.mjs setup "$displayName"
node server/access/main.mjs
```

- 설치자가 개인 터미널에서 처음 한 번만 setup을 실행한다. 화면의 복구 코드를 별도 비밀 저장소에 보관한다. 출력이나 터미널 기록을 공유하지 않는다.
- 10분 안에 소유자가 최초 링크를 열어 기기 이름을 넣고 연결한다. 최초 링크는 소유자 자격이므로 타인에게 보내지 않는다. 시간이 지났으면 소유자 기기 복구를 사용한다.
- 이후에는 같은 환경에서 start.cmd 또는 npm start로 시작하고 Ctrl+C로 중지한다. CALENDAR_BIND는 지정한 수신 주소를 사용한다. 다른 기기에서 쓰려면 접근 가능한 서버의 HTTPS 주소, 인증서, 네트워크 설정이 필요하다. localhost 링크는 다른 기기에서 동작하지 않는다.
- 모바일은 우선 달력 주소를 브라우저에서 열고 홈 화면에 추가한다. 설치된 앱을 열어 초대 링크를 붙여넣는다. 메신저에서 링크를 미리 보는 것만으로는 연결되지 않는다.
- 운영 자료와 백업, 개인 키, 인증정보는 접근을 제한한 별도 경로에 보관한다. 저장소 공개 전에 개인 기록, 설정, 커밋 이력, 빌드 산출물도 검사한다.

## 연결과 회수

달력 주소 복사는 접속 위치만 복사한다. 기기 초대에서는 대상이 친구인지 본인의 추가 기기인지 확인한다. 친구 첫 참여와 기존 멤버의 기기 추가를 구분한다. 처음 초대할 때 친구 이름을 지정한다. 같은 사람에게 일반 초대를 다시 발급하면 그 사람의 이전 일반 초대와 대기 요청이 취소된다.

일반 초대에서 친구가 연결을 요청하면 다른 경로로 친구와 직접 통화해 6자리 숫자를 확인하고 입력한다. 요청한 사람과 대상 권한이 일치할 때만 승인한다. 승인 결과는 최초로 요청한 브라우저의 연결용 보안 쿠키와 해당 창의 대기값이 함께 있어야 받을 수 있다. 승인 후 상대방 앱이 연결될 때까지 양쪽을 열어 둔다. 발급할 때 정한 초대 시간 안에 연결을 마쳐야 한다. 숫자 불일치·거절·만료 시 새 초대를 사용한다.

**등록된 친구에게 간편 초대를 보내려면** 기기 설정 → 기기 초대 → 친구 → 기존 멤버의 기기 추가에서 **간편 초대**를 선택한다. 링크는 개인 메시지로, 6자리 번호는 통화 등 별도 경로로 전달한다. 두 값을 모두 아는 사람은 친구의 개인 일정까지 볼 수 있다.

- 기기 종류와 관계없이 같은 링크와 번호를 계속 쓴다. 시간 제한은 없다. 번호가 누적 5회 틀리면 초대가 취소된다. 이전 버전에서 발급한 아이폰과 집 PC용 임시 링크는 더 이상 사용할 수 없다. 이미 연결한 기기는 유지된다.
- 전달한 후 **링크와 번호 숨기기**를 누른다. 숨기거나 창을 닫으면 다시 조회할 수 없다. 필요하면 **간편 초대 교체**로 새 링크와 번호를 발급한다.
- **간편 초대 해제**는 해당 링크를 통한 새 연결을 막는다. 이미 연결된 기기는 개별적으로 해제한다. 링크와 번호 유출이 의심되면 초대를 먼저 해제하고 연결된 기기를 확인한다.
- 사무실 PC, 아이폰, 집 PC는 기기 목록에서 구분된다. 세 기기의 작성자와 개인 일정은 같은 친구 한 명에게 속한다.
- 분실 기기는 소유자 화면에서 해제한다. 기존 세션은 최대 90일이다. 연결했던 기기가 오프라인이면 저장된 사본을 원격 삭제할 수 없다.
- 마지막 소유자 기기까지 잃었다면 일회용 복구 코드를 사용한다. 이전 소유자 세션과 대기 초대가 사라진다. 새 복구 코드를 즉시 보관한다.
- 데이터베이스 백업을 복원할 때는 서비스가 중지된 상태에서 이전 연결을 모두 폐기한 후에만 재개한다. 서버 관리자가 복구한 데이터 경로를 확인하고 개인 터미널에서 `node server/access/main.mjs reset-after-restore`를 실행한다. 출력된 새 코드로 소유자를 복구한 뒤 친구를 다시 연결한다.

## 공휴일

선택 사항인 KASI_SERVICE_KEY는 서버 환경에만 제공한다. 한국천문연구원 특일 정보의 공휴일 자료를 사용한다. 인증키나 정상 응답이 없으면 마지막 확인본을 사용한다. 캐시가 없으면 2026·2027년은 확인 시각이 없는 참고본, 나머지는 미확인으로 구별한다.

## 개인 일정과 공유 일정

개인 일정은 작성자만 조회·수정·삭제할 수 있다. 공유 일정은 두 사람 모두 편집할 수 있다. 작성자만 공개 범위를 바꿀 수 있다. 새 일정은 공개 범위를 생략하면 공유로 저장한다. 나만 보려면 ‘개인 · 나만’을 선택한다. 기존 일정을 수정할 때 범위를 생략하면 저장된 값을 유지한다. CalendarTask 최초 이전용 명령행은 개인으로 저장한다. 기기 설정에서 파일을 가져올 때는 개인이 기본이며 저장 전에 공유로 바꿀 수 있다. 올해 일정 동기화 버튼은 공유로 바로 저장한다. 공유를 해제해도 상대가 이미 받은 사본이나 알림까지 회수할 수는 없다.

### CalendarTask에서 올해 일정 동기화

Windows 0.6.0 이상에서 달력 소유자가 **기기 설정 → 올해 일정 동기화**를 누른다. 한국 시간 기준 올해 1월 1일부터 12월 31일까지 현재 선택한 CalendarTask의 날짜 칸을 읽고 새 항목을 **즉시 둘의 공유 일정으로 저장**한다. 상대방에게 공개할 수 있는 달력인지 먼저 확인한다. 파일을 선택하거나 저장을 한 번 더 누를 필요가 없다. 별도 반복 일정, 알림, 카운트다운과 바탕 화면 메모는 대상에서 제외한다.

- CalendarTask의 퍼즐 모양 메뉴에서 **AI 작업 플랫폼 → AI 앱이 일정을 기록하도록 허용**을 켠다. 이 설정은 연결 앱에 읽기와 쓰기를 함께 허용한다. 이 달력은 현재 달력 확인과 날짜 칸 조회만 요청한다. 다른 AI 앱이나 외부 모델에 연결할 필요가 없다. 가져오기 뒤 설정을 끄면 다음 사용 전 다시 켜야 한다.
- CalendarTask에서 **설정 복사**를 누른 다음 Windows 작업 표시줄에서 둘이 쓰는 달력 아이콘을 우클릭한다. **CalendarTask 연결 → 예**를 눌러 연결 키를 현재 Windows 계정으로 보호해 저장한다. 설정에는 접근 키가 들어 있으므로 채팅과 소스에 붙여 넣지 말고 클립보드 기록에서도 삭제한다. 다시 연결하려면 같은 과정을 반복한다. 연결을 해제하려면 **CalendarTask 연결 → 아니요**를 선택한다.
- 이 PC에서 처음 연결하는 서버는 Windows의 확인 창에서 대상 주소를 확인한 후 허용한다. 승인한 서버에서만 버튼을 눌러 가져올 수 있다. 별도의 상시 조회는 없다.
- 파일 가져오기와 중복 기록을 함께 사용한다. 이전에 가져온 항목은 양쪽에서 편집하거나 삭제한 뒤에도 같은 원본으로 다시 추가되지 않는다. 원본의 날짜나 문구, 완료 여부를 바꾸면 별개의 항목으로 인식할 수 있다. 글자색은 제거하고 완료 표시는 한국어 내보내기 형식인 ‘(완료)’로 가져온다.
- CalendarTask 3.34.328.9898의 제조사 서명을 확인한 Windows 연동 프로그램과 일치하는 버전만 실행한다. 버전이 달라지거나 한도(1,500건 또는 변환한 텍스트 256 KiB)를 초과하면 파일로 기간을 나눠 가져온다. 도중에 읽기가 실패하면 수집된 일부를 전송하지 않는다.

### CalendarTask 파일 가져오기

소유자가 **기기 설정 → 파일로 가져오기**(구버전은 **기존 캘린더와 데이터 동기화**)를 누르면 Windows에서 실행 중인 CalendarTask 창으로 전환을 시도한다. 전환되지 않으면 직접 연다.

1. CalendarTask에서 **내보내기 → 텍스트 파일 → 항상**으로 저장하고 달력으로 돌아와 파일을 고른다. 한 번에 UTF-8 텍스트 256 KiB, 일정 1,500건까지 가능하다.
2. **서버에서 중복 확인**을 누르면 내보낸 내용이 연결된 서버로 전송된다. 추가·중복 건수를 확인한다.
3. 개인 또는 공유를 선택하고 **가져오기**를 누른다. 기본값은 개인이다. 가져오기는 단방향이다. 같은 항목을 다시 가져와도 기존 편집과 삭제는 유지된다. 원본 날짜나 내용이 바뀌면 새 일정으로 추가될 수 있다.

### CalendarTask의 Windows 텍스트 내보내기 (로컬 서버 명령행)

CalendarTask에서 내보내기 → 텍스트 파일 → 원하는 기간을 선택한다. 내보내기 파일에는 일정 원문이 평문으로 들어 있다. 개인 PC의 사용자 전용 폴더에 두고 프로젝트나 동기화 폴더에는 넣지 않는다. 새 달력의 데이터 디렉터리는 서버와 같은 CALENDAR_DATA 또는 사용자 홈의 .shared-calendar다. 설치 전 가져온 자료는 서버를 비공개로 설정한 소유자에게 귀속된다. 첫 소유자 설정은 본인만 실행한다. 실제 사용 중인 DB는 가져오기 전 서버를 중지하고 개인 백업을 만든다.

```powershell
node tools/import/calendartask.mjs check "내보낸 텍스트 파일 경로"
node tools/import/calendartask.mjs import "내보낸 텍스트 파일 경로"
```

- Windows UTF-8 텍스트의 날짜별 번호 목록을 읽는다. 저장 전 전체 형식을 확인하며 낯선 형식, 날짜 오류, 빈 제목은 거부한다.
- 날짜와 각 번호의 문구를 보존한다. 문구 안의 시간이나 기호는 해석하지 않는다. 별도 시각·반복 규칙·알림·완료 정보·서식은 이 형식에서 복원하지 않는다. 완료 표시가 없는 가져온 항목의 done 기본값은 false다.
- 저장 결과에는 집계와 최초·최종 날짜가 표시된다. 동일 날짜와 동일 내용의 항목이 여러 개면 개수까지 보존한다. 같은 파일을 재실행해도 다시 추가하지 않는다. 수정된 내보내기는 새 항목을 만들 수 있으므로 양방향 동기화 용도로 쓰지 않는다.
- 새 멤버를 초대해도 기존 개인 일정은 자동 공유되지 않는다. 서버 관리자가 로컬 DB 파일 자체를 열 수 있으므로 저장소 접근을 본인에게만 허용한다.

## Cloudflare 무료 서버

운영자 한 명이 [Cloudflare 가입](https://dash.cloudflare.com/sign-up)과 이메일 인증을 마치고 [2단계 인증](https://developers.cloudflare.com/fundamentals/account/account-security/2fa/)을 켜는 것을 권장한다. 친구에게 관리자 계정이나 복구 코드를 주지 않는다. [workers.dev 주소](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)와 기기 연결 화면, 웹 파일은 공개된다. 서버는 승인된 기기만 일정·구성원·변경 통지에 접근하도록 검사한다. 개인 일정은 작성자만, 공유 일정은 두 사람 모두 보고 편집한다. 서버 관리자까지 차단하는 종단 간 암호화는 제공하지 않는다.

[Workers Free](https://developers.cloudflare.com/workers/platform/pricing/)의 일일 동적 요청 10만 건과 [SQLite 기반 Durable Objects Free](https://developers.cloudflare.com/durable-objects/platform/pricing/)의 일일 요청 10만 건, 읽기 500만 행, 쓰기 10만 행 등은 계정의 다른 프로젝트와 함께 계산한다. 무료 한도를 넘으면 요청이나 저장이 실패할 수 있다. 대시보드에서 Free 상태와 사용량을 확인하고 유료 전환은 하지 않는다. 공개 주소에 요청이 몰리면 두 사람도 영향을 받을 수 있다.

### 외부에 보내지 않고 검사하기

Node.js 22.19 이상과 npm을 사용한다. 실제 일정 DB, 내보내기 파일, 기기 정보, 비밀 키를 프로젝트에 넣지 않는다.

```powershell
npm.cmd ci
npm.cmd run cf:check
npm.cmd run cf:test
node tests/cloudflare/browser.mjs
```

마지막 시험에는 Playwright와 Edge가 필요하다. 로컬 검사는 가상 사용자와 임시 저장소를 사용한다. 공개 파일은 `server/cloudflare/assets.mjs`에 열거하고 생성한 `release.json`을 추가하며 배포 폴더에 목록 외 파일이 있으면 준비를 중단한다.

### 새 빈 서버를 배포할 때

운영자가 배포를 승인한 뒤 Workers 대시보드에서 무료 플랜, 본인 계정의 기존 workers.dev 하위 도메인, 사용할 이름이 비어 있는지 확인한다. 아래 두 변수는 직접 채운다. 계정이 여러 개면 배포할 계정을 먼저 확인한다. 기존 Worker에는 실행하지 않는다.

```powershell
.\node_modules\.bin\wrangler.cmd login --use-keyring --scopes account:read user:read workers_scripts:write
$name = Read-Host '새 Worker 이름'
$subdomain = Read-Host '계정 하위 도메인 이름만 입력'
$origin = "https://$name.$subdomain.workers.dev"
npm.cmd run cf:check
if ($LASTEXITCODE -eq 0) {
  .\node_modules\.bin\wrangler.cmd deploy --name $name --var "CALENDAR_ORIGIN:$origin"
}
```

배포할 때마다 동일한 이름과 정확한 HTTPS 주소를 사용한다. 주소가 다르면 요청을 거부한다. 새 시크릿 창에서 연결 화면만 열리는지, `/api/events?members=1`과 `/api/access`가 401인지 확인한다. 공개 주소만으로 첫 소유자 자리를 차지할 수 없다.

소유자가 직접 비공개 터미널에서 `node tools/cloudflare/owner.mjs $origin "표시 이름"`을 실행한다. 화면의 해시를 본인 Worker의 임시 Secret `BOOTSTRAP_HASH`로 저장하고 안내에 따라 주소를 다시 입력한다. 원본 키는 명령행·주소·설정 파일에 쓰지 않는다. 소유자 링크로 첫 기기를 등록하고 복구 코드는 비밀번호 관리자에 보관한다. 임시 Secret을 제거하고 터미널 기록을 공유하지 않는다. 공휴일 API를 쓰는 경우 별도 Secret `KASI_SERVICE_KEY`를 사용한다.

새 기기에는 **달력 주소 복사**로 얻은 주소를 개인 메시지로 보낸다. 친구가 설치한 앱을 열면 **기기 초대**에서 초대 링크를 만들어 따로 보낸다. 일반 초대는 기본 10분이며 기존 친구 기기 추가 시 1시간을 선택할 수 있다. 소유자와 실시간 대조가 어려우면 위의 간편 초대를 사용한다. 새 기기도 따로 연결하고 분실 시 해당 기기를 해제한다. 실제 사용에 앞서 휴대폰 초대·개인 일정 격리·해제 후 재접속·백업 복원을 확인한다. 이 배포는 빈 저장소로 시작한다. 기존 PC 일정을 이전하려면 별도 이관과 건수·작성자·공개 범위 검증이 필요하다.

## 개발 검증

```powershell
node --test tests/access/*.test.mjs tests/dates/*.test.mjs tests/events/*.test.mjs tests/calendar/*.test.mjs tests/import/*.test.mjs
node tests/calendar/browser.mjs
node tests/calendar/idle.mjs
node tests/calendar/alerts.mjs
node tests/calendar/usability.mjs
node tests/events/browser.mjs
node tests/access/browser.mjs
```

HTTPS 시험에는 OpenSSL, 브라우저 시험에는 Playwright와 Edge가 필요하다. 브라우저 시험은 독립된 임시 인증서와 메모리 DB를 쓰는 루프백 전용 환경에서 가상 사용자 세 명을 연다. 운영 인증서나 사용자 프로필을 쓰지 않는다.

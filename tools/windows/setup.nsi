Unicode true
RequestExecutionLevel user
ManifestDPIAware true
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!ifndef RELEASE
  !error "Define RELEASE as the absolute release directory"
!endif
!define APP "둘이 쓰는 달력"
!define ID "SharedCalendar"
!define RUN "Software\Microsoft\Windows\CurrentVersion\Run"
!define ENTRY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${ID}"
!define START '"$INSTDIR\CalendarStart.exe" --startup'
Name "${APP}"
OutFile "${RELEASE}\install\SharedCalendar-Windows-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\${ID}\app"
SetCompressor /SOLID lzma
SetOverwrite on
ShowInstDetails nevershow
!define MUI_WELCOMEPAGE_TEXT "현재 Windows 사용자에게 달력을 설치합니다. 처음 설치하면 로그인할 때 자동으로 실행됩니다. 작업 표시줄의 달력 아이콘을 우클릭하면 자동 실행을 끄거나 켤 수 있습니다.$\r$\n$\r$\n기존 달력이 열려 있다면 트레이에서 종료해 주세요."
!define MUI_FINISHPAGE_RUN "$INSTDIR\CalendarStart.exe"
!define MUI_FINISHPAGE_RUN_TEXT "달력 열기"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Korean"

!macro CheckUnlocked FILE
  ${If} ${FileExists} "$INSTDIR\${FILE}"
    ClearErrors
    FileOpen $0 "$INSTDIR\${FILE}" a
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONEXCLAMATION "달력과 주소 설정 창을 모두 종료하고 다시 시도하세요." /SD IDOK
      Abort
    ${EndIf}
    FileClose $0
  ${EndIf}
!macroend

!macro CheckClosed
  !insertmacro CheckUnlocked "CalendarStart.exe"
  !insertmacro CheckUnlocked "SharedCalendar.Desktop.exe"
  !insertmacro CheckUnlocked "runtimes\win-x64\native\WebView2Loader.dll"
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK "Windows x64가 필요합니다." /SD IDOK
    Abort
  ${EndIf}
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${ID}\app"
FunctionEnd

Section "달력"
  !insertmacro CheckClosed
  SetOutPath "$INSTDIR"
  File "${RELEASE}\windows\CalendarStart.exe"
  File "${RELEASE}\windows\SharedCalendar.Desktop.exe"
  SetOutPath "$INSTDIR\runtimes\win-x64\native"
  File "${RELEASE}\windows\runtimes\win-x64\native\WebView2Loader.dll"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\CalendarStart.exe"
  CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\CalendarStart.exe"
  CreateShortcut "$SMPROGRAMS\${APP} 주소 설정.lnk" "$INSTDIR\CalendarStart.exe" "--settings"
  ReadRegStr $0 HKCU "${ENTRY}" "InstallLocation"
  ReadRegDWORD $2 HKCU "Software\${ID}" "StartupDisabled"
  ${If} $0 == ""
  ${AndIf} $2 != 1
    ClearErrors
    ReadRegStr $1 HKCU "${RUN}" "${ID}"
    ${If} ${Errors}
      WriteRegStr HKCU "${RUN}" "${ID}" '${START}'
    ${EndIf}
  ${EndIf}
  WriteRegStr HKCU "${ENTRY}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${ENTRY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${ENTRY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${ENTRY}" "DisplayIcon" "$INSTDIR\CalendarStart.exe"
  WriteRegStr HKCU "${ENTRY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${ENTRY}" "NoModify" 1
  WriteRegDWORD HKCU "${ENTRY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  ReadRegStr $0 HKCU "${ENTRY}" "InstallLocation"
  ${If} $0 != "$LOCALAPPDATA\Programs\${ID}\app"
  ${OrIf} $INSTDIR != $0
    Abort
  ${EndIf}
  !insertmacro CheckClosed
  ClearErrors
  Delete "$INSTDIR\CalendarStart.exe"
  Delete "$INSTDIR\SharedCalendar.Desktop.exe"
  Delete "$INSTDIR\runtimes\win-x64\native\WebView2Loader.dll"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "파일을 제거하지 못했습니다. 달력과 주소 설정 창을 종료한 후 다시 시도하세요." /SD IDOK
    Abort
  ${EndIf}
  ReadRegStr $0 HKCU "${RUN}" "${ID}"
  ${If} $0 == '${START}'
    DeleteRegValue HKCU "${RUN}" "${ID}"
    DeleteRegValue HKCU "Software\${ID}" "StartupDisabled"
    DeleteRegKey /ifempty HKCU "Software\${ID}"
  ${ElseIf} $0 == ""
    WriteRegDWORD HKCU "Software\${ID}" "StartupDisabled" 1
  ${EndIf}
  DeleteRegKey HKCU "${ENTRY}"
  Delete "$SMPROGRAMS\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP} 주소 설정.lnk"
  Delete "$DESKTOP\${APP}.lnk"
  RMDir "$INSTDIR\runtimes\win-x64\native"
  RMDir "$INSTDIR\runtimes\win-x64"
  RMDir "$INSTDIR\runtimes"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd

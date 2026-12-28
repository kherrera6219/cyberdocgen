!macro customUnInstall
  ; Attempt graceful shutdown before falling back to forced termination so PGlite can flush cleanly.
  nsExec::ExecToLog 'taskkill /IM CyberDocGen.exe'
  Pop $0
  nsExec::ExecToLog 'taskkill /IM cyberdocgen.exe'
  Pop $0
  Sleep 2000
  nsExec::ExecToLog 'taskkill /F /T /IM CyberDocGen.exe'
  Pop $0
  nsExec::ExecToLog 'taskkill /F /T /IM cyberdocgen.exe'
  Pop $0

  ; Support unattended full cleanup with:
  ; "Uninstall CyberDocGen.exe" /S /REMOVEALLDATA
  ${GetParameters} $R0
  ${GetOptions} $R0 "/REMOVEALLDATA" $R1
  IfErrors +2 0
    Goto remove_data

  ; Show a message box to ask the user if they want to delete their data
  IfSilent keep_data
  MessageBox MB_YESNO|MB_ICONQUESTION "Do you want to completely remove all CyberDocGen application data (database, documents, and settings)?$\n$\nSelect 'Yes' to remove everything, or 'No' to keep your data for future use." /SD IDNO IDYES remove_data

keep_data:
  DetailPrint "Kept application data in $APPDATA\cyberdocgen, $LOCALAPPDATA\CyberDocGen, and legacy $APPDATA\rest-express paths for future use"
  Goto uninstall_complete

remove_data:
  ; Remove current package data directories and legacy rest-express / CyberDocGen directories
  RMDir /r "$APPDATA\cyberdocgen"
  RMDir /r "$LOCALAPPDATA\cyberdocgen"
  RMDir /r "$APPDATA\CyberDocGen"
  RMDir /r "$LOCALAPPDATA\CyberDocGen"
  RMDir /r "$APPDATA\rest-express"
  RMDir /r "$LOCALAPPDATA\rest-express"
  ; Remove any Credential Manager target that contains CyberDocGen.
  ; This handles known keys and future provider keys without script changes.
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -Command "$$targets = cmdkey /list | Select-String ''Target:'' | ForEach-Object { ($$_ -replace ''^\s*Target:\s*'', '''').Trim() } | Where-Object { $$_ -like ''*CyberDocGen*'' }; foreach ($$target in $$targets) { cmdkey /delete:$$target | Out-Null }"'
  Pop $0
  DetailPrint "Removed application data from cyberdocgen, CyberDocGen, and legacy rest-express directories in AppData/LocalAppData"

uninstall_complete:
  ; Keep the standard NSIS uninstaller progress page.
  DetailPrint "Standard uninstaller wizard enabled: uninstall progress page"

  IfSilent skip_uninstall_message
  MessageBox MB_OK "CyberDocGen has been uninstalled successfully."
skip_uninstall_message:
!macroend

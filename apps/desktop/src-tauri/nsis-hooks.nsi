; NSIS installer hooks for FocusBlock production setup
; Registers Chrome Native Messaging bridge and background service

!include "WordFunc.nsh"

!macro NSIS_HOOK_POSTINSTALL
  SetShellVarContext all

  ; If executables were installed into resources subfolder, copy them to $INSTDIR root
  IfFileExists "$INSTDIR\resources\focus-native-host.exe" 0 +2
    CopyFiles /SILENT "$INSTDIR\resources\focus-native-host.exe" "$INSTDIR\focus-native-host.exe"

  IfFileExists "$INSTDIR\resources\focus-service.exe" 0 +2
    CopyFiles /SILENT "$INSTDIR\resources\focus-service.exe" "$INSTDIR\focus-service.exe"

  ; Create ProgramData FocusBlock directory
  CreateDirectory "$APPDATA\FocusBlock"

  ; Escape backslashes in $INSTDIR for valid JSON formatting
  ${WordReplace} "$INSTDIR" "\" "\\" "+" $1

  ; Write com.focusblock.bridge.json manifest pointing to installed native host
  FileOpen $0 "$APPDATA\FocusBlock\com.focusblock.bridge.json" w
  FileWrite $0 '{$\r$\n'
  FileWrite $0 '  "name": "com.focusblock.bridge",$\r$\n'
  FileWrite $0 '  "description": "FocusBlock Chrome policy bridge",$\r$\n'
  FileWrite $0 '  "path": "$1\\focus-native-host.exe",$\r$\n'
  FileWrite $0 '  "type": "stdio",$\r$\n'
  FileWrite $0 '  "allowed_origins": [$\r$\n'
  FileWrite $0 '    "chrome-extension://gmlbmoeejgjgmeffemfelecnmbiglfld/"$\r$\n'
  FileWrite $0 '  ]$\r$\n'
  FileWrite $0 '}$\r$\n'
  FileClose $0

  ; Register the Native Messaging Host in Windows Registry (HKLM & HKCU)
  WriteRegStr HKLM "Software\Google\Chrome\NativeMessagingHosts\com.focusblock.bridge" "" "$APPDATA\FocusBlock\com.focusblock.bridge.json"
  WriteRegStr HKCU "Software\Google\Chrome\NativeMessagingHosts\com.focusblock.bridge" "" "$APPDATA\FocusBlock\com.focusblock.bridge.json"

  ; Install and start FocusBlockService if present
  IfFileExists "$INSTDIR\focus-service.exe" 0 +3
    ExecWait 'sc.exe create FocusBlockService binPath= "\"$INSTDIR\focus-service.exe\"" start= auto DisplayName= "FocusBlock Service"'
    ExecWait 'sc.exe start FocusBlockService'

  SetShellVarContext current
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  SetShellVarContext all

  ; Stop FocusBlockService and wait for it to actually exit. The service holds
  ; data.db open, so deleting the database before it stops would silently fail
  ; and leave the focus history on the machine.
  ExecWait 'sc.exe stop FocusBlockService'
  Sleep 3000

  ; Delete the machine-wide history database first, then the rest of the folder.
  ; Delete clears the error flag on success, so a missing file is not a failure.
  Delete "$APPDATA\FocusBlock\data.db"
  Delete "$APPDATA\FocusBlock\data.db-wal"
  Delete "$APPDATA\FocusBlock\data.db-shm"

  ; Remove and unregister the service.
  ExecWait 'sc.exe delete FocusBlockService'

  ; Remove Chrome Native Messaging Host registry keys
  DeleteRegKey HKLM "Software\Google\Chrome\NativeMessagingHosts\com.focusblock.bridge"
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\com.focusblock.bridge"

  ; Remove the manifest and the rest of the machine-wide folder. The recursive
  ; RMDir is what makes the policy's "uninstall removes everything" true; the
  ; earlier non-recursive call left the database behind.
  Delete "$APPDATA\FocusBlock\com.focusblock.bridge.json"
  RMDir /r "$APPDATA\FocusBlock"

  SetShellVarContext current
!macroend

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

  ; Create ProgramData FocusBlock directory, then lock it down. The SYSTEM
  ; service writes the history database here and Chrome reads the manifest here,
  ; so nobody but SYSTEM and Administrators may write. Left alone the folder
  ; inherits C:\ProgramData's defaults, where every local account can create
  ; files and read the database (FB-SEC-003, FB-SEC-034).
  CreateDirectory "$APPDATA\FocusBlock"

  ; Runs on every install, not only when the folder is new, so upgrading a
  ; machine installed before this hook repairs it. SIDs instead of account names,
  ; because SYSTEM, Administrators and Users are localized on non-English
  ; Windows. Users gets read on the folder only, with no (OI)(CI), so nothing
  ; created inside it - data.db above all - is readable by another local account.
  ;
  ; Grant before stripping. On an upgrade every entry here is inherited, so
  ; /inheritance:r first would empty the DACL and refuse every caller - the SYSTEM
  ; service included - until the grant landed, and leave it that way if the
  ; install stopped in between.
  ExecWait '"$SYSDIR\icacls.exe" "$APPDATA\FocusBlock" /grant:r *S-1-5-18:(OI)(CI)(F) *S-1-5-32-544:(OI)(CI)(F)' $2
  ; /grant:r keeps the inheritance flags of an entry it replaces, so a folder an
  ; administrator once opened by hand would keep passing Users down to data.db.
  ; Dropping the entry, then stripping, then re-adding it makes that grant
  ; folder-only.
  ExecWait '"$SYSDIR\icacls.exe" "$APPDATA\FocusBlock" /remove:g *S-1-5-32-545'
  ExecWait '"$SYSDIR\icacls.exe" "$APPDATA\FocusBlock" /inheritance:r'
  ExecWait '"$SYSDIR\icacls.exe" "$APPDATA\FocusBlock" /grant:r *S-1-5-32-545:(RX)' $3

  ; Children written by an earlier install still carry the inherited Users entry,
  ; so they end up with explicit grants only. Same order, same reason: data.db is
  ; live, and stripping first would leave it unreadable to the running service
  ; mid-upgrade. The explicit Users read grant on the manifest survives the strip,
  ; being explicit rather than inherited.
  ExecWait '"$SYSDIR\icacls.exe" "$APPDATA\FocusBlock\*" /grant:r *S-1-5-18:(F) *S-1-5-32-544:(F) /T /C'
  ExecWait '"$SYSDIR\icacls.exe" "$APPDATA\FocusBlock\*" /inheritance:r /T /C'

  IntOp $4 $2 + $3
  IntCmp $4 0 focusblock_acl_ok
    DetailPrint "Warning: could not restrict permissions on $APPDATA\FocusBlock (icacls exit $4). Another local account may be able to read the focus history."
  focusblock_acl_ok:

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

  ; Chrome reads the manifest as the signed-in user, and the folder's Users entry
  ; stops at the folder, so read access is granted on the file itself. The release
  ; extension-id file sits beside it and is read the same way when it is present.
  ExecWait '"$SYSDIR\icacls.exe" "$APPDATA\FocusBlock\com.focusblock.bridge.json" /grant *S-1-5-32-545:(R)'
  IfFileExists "$APPDATA\FocusBlock\focusblock-web-store-extension-id.txt" 0 +2
    ExecWait '"$SYSDIR\icacls.exe" "$APPDATA\FocusBlock\focusblock-web-store-extension-id.txt" /grant *S-1-5-32-545:(R)'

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

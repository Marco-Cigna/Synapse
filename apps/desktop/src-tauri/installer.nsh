; The engine folder is replaced as a whole, so that no file of another version stays in it.
; The old version waits in synapse.old until the new one is complete. After an interruption
; the next installer finds it there, and the note tells that the rest is ours as well.

!define PROGRAM "$INSTDIR\synapse.exe"
!define ENGINE "$INSTDIR\engine"
!define OLD "$INSTDIR\synapse.old"
!define NOTE "$INSTDIR\unfinished-installation.txt"

AllowSkipFiles off
Var Old

!macro Remove path
  ; The engine needs a moment to stop after the window has closed.
  StrCpy $R0 0
  ${Do}
    Delete "${path}"
    RMDir /r "${path}"
    ${IfNot} ${FileExists} "${path}"
      ${ExitDo}
    ${EndIf}
    Sleep 500
    IntOp $R0 $R0 + 1
  ${LoopUntil} $R0 > 20
!macroend

!macro RemoveOld
  ; Without its program, the rest is no longer taken for a complete version.
  !insertmacro Remove "${OLD}\synapse.exe"
  ${IfNot} ${FileExists} "${OLD}\synapse.exe"
    !insertmacro Remove "${OLD}\engine"
    RMDir "${OLD}"
  ${EndIf}
!macroend

!macro StopInstall reason
  ${If} ${Silent}
    !insertmacro WriteErrorToConsole "${reason}$\n"
  ${Else}
    MessageBox MB_ICONSTOP "${reason}"
  ${EndIf}
  Abort "${reason}"
!macroend

!macro OneAtATime
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Global\${BUNDLEID}.setup") p .R1 ?e'
  Pop $R0
  ${If} $R1 = 0
  ${OrIf} $R0 = 183
    !insertmacro StopInstall "${PRODUCTNAME} is already being installed or removed. Wait until that has finished."
  ${EndIf}
!macroend

!define RECOVERY "This installation was interrupted. Start the installer again."

!macro OnlyOurs
  ${If} ${FileExists} "${NOTE}"
    StrCpy $R0 ""
    FileOpen $R1 "${NOTE}" r
    FileRead $R1 $R0
    FileClose $R1
    ${If} $R0 != "${RECOVERY}"
      !insertmacro StopInstall "Choose another folder. $INSTDIR contains an unrelated installation note."
    ${EndIf}
  ${Else}
    ${If} ${FileExists} "${OLD}"
      !insertmacro StopInstall "Check the backup in ${OLD} before installing again."
    ${EndIf}
    ${If} ${FileExists} "${ENGINE}"
    ${OrIf} ${FileExists} "${PROGRAM}"
      ${IfNot} ${FileExists} "${ENGINE}\worker.py"
      ${OrIfNot} ${FileExists} "${ENGINE}\NOTICES.txt"
      ${OrIfNot} ${FileExists} "${PROGRAM}"
        !insertmacro StopInstall "Choose another folder. $INSTDIR contains files from another program."
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro FinishCleanup
  !insertmacro RemoveOld
  ${IfNot} ${FileExists} "${OLD}"
    Delete "${NOTE}"
  ${EndIf}
!macroend

!macro KeepOld
  !insertmacro RemoveOld
  ${If} ${FileExists} "${OLD}"
    !insertmacro StopInstall "Close programs using ${OLD}, then start the installer again."
  ${EndIf}
  CreateDirectory "${OLD}"
  ClearErrors
  CopyFiles /SILENT "${PROGRAM}" "${OLD}"
  ${If} ${Errors}
    StrCpy $R1 "The old version could not be copied. Check that the disk has room, then start this again."
  ${Else}
    StrCpy $R1 "${PRODUCTNAME} is still in use. Close it and its running tests, then start this again."
    StrCpy $R0 0
    ${Do}
      ClearErrors
      Rename "${ENGINE}" "${OLD}\engine"
      ${IfNot} ${Errors}
        StrCpy $Old "kept"
        ${ExitDo}
      ${EndIf}
      Sleep 500
      IntOp $R0 $R0 + 1
    ${LoopUntil} $R0 > 20
  ${EndIf}
  ${If} $Old != "kept"
    !insertmacro FinishCleanup
    !insertmacro StopInstall $R1
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro OneAtATime
  !insertmacro OnlyOurs
  !insertmacro CheckIfAppIsRunning "${PROGRAM}" "${PRODUCTNAME}"
  ClearErrors
  FileOpen $R1 "${NOTE}" w
  FileWrite $R1 "${RECOVERY}"
  FileClose $R1
  ${If} ${Errors}
    !insertmacro StopInstall "Cannot write the installation note in $INSTDIR."
  ${EndIf}
  ${If} ${FileExists} "${OLD}\synapse.exe"
  ${AndIf} ${FileExists} "${OLD}\engine\worker.py"
    StrCpy $Old "kept"
  ${ElseIf} ${FileExists} "${PROGRAM}"
  ${AndIf} ${FileExists} "${ENGINE}\worker.py"
    !insertmacro KeepOld
  ${Else}
    StrCpy $Old "none"
  ${EndIf}
  !insertmacro Remove "${ENGINE}"
  ${If} ${FileExists} "${ENGINE}"
    !insertmacro StopInstall "Another program is using ${ENGINE}. Close it, then start this again."
  ${EndIf}
  ; Showing the name of every file takes as long as copying them.
  DetailPrint "Copying files"
  SetDetailsPrint none
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro Remove "${OLD}\synapse.exe"
  StrCpy $Old "replaced"
  ${If} ${Silent}
    !insertmacro FinishCleanup
  ${EndIf}
!macroend

; The new version opens first. Nobody has to wait for the old one to be deleted.
Function .onGUIEnd
  ${If} $Old == "replaced"
    !insertmacro FinishCleanup
  ${EndIf}
FunctionEnd

Function .onInstFailed
  ${If} $Old == "kept"
    !insertmacro Remove "${ENGINE}"
    ClearErrors
    CopyFiles /SILENT "${OLD}\synapse.exe" "$INSTDIR"
    ${If} ${Errors}
      StrCpy $Old "stuck"
    ${Else}
      Rename "${OLD}\engine" "${ENGINE}"
      ${If} ${Errors}
        StrCpy $Old "stuck"
      ${EndIf}
    ${EndIf}
    ${If} $Old == "stuck"
      MessageBox MB_ICONSTOP "The old version could not be put back, because another program is using $INSTDIR. It is complete in ${OLD}. Restart Windows, then start this installer again." /SD IDOK
    ${Else}
      !insertmacro FinishCleanup
    ${EndIf}
  ${ElseIf} $Old == "none"
    !insertmacro Remove "${ENGINE}"
    ${IfNot} ${FileExists} "${ENGINE}"
      Delete "${PROGRAM}"
      Delete "${NOTE}"
    ${EndIf}
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro OneAtATime
  ${If} ${FileExists} "${NOTE}"
    StrCpy $R0 ""
    FileOpen $R1 "${NOTE}" r
    FileRead $R1 $R0
    FileClose $R1
    ${If} $R0 == "${RECOVERY}"
    ${AndIfNot} ${FileExists} "${OLD}\synapse.exe"
      !insertmacro FinishCleanup
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro Remove "${ENGINE}"
  RMDir "$INSTDIR"
!macroend

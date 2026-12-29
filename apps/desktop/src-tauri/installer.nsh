; The engine folder is replaced as a whole, so that no file of another version stays in it.
; The old version waits in synapse.old until the new one is complete. After an interruption
; the next installer finds it there.

!define PROGRAM "$INSTDIR\synapse.exe"
!define ENGINE "$INSTDIR\engine"
!define OLD "$INSTDIR\synapse.old"
!define NOTE "$INSTDIR\unfinished-installation.txt"
!define NOTE_TEXT "The installation of ${PRODUCTNAME} in $INSTDIR was interrupted. Start the installer again."

AllowSkipFiles off
Var Old
Var Listed
Var Noted

!define MUI_WELCOMEPAGE_TEXT "This installs ${PRODUCTNAME} for your Windows account. It needs no administrator rights.$\r$\n$\r$\nPython and llama.cpp are included. Models and the Codex, Claude Code and Antigravity CLIs are not. ${PRODUCTNAME} uses the ones on your PC.$\r$\n$\r$\nClick Next to continue."

; Replacing in place is selected first, because it keeps the old version until the new one is
; complete. The macro comes after the page that asks, so its variables are known there.
!define MUI_CUSTOMFUNCTION_GUIINIT ReplaceInPlace
!macro NSIS_HOOK_PREFINISHPAGE
  !undef MUI_FINISHPAGE_NOAUTOCLOSE
  Function ReplaceInPlace
    ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${If} $R0 != "${VERSION}"
      StrCpy $ReinstallPageCheck 2
    ${EndIf}
  FunctionEnd
!macroend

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

; File names do not prove whose files these are. Windows lists where the program is installed.
; Until it does, the note of an unfinished installation names the folder.
!macro FindOurs
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" "InstallLocation"
  ${If} $R0 == '"$INSTDIR"'
    StrCpy $Listed "yes"
  ${EndIf}
  ${If} ${FileExists} "${NOTE}"
    FileOpen $R1 "${NOTE}" r
    FileReadUTF16LE $R1 $R0
    FileClose $R1
    ${If} $R0 == "${NOTE_TEXT}"
      StrCpy $Noted "yes"
    ${EndIf}
  ${EndIf}
!macroend

!macro Refuse path
  ${If} ${FileExists} "${path}"
    !insertmacro StopInstall "${path} already exists and may belong to something else. Move it away or choose another folder."
  ${EndIf}
!macroend

!macro FinishCleanup
  !insertmacro RemoveOld
  ${If} $Listed == "yes"
  ${AndIfNot} ${FileExists} "${OLD}"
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
  !insertmacro FindOurs
  ${If} $Noted != "yes"
    !insertmacro Refuse "${NOTE}"
    !insertmacro Refuse "${OLD}"
    ${If} $Listed != "yes"
      !insertmacro Refuse "${PROGRAM}"
      !insertmacro Refuse "${ENGINE}"
      !insertmacro Refuse "$INSTDIR\uninstall.exe"
    ${EndIf}
  ${EndIf}
  !insertmacro CheckIfAppIsRunning "${PROGRAM}" "${PRODUCTNAME}"
  ${If} $Noted != "yes"
    ClearErrors
    FileOpen $R1 "${NOTE}" w
    FileWriteUTF16LE /BOM $R1 "${NOTE_TEXT}"
    System::Call 'kernel32::FlushFileBuffers(p R1)'
    FileClose $R1
    ${If} ${Errors}
      !insertmacro StopInstall "Cannot write the installation note in $INSTDIR."
    ${EndIf}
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
  StrCpy $Listed "yes"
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
      ${IfNot} ${FileExists} "$INSTDIR\uninstall.exe"
        Delete "${NOTE}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro OneAtATime
  !insertmacro FindOurs
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $Listed == "yes"
  ${OrIf} $Noted == "yes"
    !insertmacro Remove "${ENGINE}"
  ${EndIf}
  ${If} $Noted == "yes"
    ; An installer that is about to replace this version runs the uninstaller in its folder.
    ; After an interrupted update, the only complete version is then in synapse.old.
    ${If} $EXEDIR != $INSTDIR
    ${OrIfNot} ${FileExists} "${OLD}\synapse.exe"
    ${OrIfNot} ${FileExists} "${OLD}\engine\worker.py"
      !insertmacro RemoveOld
      ${IfNot} ${FileExists} "${OLD}"
        Delete "${NOTE}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  RMDir "$INSTDIR"
!macroend

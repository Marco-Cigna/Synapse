; The engine folder is replaced as a whole, so that no file of another version stays in it.
; The old version waits in synapse.old until the new one is complete. After an interruption
; the next installer finds it there.

!define PROGRAM "$INSTDIR\synapse.exe"
!define ENGINE "$INSTDIR\engine"
!define OLD "$INSTDIR\synapse.old"

; File names such as engine and what Windows lists do not prove whose files these are. The mark
; does, or the note while an installation is unfinished. Later versions look for both names
; and for the text of the note, so none of them may change.
!define MARK "engine\updates-replace-this-folder.txt"
!define MARK_TEXT "The installer of ${PRODUCTNAME} made this folder. Updates replace it and uninstalling deletes it, so keep your own files somewhere else.$\r$\nLeave this file here. It tells the installer that the folder is its own.$\r$\n"
!define NOTE "$INSTDIR\unfinished-installation.txt"
!define NOTE_TEXT "The installation of ${PRODUCTNAME} in $INSTDIR was interrupted. Start the installer again."

AllowSkipFiles off
Var Old
Var Ours
Var Noted
Var Listed

!define MUI_WELCOMEPAGE_TEXT "This installs ${PRODUCTNAME} for your Windows account. It needs no administrator rights.$\r$\n$\r$\nPython and llama.cpp are included. Models and the Codex, Claude Code and Antigravity CLIs are not. ${PRODUCTNAME} uses the ones on your PC.$\r$\n$\r$\nClick Next to continue."
!define MUI_UNCONFIRMPAGE_TEXT_TOP "This removes ${PRODUCTNAME} and keeps your data. If you select the box, everything ${PRODUCTNAME} saved goes too: conversations, project details, settings and worktrees. Your project folders stay, and so does a data folder that you keep elsewhere."

; Replacing in place is selected first, because it keeps the old version until the new one is
; complete. For the same version, the second option uninstalls it. No other installer can
; change what Windows lists while this one is open. The macro comes after the page that asks,
; so its variables are known there.
!define MUI_CUSTOMFUNCTION_GUIINIT OpenSetup
!macro NSIS_HOOK_PREFINISHPAGE
  !undef MUI_FINISHPAGE_NOAUTOCLOSE
  Function OpenSetup
    !insertmacro OneAtATime
    ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
    nsis_tauri_utils::SemverCompare "${VERSION}" $R0
    Pop $R0
    ${If} $R0 <> 0
      StrCpy $ReinstallPageCheck 2
    ${EndIf}
  FunctionEnd
!macroend

; RMDir /r goes through a link and empties the folder behind it. This takes the links out of
; the folder in $R9 first. $R6 says whether one is left.
!macro RemoveLinks un
  Function ${un}RemoveLinks
    System::Call 'kernel32::GetFileAttributesW(w R9) i .R8'
    IntOp $R8 $R8 & 0x400
    ${If} $R8 <> 0
      RMDir $R9
      ${If} ${FileExists} $R9
        StrCpy $R6 "yes"
      ${EndIf}
      Return
    ${EndIf}
    FindFirst $R7 $R8 "$R9\*.*"
    ${DoWhile} $R8 != ""
      ${If} $R8 != "."
      ${AndIf} $R8 != ".."
      ${AndIf} ${FileExists} "$R9\$R8\*.*"
        Push $R7
        Push $R9
        StrCpy $R9 "$R9\$R8"
        Call ${un}RemoveLinks
        Pop $R9
        Pop $R7
      ${EndIf}
      FindNext $R7 $R8
    ${Loop}
    FindClose $R7
  FunctionEnd
!macroend
!insertmacro RemoveLinks ""
!insertmacro RemoveLinks "un."

!macro Remove path
  ; The engine needs a moment to stop after the window has closed.
  StrCpy $R0 0
  ${Do}
    StrCpy $R6 ""
    StrCpy $R9 "${path}"
    !ifdef __UNINSTALL__
      Call un.RemoveLinks
    !else
      Call RemoveLinks
    !endif
    ${If} $R6 == ""
      Delete "${path}"
      RMDir /r "${path}"
    ${EndIf}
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
  SetErrorLevel 2
  Abort "${reason}"
!macroend

!macro OneAtATime
  ; Another account on this PC has its own installation.
  System::Call 'advapi32::GetUserNameW(w .R0, *i ${NSIS_MAX_STRLEN})'
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Global\${BUNDLEID}.setup.$R0") p .R1 ?e'
  Pop $R0
  ${If} $R1 = 0
  ${OrIf} $R0 = 183
    !insertmacro StopInstall "${PRODUCTNAME} is already being installed or removed. Finish that first."
  ${EndIf}
!macroend

; Whether the files in this folder are Synapse's. $Listed is the folder where Windows lists it,
; if it is still there.
!macro FindOurs
  ReadRegStr $Listed SHCTX "${UNINSTKEY}" "InstallLocation"
  StrCpy $Listed $Listed -1 1
  ${If} $Listed != $INSTDIR
  ${AndIfNot} ${FileExists} "$Listed\${MARK}"
    StrCpy $Listed ""
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\${MARK}"
    StrCpy $Ours "yes"
  ${EndIf}
  ${If} ${FileExists} "${NOTE}"
    FileOpen $R1 "${NOTE}" r
    FileReadUTF16LE $R1 $R0
    FileClose $R1
    ${If} $R0 == "${NOTE_TEXT}"
      StrCpy $Ours "yes"
      StrCpy $Noted "yes"
    ${EndIf}
  ${EndIf}
!macroend

; The engine refuses to keep its data in its own folder. This finds what was put there anyway.
!macro KeepData
  System::Call 'dbghelp::SearchTreeForFileW(w "${ENGINE}", w "synapse.sqlite", w .R1) i .R0'
  ${If} $R0 = 1
    !insertmacro StopInstall "This would delete your conversations in $R1. Move them out of ${ENGINE} first."
  ${EndIf}
!macroend

!macro Refuse path
  ${If} ${FileExists} "${path}"
    !insertmacro StopInstall "${path} already exists and may belong to something else. Move it away or choose another folder."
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
  ${If} ${Silent}
    !insertmacro OneAtATime
  ${EndIf}
  !insertmacro FindOurs
  ${If} $Noted != "yes"
    !insertmacro Refuse "${NOTE}"
    !insertmacro Refuse "${OLD}"
  ${EndIf}
  ${If} $Ours != "yes"
    !insertmacro Refuse "${PROGRAM}"
    !insertmacro Refuse "${ENGINE}"
    !insertmacro Refuse "$INSTDIR\uninstall.exe"
  ${EndIf}
  ${If} $Listed != ""
  ${AndIf} $Listed != $INSTDIR
    !insertmacro StopInstall "${PRODUCTNAME} is already installed in $Listed. Install it there, or uninstall it first."
  ${EndIf}
  !insertmacro KeepData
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
  CreateDirectory "${ENGINE}"
  ClearErrors
  FileOpen $R1 "$INSTDIR\${MARK}" w
  FileWrite $R1 "${MARK_TEXT}"
  FileClose $R1
  ${If} ${Errors}
    !insertmacro StopInstall "Cannot write in ${ENGINE}."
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
      ${IfNot} ${FileExists} "$INSTDIR\uninstall.exe"
        Delete "${NOTE}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ; The template made this folder before anything else.
  SetOutPath $TEMP
  RMDir "$INSTDIR"
FunctionEnd

!macro RemoveData path
  !insertmacro Remove "${path}"
  ${If} ${FileExists} "${path}"
    !insertmacro StopInstall "Not everything in ${path} could be deleted. Close programs that use it, then start this again. Or leave the box empty and delete that folder yourself."
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; For "Uninstall it first", the installer runs this in $INSTDIR and still holds the mutex.
  ${If} $EXEDIR != $INSTDIR
    !insertmacro OneAtATime
  ${EndIf}
  !insertmacro FindOurs
  ${If} $Listed != ""
  ${AndIf} $Listed != $INSTDIR
    !insertmacro StopInstall "Nothing was removed. ${PRODUCTNAME} is installed in $Listed, and this is only a copy of it. Delete $INSTDIR yourself if you no longer need it."
  ${EndIf}
  ; A missing engine folder must not keep anyone from uninstalling.
  ${If} $Ours != "yes"
    ${If} $Listed != $INSTDIR
    ${OrIf} ${FileExists} "${ENGINE}"
      !insertmacro StopInstall "Nothing was removed, because the files in $INSTDIR may belong to something else. Delete them yourself if you no longer need them."
    ${EndIf}
  ${EndIf}
  !insertmacro KeepData
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    !insertmacro CheckIfAppIsRunning "${PROGRAM}" "${PRODUCTNAME}"
    !insertmacro RemoveData "$LOCALAPPDATA\${BUNDLEID}"
    !insertmacro RemoveData "$APPDATA\${BUNDLEID}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro Remove "${ENGINE}"
  ${If} $Noted == "yes"
    ; An installer that is about to replace this version runs the uninstaller in its folder.
    ; After an interrupted update, the only complete version is then in synapse.old.
    ${If} $EXEDIR != $INSTDIR
    ${OrIfNot} ${FileExists} "${OLD}\synapse.exe"
    ${OrIfNot} ${FileExists} "${OLD}\engine\worker.py"
      !insertmacro FinishCleanup
    ${EndIf}
  ${EndIf}
  RMDir "$INSTDIR"
!macroend

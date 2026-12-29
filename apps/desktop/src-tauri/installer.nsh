; The engine folder is replaced as a whole, so that no file of another version stays in it.
; The old version waits in synapse.old until the new one is complete. After an interruption
; the next installer finds it there.
; The uninstaller first moves the engine there too. Windows refuses that while a file is open,
; so everything goes or nothing. Only a program that still runs can stay behind. Tauri's
; uninstaller deletes the files one by one and would reach through a link. After the move it
; finds none.

!define PROGRAM "$INSTDIR\synapse.exe"
!define ENGINE "$INSTDIR\engine"
!define OLD "$INSTDIR\synapse.old"
!define UNUSED "${OLD}\unused"

; Windows stops at 260 characters. Every path in the engine has to fit, also in synapse.old.
; package.py checks that it does.
!define FOLDER_LIMIT 90

; File names such as engine and what Windows lists do not prove whose files these are. The first
; line of the mark does, or the note while something is unfinished. Later versions look for
; both, so none of these names and texts may change. $R2 is the folder of the note.
!define MARK "engine\updates-replace-this-folder.txt"
!define MARK_TEXT "The installer of ${PRODUCTNAME} made this folder. Updates replace it and uninstalling deletes it, so keep your own files somewhere else.$\r$\n"
!define MARK_HINT "Leave this file here. It tells the installer that the folder is its own.$\r$\n"
!define NOTE "unfinished-installation.txt"
!define NOTE_TEXT "Installing, updating or removing ${PRODUCTNAME} in $R2 was interrupted. Start the installer or the uninstaller again."
!define IN_USE "A program still uses ${ENGINE}. Close ${PRODUCTNAME}, its tests and every window that shows this folder, then start this again."
!define OLD_STAYS "${OLD} could not be deleted. Close programs that use it or move it away, then start this again."

AllowSkipFiles off
Var Old
Var Ours
Var Listed
Var Link

!define MUI_WELCOMEPAGE_TEXT "This installs ${PRODUCTNAME} for your Windows account. It needs no administrator rights.$\r$\n$\r$\nPython and llama.cpp are included. Models and the Codex, Claude Code and Antigravity CLIs are not. ${PRODUCTNAME} uses the ones on your PC.$\r$\n$\r$\nClick Next to continue."
!define MUI_UNCONFIRMPAGE_TEXT_TOP "This removes ${PRODUCTNAME} and keeps your data. If you select the box, everything ${PRODUCTNAME} saved goes too: conversations, project details, settings and worktrees. Your project folders stay, and so does a data folder outside ${PRODUCTNAME}'s own folders."

; Replacing in place is selected first, because it keeps the old version until the new one is
; complete. For the same version, the second option uninstalls it. No other installer can
; change what Windows lists while this one is open. The macro comes after the page that asks,
; so its variables are known there.
!define MUI_CUSTOMFUNCTION_GUIINIT OpenSetup
!macro NSIS_HOOK_PREFINISHPAGE
  !undef MUI_FINISHPAGE_NOAUTOCLOSE
  Function OpenSetup
    !insertmacro OneAtATime
    !insertmacro HoldLink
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
    !insertmacro Remove "${UNUSED}"
    RMDir "${OLD}"
  ${EndIf}
!macroend

!macro Say text
  ${If} ${Silent}
    !insertmacro WriteErrorToConsole "${text}$\n"
  ${Else}
    MessageBox MB_ICONSTOP "${text}"
  ${EndIf}
!macroend

!macro Stop reason
  !insertmacro Say "${reason}"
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
    !insertmacro Stop "${PRODUCTNAME} is already being installed or removed. Finish that first."
  ${EndIf}
!macroend

; Links and short names lead to the same folder. This puts its own name into $R2.
!macro RealName folder
  System::Call 'kernel32::CreateFileW(w "${folder}", i 0, i 7, p 0, i 3, i 0x02000000, p 0) p .R0'
  System::Call 'kernel32::GetFinalPathNameByHandleW(p R0, w .R2, i ${NSIS_MAX_STRLEN}, i 0) i .R1'
  System::Call 'kernel32::CloseHandle(p R0)'
  ${If} $R1 = 0
    StrCpy $R2 "${folder}"
  ${Else}
    StrCpy $R2 $R2 "" 4
  ${EndIf}
!macroend

; Sets $R0 to 0 if a folder is not a link.
!macro IsLink folder
  System::Call 'kernel32::GetFileAttributesW(w "${folder}") i .R0'
  IntOp $R0 $R0 & 0x400
!macroend

; Someone may have moved the installation and put a link in its place. RMDir takes a link away
; even if the folder behind it is not empty. An open handle keeps it.
!macro HoldLink
  !insertmacro IsLink $INSTDIR
  ${If} $R0 <> 0
    System::Call 'kernel32::CreateFileW(w "$INSTDIR", i 0x80000000, i 3, p 0, i 3, i 0x02200000, p 0) p .R0'
    StrCpy $Link $R0
  ${EndIf}
!macroend

; Sets the variable to "mark" or "note" if the files in the folder are Synapse's.
!macro Proof folder variable
  !insertmacro RealName "${folder}"
  StrCpy ${variable} ""
  StrCpy $R0 ""
  FileOpen $R1 "${folder}\${MARK}" r
  FileRead $R1 $R0
  FileClose $R1
  ${If} $R0 == "${MARK_TEXT}"
    StrCpy ${variable} "mark"
  ${EndIf}
  StrCpy $R0 ""
  FileOpen $R1 "${folder}\${NOTE}" r
  FileReadUTF16LE $R1 $R0
  FileClose $R1
  ${If} $R0 == "${NOTE_TEXT}"
    StrCpy ${variable} "note"
  ${EndIf}
!macroend

; $Ours is the proof for this folder. $Listed is where Windows lists Synapse, if it is there.
!macro FindOurs
  !insertmacro Proof $INSTDIR $Ours
  StrCpy $R4 $R2
  ReadRegStr $Listed SHCTX "${UNINSTKEY}" "InstallLocation"
  StrCpy $Listed $Listed -1 1
  ${If} $Listed != ""
  ${AndIf} $Listed != $INSTDIR
    !insertmacro Proof $Listed $R3
    ${If} $R2 == $R4
      StrCpy $Listed $INSTDIR
    ${ElseIf} $R3 == ""
      StrCpy $Listed ""
    ${EndIf}
  ${EndIf}
!macroend

!macro Refuse path
  ${If} ${FileExists} "${path}"
    !ifdef __UNINSTALL__
      !insertmacro Stop "Nothing was removed, because ${path} may belong to something else. Move it away, then start this again."
    !else
      !insertmacro Stop "${path} already exists and may belong to something else. Move it away or choose another folder."
    !endif
  ${EndIf}
!macroend

; Only a note says that synapse.old is the installer's own. It never puts a link there.
!macro RefuseLeftovers
  !insertmacro IsLink "${OLD}"
  ${If} $Ours != "note"
  ${OrIf} $R0 <> 0
    !insertmacro Refuse "${OLD}"
  ${EndIf}
  ${If} $Ours != "note"
    !insertmacro Refuse "$INSTDIR\${NOTE}"
  ${EndIf}
!macroend

; The engine refuses to keep its data in these folders. This finds what was put there anyway.
!macro KeepData folder
  System::Call 'dbghelp::SearchTreeForFileW(w "${folder}", w "synapse.sqlite", w .R1) i .R0'
  ${If} $R0 = 1
    !insertmacro Stop "This would delete your conversations in $R1. Move them out of ${folder} first."
  ${EndIf}
!macroend

!macro WriteNote
  !insertmacro RealName $INSTDIR
  ClearErrors
  FileOpen $R1 "$INSTDIR\${NOTE}" w
  FileWriteUTF16LE /BOM $R1 "${NOTE_TEXT}"
  System::Call 'kernel32::FlushFileBuffers(p R1)'
  FileClose $R1
!macroend

!macro MoveEngine to
  StrCpy $R0 0
  ${Do}
    Rename "${ENGINE}" "${to}"
    ${IfNot} ${FileExists} "${ENGINE}"
      ${ExitDo}
    ${EndIf}
    Sleep 500
    IntOp $R0 $R0 + 1
  ${LoopUntil} $R0 > 20
!macroend

!macro FinishCleanup
  !insertmacro RemoveOld
  ${IfNot} ${FileExists} "${OLD}"
    Delete "$INSTDIR\${NOTE}"
  ${EndIf}
!macroend

!macro KeepOld
  !insertmacro RemoveOld
  ${If} ${FileExists} "${OLD}"
    !insertmacro Stop "${OLD_STAYS}"
  ${EndIf}
  CreateDirectory "${OLD}"
  ClearErrors
  CopyFiles /SILENT "${PROGRAM}" "${OLD}"
  ${If} ${Errors}
    StrCpy $R1 "The old version could not be copied. Check that the disk has room, then start this again."
  ${Else}
    StrCpy $R1 "${IN_USE}"
    !insertmacro MoveEngine "${OLD}\engine"
    ${IfNot} ${FileExists} "${ENGINE}"
      StrCpy $Old "kept"
    ${EndIf}
  ${EndIf}
  ${If} $Old != "kept"
    !insertmacro FinishCleanup
    !insertmacro Stop $R1
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ${If} ${Silent}
    !insertmacro OneAtATime
  ${EndIf}
  StrLen $R0 $INSTDIR
  ${If} $R0 > ${FOLDER_LIMIT}
    !insertmacro Stop "The path $INSTDIR is too long. Choose a folder with at most ${FOLDER_LIMIT} characters in its path."
  ${EndIf}
  !insertmacro FindOurs
  !insertmacro RefuseLeftovers
  ${If} $Ours == ""
    !insertmacro Refuse "${PROGRAM}"
    !insertmacro Refuse "${ENGINE}"
    !insertmacro Refuse "$INSTDIR\uninstall.exe"
  ${EndIf}
  ${If} $Listed != ""
  ${AndIf} $Listed != $INSTDIR
    !insertmacro Stop "${PRODUCTNAME} is already installed in $Listed. Install it there, or uninstall it first."
  ${EndIf}
  !insertmacro KeepData "${ENGINE}"
  !insertmacro KeepData "${OLD}"
  !insertmacro CheckIfAppIsRunning "${PROGRAM}" "${PRODUCTNAME}"
  ${If} $Ours != "note"
    !insertmacro WriteNote
    ${If} ${Errors}
      Delete "$INSTDIR\${NOTE}"
      !insertmacro Stop "Cannot write the installation note in $INSTDIR."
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
    !insertmacro Stop "Another program is using ${ENGINE}. Close it, then start this again."
  ${EndIf}
  CreateDirectory "${ENGINE}"
  ClearErrors
  FileOpen $R1 "$INSTDIR\${MARK}" w
  FileWrite $R1 "${MARK_TEXT}${MARK_HINT}"
  FileClose $R1
  ${If} ${Errors}
    !insertmacro Stop "Cannot write in ${ENGINE}."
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
        !insertmacro FinishCleanup
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ; The template made this folder before anything else. It never makes a link.
  !insertmacro IsLink $INSTDIR
  ${If} $R0 = 0
    SetOutPath $TEMP
    RMDir "$INSTDIR"
  ${EndIf}
FunctionEnd

!macro RemoveData path
  !insertmacro Remove "${path}"
  ${If} ${FileExists} "${path}"
    StrCpy $R1 "Not everything in ${path} could be deleted. Close programs that use it, then start this again. Or leave the box empty and delete that folder yourself."
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; For "Uninstall it first", the installer runs this in $INSTDIR and still holds the mutex.
  ${If} $EXEDIR != $INSTDIR
    !insertmacro OneAtATime
  ${EndIf}
  !insertmacro HoldLink
  !insertmacro FindOurs
  ${If} $Listed != ""
  ${AndIf} $Listed != $INSTDIR
    !insertmacro Stop "Nothing was removed. ${PRODUCTNAME} is installed in $Listed, and this is only a copy of it. Delete $INSTDIR yourself if you no longer need it."
  ${EndIf}
  ${If} $Ours == ""
    ; A missing engine folder must not keep anyone from uninstalling.
    ${If} $Listed == $INSTDIR
      !insertmacro Refuse "${ENGINE}"
    ${Else}
      !insertmacro Stop "Nothing was removed, because the files in $INSTDIR may belong to something else. Delete them yourself if you no longer need them."
    ${EndIf}
  ${EndIf}
  !insertmacro RefuseLeftovers
  !insertmacro KeepData "${ENGINE}"
  !insertmacro KeepData "${OLD}"
  !insertmacro CheckIfAppIsRunning "${PROGRAM}" "${PRODUCTNAME}"
  ${If} ${FileExists} "${ENGINE}"
    ${If} $Ours != "note"
      !insertmacro WriteNote
    ${EndIf}
    CreateDirectory "${OLD}"
    !insertmacro Remove "${UNUSED}"
    StrCpy $R1 "${OLD_STAYS}"
    ${IfNot} ${FileExists} "${UNUSED}"
      StrCpy $R1 "${IN_USE}"
      !insertmacro MoveEngine "${UNUSED}"
    ${EndIf}
  ${EndIf}
  ${IfNot} ${FileExists} "${ENGINE}"
    StrCpy $R1 ""
    ${If} $DeleteAppDataCheckboxState = 1
    ${AndIf} $UpdateMode <> 1
      !insertmacro RemoveData "$LOCALAPPDATA\${BUNDLEID}"
      !insertmacro RemoveData "$APPDATA\${BUNDLEID}"
    ${EndIf}
  ${EndIf}
  ${If} $R1 != ""
    ; The engine goes back, so the program still works.
    Rename "${UNUSED}" "${ENGINE}"
    ${If} $Ours != "note"
      RMDir "${OLD}"
      ${IfNot} ${FileExists} "${OLD}"
        Delete "$INSTDIR\${NOTE}"
      ${EndIf}
    ${EndIf}
    !insertmacro Stop $R1
  ${EndIf}
  ; This takes the longest. Windows still lists the program, so it can be repeated.
  DetailPrint "Deleting files"
  SetDetailsPrint none
  !insertmacro Remove "${UNUSED}"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; An installer that is about to replace this version runs the uninstaller in its folder.
  ; After an interrupted update, the only complete version is then in synapse.old.
  ${If} $EXEDIR != $INSTDIR
  ${OrIfNot} ${FileExists} "${OLD}\synapse.exe"
  ${OrIfNot} ${FileExists} "${OLD}\engine\worker.py"
    !insertmacro FinishCleanup
    ${If} ${FileExists} "${OLD}"
      !insertmacro Say "${PRODUCTNAME} is removed, but Windows could not delete everything in ${OLD}. Delete that folder yourself."
    ${EndIf}
  ${EndIf}
  ; The folder behind a link goes first, and the link only if that worked.
  System::Call 'kernel32::CloseHandle(p $Link)'
  !insertmacro RealName $INSTDIR
  System::Call 'kernel32::RemoveDirectoryW(w "\\?\$R2") i .R0'
  ${If} $R0 <> 0
    RMDir "$INSTDIR"
  ${EndIf}
  SetDetailsPrint both
!macroend

; The engine folder is replaced as a whole, so that no file of another version stays in it.
; The old one is kept until the new one is complete.

AllowSkipFiles off
Var OldEngine

!macro RemoveFolder folder
  ; The engine needs a moment to stop after the window has closed.
  StrCpy $R0 0
  ${Do}
    RMDir /r "${folder}"
    ${IfNot} ${FileExists} "${folder}\*.*"
      ${ExitDo}
    ${EndIf}
    Sleep 500
    IntOp $R0 $R0 + 1
  ${LoopUntil} $R0 > 20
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
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "${BUNDLEID}.setup") p .R1 ?e'
  Pop $R0
  ${If} $R0 = 183
    !insertmacro StopInstall "${PRODUCTNAME} is already being installed or removed. Wait until that has finished."
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro OneAtATime
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  ${If} ${FileExists} "$INSTDIR\engine\*.*"
    ${IfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro StopInstall "$INSTDIR has an engine folder that is not from ${PRODUCTNAME}. Choose another folder."
    ${EndIf}
    !insertmacro RemoveFolder "$INSTDIR\engine.old"
    StrCpy $R0 0
    ${Do}
      ClearErrors
      Rename "$INSTDIR\engine" "$INSTDIR\engine.old"
      ${IfNot} ${Errors}
        ${ExitDo}
      ${EndIf}
      ${If} $R0 > 20
        !insertmacro StopInstall "${PRODUCTNAME} is still in use. Close it and its running tests, then start this again."
      ${EndIf}
      Sleep 500
      IntOp $R0 $R0 + 1
    ${Loop}
    CopyFiles /SILENT "$INSTDIR\${MAINBINARYNAME}.exe" "$INSTDIR\engine.old"
    StrCpy $OldEngine "kept"
  ${EndIf}
  ; Showing the name of every file takes as long as copying them.
  DetailPrint "Copying files"
  SetDetailsPrint none
!macroend

!macro NSIS_HOOK_POSTINSTALL
  StrCpy $OldEngine "replaced"
  ${If} ${Silent}
    !insertmacro RemoveFolder "$INSTDIR\engine.old"
  ${EndIf}
!macroend

; The new version opens first. Nobody has to wait for the old one to be deleted.
Function .onGUIEnd
  ${If} $OldEngine == "replaced"
    !insertmacro RemoveFolder "$INSTDIR\engine.old"
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro OneAtATime
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro RemoveFolder "$INSTDIR\engine"
  !insertmacro RemoveFolder "$INSTDIR\engine.old"
  RMDir "$INSTDIR"
!macroend

Function .onInstFailed
  ${If} $OldEngine == "kept"
    RMDir /r "$INSTDIR\engine"
    CopyFiles /SILENT "$INSTDIR\engine.old\synapse.exe" "$INSTDIR"
    Delete "$INSTDIR\engine.old\synapse.exe"
    Rename "$INSTDIR\engine.old" "$INSTDIR\engine"
  ${EndIf}
FunctionEnd

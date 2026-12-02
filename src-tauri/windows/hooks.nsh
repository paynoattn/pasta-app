; Windows NSIS installer hooks (#57).
; Removes the per-user "Open at login" registry value on a real uninstall (#47),
; preserving it across in-place upgrades ($UpdateMode = 1) and cancelled uninstalls.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Pasta"
    ClearErrors
  ${EndIf}
!macroend

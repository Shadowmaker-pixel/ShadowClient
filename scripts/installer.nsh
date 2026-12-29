; Der Installer legt sonst eine komplette Kopie von sich in den Benutzerordner. Die braucht nur electron-updater,
; der Launcher hat aber einen eigenen Updater. Räumt auch die Kopie älterer Versionen weg.
!macro customInstall
  ${if} $installMode == "all"
    SetShellVarContext current
  ${endif}
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$LOCALAPPDATA\shadow-client-updater"
  ${if} $installMode == "all"
    SetShellVarContext all
  ${endif}
!macroend

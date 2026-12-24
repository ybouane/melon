; Melon's Windows installer (Inno Setup 6): for the current user, no administrator rights. Built by installer.sh:
;   ISCC /DSource=<program folder> /DVersion=<version> /DArch=arm64|x64compatible [/DName=.. /DId=..] melon.iss
#ifndef Name
  #define Name "Melon"
#endif
#ifndef Id
  #define Id "9C1E5B8E-6D0B-4C53-9D7C-5D1C0F8A7E21"
#endif

[Setup]
AppId={{{#Id}}
AppName={#Name}
AppVersion={#Version}
UninstallDisplayName={#Name}
AppPublisher=The Melon Authors
; The folder is Melon's own (uninstalling removes it whole), so it isn't chosen; /DIR= still works for a silent install.
DefaultDirName={localappdata}\Programs\{#Name}
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
; The self-updater replaces the program folder, so the uninstaller lives outside it.
UninstallFilesDir={localappdata}\{#Name}\Uninstall
UninstallDisplayIcon={app}\chrome.exe
ArchitecturesAllowed={#Arch}
ArchitecturesInstallIn64BitMode={#Arch}
Compression=lzma2/fast
SolidCompression=yes
OutputBaseFilename={#Name}-Setup
WizardStyle=modern

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[InstallDelete]
; Libraries of an earlier install that this one no longer has (earlier releases shipped several hundred).
Type: files; Name: "{app}\*.dll"

[Files]
Source: "{#Source}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
; Not the program folder as the working folder: what Melon starts inherits it, and the self-updater can't rename a
; folder something has as its own.
Name: "{userprograms}\{#Name}"; Filename: "{app}\chrome.exe"; WorkingDir: "{%USERPROFILE}"
Name: "{userdesktop}\{#Name}"; Filename: "{app}\chrome.exe"; WorkingDir: "{%USERPROFILE}"; Tasks: desktopicon

[Run]
; Enters Melon as a browser (ProgIds, http/https and file associations, Default apps) before it is ever asked to be the default.
; A scratch profile folder keeps it apart from a Melon that is running (an update).
Filename: "{app}\chrome.exe"; Parameters: "--melon-register-browser --no-first-run ""--user-data-dir={tmp}\register"""; StatusMsg: "Registering Melon as a browser..."; Flags: runhidden waituntilterminated
Filename: "{app}\chrome.exe"; Description: "{cm:LaunchProgram,{#Name}}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; Melon and its Core, by the folder they run from.
Filename: "powershell.exe"; Parameters: "-NoProfile -Command ""Get-Process chrome,node -ErrorAction SilentlyContinue | Where-Object {{ $_.Path -like '{app}\*' } | Stop-Process -Force; Start-Sleep 2"""; Flags: runhidden; RunOnceId: "StopMelon"

[UninstallDelete]
; Files an update added aren't in the uninstall log. Profiles and data (%APPDATA%\Melon, ...\Melon\User Data) stay.
Type: filesandordirs; Name: "{app}"

[Code]
// "Make Default" registers this copy as a browser for the user; take that back when its folder goes.
procedure RemoveBrowserRegistration;
var
  Names: TArrayOfString;
  I: Integer;
  Key, Command, Suffix: String;
begin
  Key := 'Software\Clients\StartMenuInternet';
  if not RegGetSubkeyNames(HKCU, Key, Names) then
    exit;
  for I := 0 to GetArrayLength(Names) - 1 do
    if RegQueryStringValue(HKCU, Key + '\' + Names[I] + '\shell\open\command', '', Command) and
       (Pos(Lowercase(ExpandConstant('{app}\')), Lowercase(Command)) > 0) then
    begin
      RegDeleteKeyIncludingSubkeys(HKCU, Key + '\' + Names[I]);
      RegDeleteValue(HKCU, 'Software\RegisteredApplications', Names[I]);
      if Pos('.', Names[I]) > 0 then
      begin
        Suffix := Copy(Names[I], Pos('.', Names[I]), Length(Names[I]));
        RegDeleteKeyIncludingSubkeys(HKCU, 'Software\Classes\ChromiumHTM' + Suffix);
        RegDeleteKeyIncludingSubkeys(HKCU, 'Software\Classes\ChromiumPDF' + Suffix);
      end;
    end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    RemoveBrowserRegistration;
end;

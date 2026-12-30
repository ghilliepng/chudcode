; Inno Setup 6 installer script for Chud Code (Windows x64)
; Per-user install under %LOCALAPPDATA%\Programs\Chud Code so resources/ remains user-writable
; without UAC, keeping Chud Code's built-in rolling auto-updater (electron/autoUpdater.ts) working.

#ifndef MyAppVersion
  #define MyAppVersion "2.3.0"
#endif

#ifndef MyAppSourceDir
  #define MyAppSourceDir "..\release\Chud Code"
#endif

#ifndef MyOutputDir
  #define MyOutputDir "..\release"
#endif

#ifndef MyOutputBaseFilename
  #define MyOutputBaseFilename "Chud-Code-v" + MyAppVersion + "-win-x64-Setup"
#endif

#ifndef MyIconPath
  #define MyIconPath "..\build\icon.ico"
#endif

#define MyAppName "Chud Code"
#define MyAppPublisher "Chud Code"
#define MyAppURL "https://github.com/ghilliepng/chudcode"
#define MyAppExeName "Chud Code.exe"

[Setup]
; Stable AppId so upgrades cleanly replace previous installs in place.
AppId={{8F9E7A2C-4D3B-4A1E-9C6F-2B8D5E1A7C40}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}/releases
AppUpdatesURL={#MyAppURL}/releases
; Per-user install (no admin prompt) so resources\app stays writable for the built-in auto-updater.
PrivilegesRequired=lowest
DefaultDirName={localappdata}\Programs\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
AllowNoIcons=yes
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
OutputDir={#MyOutputDir}
OutputBaseFilename={#MyOutputBaseFilename}
SetupIconFile={#MyIconPath}
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
CloseApplicationsFilter={#MyAppExeName}
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[InstallDelete]
; Clear any half-staged or backup auto-update directories from an earlier install before writing the new release.
Type: filesandordirs; Name: "{app}\resources\app.pending"
Type: filesandordirs; Name: "{app}\resources\app.old"
Type: filesandordirs; Name: "{app}\resources\.update-tmp"

[Files]
Source: "{#MyAppSourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[UninstallDelete]
; Remove updater scratch folders left inside the install directory; user data in %APPDATA% is untouched.
Type: filesandordirs; Name: "{app}\resources\app.pending"
Type: filesandordirs; Name: "{app}\resources\app.old"
Type: filesandordirs; Name: "{app}\resources\.update-tmp"

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

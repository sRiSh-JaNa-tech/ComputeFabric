; ComputeFabric Windows Self-Contained Setup Script (Inno Setup 6)
; Builds a single-file Setup .exe bundling Python 3.11, Node.js 22 LTS,
; pre-built CommServer, ComputeFabricNotebook, ComputeAgent, and launcher.

#ifndef MyAppVersion
  #define MyAppVersion "0.2.0"
#endif

#ifndef StageDir
  #define StageDir "..\..\build\windows-stage"
#endif

#ifndef OutputDir
  #define OutputDir "..\..\dist"
#endif

#ifndef OutputBaseName
  #define OutputBaseName "ComputeFabric-Setup-win-x64"
#endif

#define MyAppName "ComputeFabric"
#define MyAppDisplayName "ComputeFabric Notebook"
#define MyAppPublisher "ComputeFabric"
#define MyAppURL "https://computefabric.pages.dev/"
#define MyAppSupportURL "https://github.com/sRiSh-JaNa-tech/ComputeFabric/issues"

[Setup]
AppId={{8F6E1A42-9C3B-4B7E-A9F2-6D4E51C7B0A1}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppSupportURL}
AppUpdatesURL=https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases
DefaultDirName={autopf}\ComputeFabric
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
LicenseFile=..\..\LICENSE
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseName}
SetupIconFile=..\..\ComputeFabricNotebook\static\images\favicon.ico
UninstallDisplayIcon={app}\app\ComputeFabricNotebook\static\images\favicon.ico
UninstallDisplayName={#MyAppName} {#MyAppVersion}
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Compression=lzma2/ultra64
SolidCompression=yes
LZMAUseSeparateProcess=yes
WizardStyle=modern
ChangesEnvironment=yes
CloseApplications=yes
RestartApplications=no
MinVersion=10.0

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &Desktop shortcut for ComputeFabric Notebook"; GroupDescription: "Additional shortcuts:"
Name: "addtopath"; Description: "Add &computefabric and cf-cloud-worker CLI commands to PATH"; GroupDescription: "Command-line integration:"

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppDisplayName}"; Filename: "{app}\runtime\python\pythonw.exe"; Parameters: "-m computefabric_app start"; WorkingDir: "{app}\app"; IconFilename: "{app}\app\ComputeFabricNotebook\static\images\favicon.ico"; Comment: "Launch ComputeFabric Notebook in your browser"
Name: "{group}\{#MyAppDisplayName} (LAN Cluster Mode)"; Filename: "{app}\runtime\python\pythonw.exe"; Parameters: "-m computefabric_app start --lan"; WorkingDir: "{app}\app"; IconFilename: "{app}\app\ComputeFabricNotebook\static\images\favicon.ico"; Comment: "Launch ComputeFabric Notebook with LAN worker discovery enabled"
Name: "{group}\Stop ComputeFabric Server"; Filename: "{app}\runtime\python\pythonw.exe"; Parameters: "-m computefabric_app stop"; WorkingDir: "{app}\app"; IconFilename: "{app}\app\ComputeFabricNotebook\static\images\favicon.ico"; Comment: "Stop the running ComputeFabric background server"
Name: "{group}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppDisplayName}"; Filename: "{app}\runtime\python\pythonw.exe"; Parameters: "-m computefabric_app start"; WorkingDir: "{app}\app"; IconFilename: "{app}\app\ComputeFabricNotebook\static\images\favicon.ico"; Comment: "Launch ComputeFabric Notebook"; Tasks: desktopicon

[Run]
Filename: "{app}\runtime\python\pythonw.exe"; Parameters: "-m computefabric_app start"; WorkingDir: "{app}\app"; Description: "Launch {#MyAppDisplayName}"; Flags: nowait postinstall skipifsilent

[Code]
const
  EnvKeyUser = 'Environment';
  EnvKeySystem = 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment';

procedure StopRunningComputeFabric(InstallDir: String);
var
  PythonW: String;
  AppDir: String;
  ResultCode: Integer;
begin
  PythonW := AddBackslash(InstallDir) + 'runtime\python\pythonw.exe';
  AppDir := AddBackslash(InstallDir) + 'app';
  if FileExists(PythonW) then
  begin
    Exec(PythonW, '-m computefabric_app stop', AppDir, SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Sleep(500);
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningComputeFabric(ExpandConstant('{app}'));
  Result := '';
end;

function InitializeUninstall(): Boolean;
begin
  StopRunningComputeFabric(ExpandConstant('{app}'));
  Result := True;
end;

function GetEnvRootKey(): Integer;
begin
  if IsAdminInstallMode then
    Result := HKEY_LOCAL_MACHINE
  else
    Result := HKEY_CURRENT_USER;
end;

function GetEnvSubKey(): String;
begin
  if IsAdminInstallMode then
    Result := EnvKeySystem
  else
    Result := EnvKeyUser;
end;

procedure AddDirToPath(DirToAdd: String);
var
  RootKey: Integer;
  SubKey, Paths, NormalizedPaths, NormalizedDir: String;
begin
  RootKey := GetEnvRootKey();
  SubKey := GetEnvSubKey();
  if not RegQueryStringValue(RootKey, SubKey, 'Path', Paths) then
    Paths := '';

  NormalizedPaths := ';' + Uppercase(Paths) + ';';
  NormalizedDir := ';' + Uppercase(DirToAdd) + ';';
  if Pos(NormalizedDir, NormalizedPaths) > 0 then
    Exit;

  if (Length(Paths) > 0) and (Paths[Length(Paths)] <> ';') then
    Paths := Paths + ';';
  Paths := Paths + DirToAdd;

  RegWriteExpandStringValue(RootKey, SubKey, 'Path', Paths);
end;

procedure RemoveDirFromPath(DirToRemove: String);
var
  RootKey: Integer;
  SubKey, Paths, Target, NewPaths, Part: String;
  SemiPos: Integer;
begin
  RootKey := GetEnvRootKey();
  SubKey := GetEnvSubKey();
  if not RegQueryStringValue(RootKey, SubKey, 'Path', Paths) then
    Exit;

  Target := Uppercase(RemoveBackslashUnlessRoot(DirToRemove));
  NewPaths := '';
  while Length(Paths) > 0 do
  begin
    SemiPos := Pos(';', Paths);
    if SemiPos > 0 then
    begin
      Part := Copy(Paths, 1, SemiPos - 1);
      Delete(Paths, 1, SemiPos);
    end
    else
    begin
      Part := Paths;
      Paths := '';
    end;

    if (Trim(Part) <> '') and (Uppercase(RemoveBackslashUnlessRoot(Trim(Part))) <> Target) then
    begin
      if NewPaths <> '' then
        NewPaths := NewPaths + ';';
      NewPaths := NewPaths + Part;
    end;
  end;

  RegWriteExpandStringValue(RootKey, SubKey, 'Path', NewPaths);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('addtopath') then
    AddDirToPath(ExpandConstant('{app}\bin'));
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
    RemoveDirFromPath(ExpandConstant('{app}\bin'));
end;

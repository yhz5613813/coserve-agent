; CoServe AI offline installer (Inno Setup 7). One setup exe carries the desktop app and every runtime; installing needs no network.
; Public offline installer. Keep the legacy installation IDs for upgrades.
; The wizard is a single page in the CoServe AI installer layout: brand, install button, optional install location, progress, launch.
#ifndef AppVersion
  #error Pass /DAppVersion=<version>
#endif
#ifndef Payload
  #error Pass /DPayload=<payload directory>
#endif
#ifndef OldExeHash
  #define OldExeHash "7769868fbd30b2c226c7cd46cd599e256af3f2ce19fde50cd3d71411c35b3389"
#endif
#ifndef PreviousExeHash
  #define PreviousExeHash "d17d3795ead442fad6e2fc34a5c419b989817fe92a7edfa27401f8bede33375b"
#endif
#ifndef NewExeHash
  #define NewExeHash "c5623757f2a4f84d630c1f70c3fadf090778609068e58f208d1c6c5e8b5c9bee"
#endif
#define AppName "CoServe AI"
#define AppExe "CoServe AI.exe"

[Setup]
AppId={code:Identity}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Coserve
; Python, CUDA and gmsh need a short ASCII path without spaces, so the default avoids Program Files and the user profile.
; An upgrade installs into the existing folder, on any drive (C:\CoserveCAD for installs made under the old name), where app\data holds its
; sessions, keys and settings; DefaultDir reads it from the uninstall entry of either install mode and falls back to {sd}\CoServeAI.
DefaultDirName={code:DefaultDir}
UsePreviousAppDir=no
UsePreviousLanguage=no
UsePreviousGroup=no
UsePreviousSetupType=no
UsePreviousTasks=no
UsePreviousUserInfo=no
UsePreviousPrivileges=no
DisableWelcomePage=yes
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline
Uninstallable=not PortableInstall
CreateUninstallRegKey=not PortableInstall
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
Compression=lzma2/max
SolidCompression=yes
LZMANumBlockThreads=3
OutputBaseFilename=CoServe-AI-{#AppVersion}-win-x64-offline-unsigned
SetupIconFile=coserve-ai.ico
ChangesAssociations=no
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\app\{#AppExe}
WizardStyle=modern light windows11 hidebevels
WizardBackColor=#ffffff
CloseApplications=no
AllowCancelDuringInstall=no
RestartApplications=no

[Languages]
Name: "chs"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Types]
Name: "full"; Description: "完整安装"
Name: "custom"; Description: "自定义安装"; Flags: iscustom

[Components]
Name: "main"; Description: "CoServe AI 应用、CadFlow 内核、参数化编辑器、结构仿真（CalculiX）"; Types: full custom; Flags: fixed
Name: "thermal"; Description: "热仿真（ThermoForge 与 CUDA 运行库；没有 NVIDIA 显卡时使用 CPU）"; Types: full

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"

[Dirs]
; The app keeps sessions, settings and its project-folder choice under app\, so the signed-in user must be able to write the install directory.
Name: "{app}"; Permissions: users-modify; Check: IsAdminInstallMode
Name: "{app}"; Check: not IsAdminInstallMode

[InstallDelete]
; Upgrades replace the program trees wholesale. User state is never listed here: app\data (sessions, API keys, settings,
; runtime choices) and app\coserve-projects (the project-folder choice) survive, and the payload carries neither.
Type: filesandordirs; Name: "{app}\app\resources"
Type: filesandordirs; Name: "{app}\app\locales"
Type: filesandordirs; Name: "{app}\runtime\python"; Check: ReplaceRuntime('python')
Type: filesandordirs; Name: "{app}\runtime\calculix"; Check: ReplaceRuntime('calculix')
Type: filesandordirs; Name: "{app}\runtime\mingit"; Check: ReplaceRuntime('mingit')
Type: filesandordirs; Name: "{app}\runtime\thermal"; Check: ReplaceRuntime('thermal')

[Files]
Source: "icon-windows.png"; Flags: dontcopy
Source: "button-install.png"; Flags: dontcopy
Source: "button-finish.png"; Flags: dontcopy
Source: "{#Payload}\app\*"; DestDir: "{app}\app"; Components: main; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Payload}\runtime\python\*"; DestDir: "{app}\runtime\python"; Components: main; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('python')
Source: "{#Payload}\runtime\calculix\*"; DestDir: "{app}\runtime\calculix"; Components: main; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('calculix')
Source: "{#Payload}\runtime\mingit\*"; DestDir: "{app}\runtime\mingit"; Components: main; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('mingit')
Source: "{#Payload}\runtime\thermal\*"; DestDir: "{app}\runtime\thermal"; Components: thermal; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('thermal')
Source: "{#Payload}\vc_redist.x64.exe"; DestDir: "{tmp}"; Flags: solidbreak deleteafterinstall; Check: not PortableInstall and IsAdminInstallMode and VCRuntimeMissing

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\app\{#AppExe}"; WorkingDir: "{app}\app"; Check: FreshShortcut
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\app\{#AppExe}"; WorkingDir: "{app}\app"; Tasks: desktopicon; Check: FreshShortcut

[UninstallDelete]
; Python caches, runtime state and the project-folder choice written after installation.
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\app\resources"
Type: files; Name: "{app}\app\coserve-projects"

[Code]
const
  // Layout in 96-DPI logical pixels of a 600 x 560 client area.
  PageWidth = 600;
  PageHeight = 560;
  TextColor = $15110F;
  MutedColor = $6B665F;
  ErrorColor = $2626DC;
  UninstallBase = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\';
  StandardId = '{6F1C2A9E-3B7D-4E2A-9C41-8D5B0E7A1F32}';
  InternalId = '{908F892C-93B5-4817-9B3E-2BF72EB0B413}';

type
  TRuntimeComponent = record
    Name, NewStamp: String;
    Keep: Boolean;
  end;

var
  SetupFailure: String;
  Brand: TBitmapImage;
  Surface: TPanel;
  BrandTitle: TNewStaticText;
  InstallButton, FinishButton: TBitmapButton;
  ChangeLink, StatusText: TNewStaticText;
  DirInput: TNewEdit;
  DirBrowse: TNewButton;
  Progress: TNewProgressBar;
  LaunchCheck: TNewCheckBox;
  HomePage: TWizardPage;
  NextLeft, CancelLeft: Integer;
  PreviousVersion, TargetId: String;
  Runtimes: array[0..3] of TRuntimeComponent;

function CompleteApp(Dir: String): Boolean;
begin
  Dir := AddBackslash(Dir);
  Result := FileExists(Dir + 'app\{#AppExe}') and FileExists(Dir + 'app\resources\app.asar')
    and FileExists(Dir + 'app\resources\castudio\server\index.ts')
    and FileExists(Dir + 'runtime\python\python.exe');
end;

function RegisteredPath(Root: Integer; Id: String): String;
var
  P: String;
begin
  Result := '';
  if RegQueryStringValue(Root, UninstallBase + Id + '_is1', 'Inno Setup: App Path', P) then
    Result := RemoveBackslashUnlessRoot(P);
end;

function Matches(Root: Integer; Id, Dir: String): Boolean;
begin
  Result := (Dir <> '') and (CompareText(RegisteredPath(Root, Id), RemoveBackslashUnlessRoot(Dir)) = 0);
end;

function HasApp(Dir: String): Boolean;
var
  Marker: AnsiString;
  Digest, Base: String;
begin
  Result := CompleteApp(Dir);
  if Result or (Dir = '') then Exit;
  Base := AddBackslash(Dir) + 'app\';
  if not FileExists(Base + '{#AppExe}') or not LoadStringFromFile(Base + 'coserve-portable', Marker)
    or (Trim(String(Marker)) <> 'CoServe AI portable data directory') then Exit;
  Result := Matches(HKCU, StandardId, Dir) or Matches(HKLM, StandardId, Dir)
    or Matches(HKCU, InternalId, Dir) or Matches(HKLM, InternalId, Dir);
  if Result then Exit;
  // Without registration or intact resources, accept only the shipped CoServe executables.
  try
    Digest := GetSHA256OfFile(Base + '{#AppExe}');
    Result := (CompareText(Digest, '{#OldExeHash}') = 0) or (CompareText(Digest, 'b4ac5123bc0705d802afc7395867cd8fd2ac88efd319ec9fea4d37880170767c') = 0) or (CompareText(Digest, '{#PreviousExeHash}') = 0) or (CompareText(Digest, '55444a04aabccc6ed8ee0ba7075cfbb11315b8eeb69f5130cde3831875165869') = 0) or (CompareText(Digest, '8382eaf351faecac34af93458dc3b7f08f6fdd8c9281168c08a2ff3fa5c2252d') = 0) or (CompareText(Digest, '{#NewExeHash}') = 0);
  except
    Result := False;
  end;
end;

function IdFor(Dir: String): String;
begin
  Result := StandardId;
  if Matches(HKCU, StandardId, Dir) or Matches(HKLM, StandardId, Dir) then Exit;
  if Matches(HKCU, InternalId, Dir) or Matches(HKLM, InternalId, Dir) then Result := InternalId;
end;

function Identity(Param: String): String;
begin
  Result := TargetId;
  if (Result = '') and Assigned(WizardForm) then Result := IdFor(WizardDirValue);
end;

function RegisteredVersion(Root: Integer; Dir: String): String;
var
  Id: String;
begin
  Result := '';
  Id := IdFor(Dir);
  if Matches(Root, Id, Dir) then
    RegQueryStringValue(Root, UninstallBase + Id + '_is1', 'DisplayVersion', Result);
end;

// The version installed in `Dir`: '' when the folder holds no app; else the version registered for it (a per-user install registers under HKCU,
// an all-users install under HKLM), else the version stamped on the program, for a folder picked by hand whose registration is gone.
function InstalledVersion(Dir: String): String;
var
  Numbers: String;
begin
  Result := '';
  if not HasApp(Dir) then Exit;
  Result := RegisteredVersion(HKCU, Dir);
  if Result = '' then Result := RegisteredVersion(HKLM, Dir);
  if Result = '' then begin
    if GetVersionNumbersString(AddBackslash(Dir) + 'app\{#AppExe}', Numbers) then begin
      if Copy(Numbers, Length(Numbers) - 1, 2) = '.0' then Delete(Numbers, Length(Numbers) - 1, 2);
      Result := Numbers;
    end else
      Result := '旧版本';
  end;
end;

// The install folder an uninstall entry of either install mode records, when the app is still there; '' otherwise.
function KnownDir(Root: Integer; Id: String): String;
begin
  Result := RegisteredPath(Root, Id);
  if (Result <> '') and not HasApp(Result) then Result := '';
end;

function ExistingDir: String;
begin
  Result := KnownDir(HKCU, StandardId);
  if Result = '' then Result := KnownDir(HKLM, StandardId);
  if Result = '' then Result := KnownDir(HKCU, InternalId);
  if Result = '' then Result := KnownDir(HKLM, InternalId);
end;

// DefaultDirName: the existing install, wherever it is, else the short ASCII folder on the system drive.
function DefaultDir(Param: String): String;
begin
  Result := RemoveBackslashUnlessRoot(ExistingDir);
  if Result = '' then Result := ExpandConstant('{sd}\CoServeAI');
end;

// A per-user install adds no shortcut beside an all-users one of the same name, which it has no right to remove.
function NoSharedShortcut(Folder: String): Boolean;
begin
  Result := IsAdminInstallMode or not FileExists(ExpandConstant(Folder) + '\{#AppName}.lnk');
end;

function InstallSucceeded: Boolean;
begin
  Result := SetupFailure = '';
end;

function RuntimeStampPath(Name: String): String;
begin
  Result := ExpandConstant('{app}\runtime\') + Name + '\.coserve-runtime.sha256';
end;

function ReplaceRuntime(Name: String): Boolean;
var
  I: Integer;
begin
  Result := True;
  for I := 0 to 3 do
    if Runtimes[I].Name = Name then begin
      Result := not Runtimes[I].Keep;
      Exit;
    end;
end;

procedure PlanRuntime(I: Integer; Name, Expected: String; Selected, Upgrading: Boolean);
var
  Stamp: AnsiString;
begin
  Runtimes[I].Name := Name;
  Runtimes[I].NewStamp := '';
  Runtimes[I].Keep := Selected and Upgrading and LoadStringFromFile(RuntimeStampPath(Name), Stamp) and (Stamp = Expected);
  if Name = 'python' then Runtimes[I].Keep := Runtimes[I].Keep and FileExists(ExpandConstant('{app}\runtime\python\python.exe'));
  if not Selected then Log('Runtime remove: ' + Name)
  else if Runtimes[I].Keep then
    Log('Runtime skip: ' + Name)
  else begin
    Runtimes[I].NewStamp := Expected;
    Log('Runtime install: ' + Name);
  end;
end;

// Python, gmsh and CUDA reject non-ASCII paths on some Windows code pages.
function AsciiPath(Dir: String): Boolean;
var
  I: Integer;
begin
  Result := Length(Dir) > 3;
  for I := 1 to Length(Dir) do
    if (Ord(Dir[I]) > 127) or (Dir[I] = ' ') then Result := False;
end;

// Returns '' when the install directory is usable, otherwise the reason shown to the user.
function DirError(Dir: String): String;
begin
  Result := '';
  if not (AsciiPath(Dir) and (Length(Dir) <= 40) and (Pos(':\', Dir) = 2)) then
    Result := '安装位置须为本地磁盘上的英文路径，不含空格、不是磁盘根目录，且不超过 40 个字符，例如 C:\CoServeAI 或 D:\CoServeAI。';
end;

// The WQL LIKE pattern for every path under Dir. `ItemIndex` walks the result set again on each call, so the query has to return
// the few processes of the app and not the whole process list; the wildcard characters of the pattern are escaped to match themselves.
function PathsUnder(Dir: String): String;
begin
  Result := AddBackslash(Dir);
  StringChangeEx(Result, '\', '\\', True);
  StringChangeEx(Result, '''', '\''', True);
  StringChangeEx(Result, '[', '[[]', True);
  StringChangeEx(Result, '%', '[%]', True);
  StringChangeEx(Result, '_', '[_]', True);
  Result := Result + '%';
end;

function AppProcesses(Dir: String): Integer;
var
  Locator, Service, Items, Item: Variant;
  Prefix, Path: String;
  I: Integer;
begin
  Result := 0;
  Prefix := Lowercase(AddBackslash(Dir));
  Log('Looking for processes under ' + Dir);
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Service := Locator.ConnectServer('.', 'root\CIMV2');
    Items := Service.ExecQuery('SELECT ExecutablePath FROM Win32_Process WHERE ExecutablePath LIKE ''' + PathsUnder(Dir) + '''');
    for I := 0 to Items.Count - 1 do begin
      Item := Items.ItemIndex(I);
      Path := Item.ExecutablePath;
      if Pos(Prefix, Lowercase(Path)) = 1 then begin
        Result := Result + 1;
      end;
    end;
  except
    Result := -1;
    Log('Cannot list running processes: ' + GetExceptionMessage);
  end;
  Log('Processes under ' + Dir + ': ' + IntToStr(Result));
end;


function SwitchGiven(Name: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), Name) = 0 then Result := True;
end;

function PortableInstall: Boolean;
begin
  Result := SwitchGiven('/PORTABLE');
end;

function FreshShortcut: Boolean;
begin
  Result := not PortableInstall and (PreviousVersion = '');
end;

// A dynamic AppId cannot use Inno's UsePreviousPrivileges. Select the same
// directory as the wizard, then let Inno handle UAC in the restarted setup.
function OpenSetup(Window: Integer; Verb, FileName, Parameters, Directory: String; Show: Integer): Integer;
  external 'ShellExecuteW@shell32.dll stdcall';

function InitializeSetup: Boolean;
var
  Dir, Args: String;
  Code: Integer;
begin
  Result := True;
  if IsAdminInstallMode or PortableInstall or WizardSilent or
     SwitchGiven('/CURRENTUSER') or SwitchGiven('/ALLUSERS') then Exit;
  Dir := RemoveBackslashUnlessRoot(ExpandConstant('{param:DIR|}'));
  if Dir = '' then Dir := DefaultDir('');
  if (DirError(Dir) <> '') or (Pos('"', Dir) <> 0) or
     (CompareText(ExpandFileName(Dir), Dir) <> 0) then Exit;
  if not Matches(HKLM, IdFor(Dir), Dir) or not HasApp(Dir) then Exit;

  // Request Inno's own /ALLUSERS flow, including its UAC consent and original
  // user tracking. Pass only the validated machine path, never arbitrary flags.
  Result := False;
  Args := '/ALLUSERS /DIR="' + Dir + '"';
  if SwitchGiven('/NOCLOSEAPPLICATIONS') then Args := Args + ' /NOCLOSEAPPLICATIONS';
  Log('Restarting for registered machine installation: ' + Dir);
  Code := OpenSetup(0, 'open', ExpandConstant('{srcexe}'), Args, ExpandConstant('{src}'), SW_SHOWNORMAL);
  if Code <= 32 then
    MsgBox('无法启动升级程序，请重新打开安装包。' + #13#10 + SysErrorMessage(Code), mbError, MB_OK);
end;

function ReadAttributes(Path: String): Integer;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function IsLink(Path: String): Boolean;
var
  Attr: Integer;
begin
  Attr := ReadAttributes(Path);
  Result := (Attr <> -1) and ((Attr and $400) <> 0);
end;

function ExclusiveOpen(Path: String; Access, Share, Security, Disposition, Flags, Template: Integer): Integer;
  external 'CreateFileW@kernel32.dll stdcall';
function ReleaseHandle(Handle: Integer): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';

function Available(Path: String): Boolean;
var
  Handle: Integer;
begin
  // Mapped images can allow GENERIC_READ alone. Request write access too,
  // with no sharing and OPEN_EXISTING. Never create, truncate or write.
  Handle := ExclusiveOpen(Path, $C0000000, 0, 0, 3, 0, 0);
  if Handle = -1 then Result := DLLGetLastError = 2
  else Result := ReleaseHandle(Handle);
end;

function LocationError(Dir: String): String;
var
  Id, P, Base: String;
  R: TFindRec;

begin
  Result := DirError(Dir);
  if Result <> '' then Exit;
  if CompareText(RemoveBackslashUnlessRoot(ExpandFileName(Dir)), Dir) <> 0 then begin
    Result := '请使用完整的本地安装路径。';
    Exit;
  end;
  Base := AddBackslash(Dir);
  P := Dir;
  while Length(P) > 3 do begin
    if IsLink(P) then begin Result := '请勿使用链接或联接目录。'; Exit; end;
    P := ExtractFileDir(P);
  end;
  if IsLink(Base+'app') or IsLink(Base+'app\resources') or IsLink(Base+'app\locales') or
    IsLink(Base+'runtime') or IsLink(Base+'runtime\python') or IsLink(Base+'runtime\mingit') or
    IsLink(Base+'runtime\calculix') or IsLink(Base+'runtime\thermal') then begin
    Result := '程序或运行时目录指向其他位置，无法安全升级。'; Exit;
  end;
  if DirExists(Dir) and not HasApp(Dir) and FindFirst(Base+'*', R) then begin
    try
      repeat
        if (R.Name <> '.') and (R.Name <> '..') then begin
          Result := '请选择空目录或完整的 CoServe AI 安装目录。'; Exit;
        end;
      until not FindNext(R);
    finally
      FindClose(R);
    end;
  end;
  Id := IdFor(Dir);
  Log('Target identity: ' + Id);
  if not PortableInstall then begin
    if Matches(HKLM, Id, Dir) and not IsAdminInstallMode then begin
      Result := '此目录已为所有用户安装。请双击安装包并允许管理员授权，或在部署时使用 /ALLUSERS。'; Exit;
    end;
    if Matches(HKCU, Id, Dir) and IsAdminInstallMode and not Matches(HKLM, Id, Dir) then begin
      Result := '请使用当前用户模式升级此目录。'; Exit;
    end;
    P := KnownDir(HKCU, Id);
    if IsAdminInstallMode then P := KnownDir(HKLM, Id);
    if (P <> '') and (CompareText(P, Dir) <> 0) then begin
      Result := '请使用已注册的安装目录：' + P; Exit;
    end;
  end;
end;

function SessionIdFor(PID: Integer; var Session: Integer): Boolean;
  external 'ProcessIdToSessionId@kernel32.dll stdcall';
function SetupPID: Integer;
  external 'GetCurrentProcessId@kernel32.dll stdcall';

// Only the desktop executable and its own bundled descendants in this session.
// A separate process in the same directory can block the upgrade but cannot be ended.
function DesktopProcesses(Dir: String; Stop: Boolean): Integer;
var
  Service, Items, Item, Live: Variant;
  Base, Path, Pids: String;
  I, Session, Count, Prev: Integer;
begin
  Result := -1;
  if not SessionIdFor(SetupPID, Session) then Exit;
  Base := Lowercase(AddBackslash(Dir));
  try
    Service := CreateOleObject('WbemScripting.SWbemLocator');
    Service := Service.ConnectServer('.', 'root\CIMV2');
    Items := Service.ExecQuery('SELECT ProcessId,ParentProcessId,ExecutablePath,CreationDate FROM Win32_Process WHERE SessionId = ' +
      IntToStr(Session) + ' AND ExecutablePath LIKE ''' + PathsUnder(Dir) + '''');
    Pids := ',';
    Count := 0;
    repeat
      Prev := Count;
      for I := 0 to Items.Count - 1 do begin
        Item := Items.ItemIndex(I);
        Path := Lowercase(Item.ExecutablePath);
        if (Pos(',' + IntToStr(Item.ProcessId) + ',', Pids) = 0) and
          ((Path = Base + Lowercase('app\{#AppExe}')) or
          (((Pos(Base+'app\resources\', Path) = 1) or (Pos(Base+'runtime\', Path) = 1)) and
           (Pos(',' + IntToStr(Item.ParentProcessId) + ',', Pids) > 0))) then begin
          Pids := Pids + IntToStr(Item.ProcessId) + ',';
          Count := Count + 1;
        end;
      end;
    until Count = Prev;
    if Stop then begin
      for I := 0 to Items.Count - 1 do begin
        Item := Items.ItemIndex(I);
        if Pos(',' + IntToStr(Item.ProcessId) + ',', Pids) > 0 then begin
          try
            Live := Service.Get('Win32_Process.Handle="' + IntToStr(Item.ProcessId) + '"');
            if (Live.CreationDate = Item.CreationDate) and (Live.ExecutablePath = Item.ExecutablePath) then
              Live.Terminate();
          except
            Log('Recheck after process exit: ' + GetExceptionMessage);
          end;
        end;
      end;
    end;
    Result := Count;
  except
    Log('Desktop process check failed: ' + GetExceptionMessage);
  end;
end;

function TargetError(Dir: String): String;
var
  Busy: Integer;
  Base: String;
begin
  Result := LocationError(Dir);
  if (Result <> '') or not HasApp(Dir) then Exit;
  Base := AddBackslash(Dir);
  Busy := AppProcesses(Dir);
  if Busy < 0 then Result := '无法确认应用是否已退出，请检查系统进程查询服务。'
  else if Busy > 0 then Result := '安装目录中仍有程序运行。请退出相关程序后重试。'
  else if not Available(Base+'app\{#AppExe}') then
    Result := '无法替换 CoServe AI.exe，请检查文件占用和写入权限后重试。'
  else if DirExists(Base+'runtime\python') and not Available(Base+'runtime\python\python.exe') then
    Result := '无法替换 python.exe，请检查文件占用和写入权限后重试。';
end;

function ConfirmClose: Boolean;
begin
  Result := TaskDialogMsgBox('{#AppName} 正在运行',
    '安装前需要关闭应用。进行中的对话和计算会中断，未保存的修改会丢失。' + #13#10#13#10 +
    '请确认工作已保存。已保存的会话、API 密钥和设置会保留。',
    mbConfirmation, MB_YESNO, ['已保存，自动关闭并安装', '返回，我先去保存'], 0) = IDYES;
end;

function InteractiveCheck(Dir: String): String;
var
  Pass: Integer;
begin
  Result := LocationError(Dir);
  if Result <> '' then Exit;
  if not WizardSilent and not SwitchGiven('/NOCLOSEAPPLICATIONS') and HasApp(Dir) and
     (DesktopProcesses(Dir, False) > 0) then begin
    if not ConfirmClose then begin
      Result := '请保存工作后再点“立即安装”。';
      Exit;
    end;
    if LocationError(Dir) <> '' then begin
      Result := '安装目录发生变化，请重新检查。';
      Exit;
    end;
    DesktopProcesses(Dir, True);
    for Pass := 1 to 20 do begin
      Sleep(350);
      Result := TargetError(Dir);
      if Result = '' then Exit;
    end;
  end else Result := TargetError(Dir);
end;

procedure Place(Control: TControl; X, Y, W, H: Integer);
begin
  Control.SetBounds(ScaleX(X), ScaleY(Y), ScaleX(W), ScaleY(H));
end;

function MakeText(Caption: String; Y, Size: Integer; Color: TColor): TNewStaticText;
begin
  Result := TNewStaticText.Create(WizardForm);
  Result.Parent := Surface;
  Result.AutoSize := False;
  Result.WordWrap := True;
  Result.Alignment := taCenter;
  Result.Caption := Caption;
  Result.Font.Name := 'Microsoft YaHei UI';
  Result.Font.Size := Size;
  Result.Font.Color := Color;
  Place(Result, 48, Y, PageWidth - 96, 44);
end;

function ImageButton(FileName, Caption: String; Y: Integer): TBitmapButton;
begin
  ExtractTemporaryFile(FileName);
  Result := TBitmapButton.Create(WizardForm);
  Result.Parent := Surface;
  Result.Caption := Caption;
  Result.BackColor := clWhite;
  Result.Stretch := True;
  Result.PngImage.LoadFromFile(ExpandConstant('{tmp}\') + FileName);
  Result.Cursor := crHand;
  Place(Result, (PageWidth - 120) div 2, Y, 120, 44);
end;

procedure SetStatus(Message: String; Color: TColor);
begin
  StatusText.Font.Color := Color;
  StatusText.Caption := Message;
end;

function UpgradeText(Dir: String): String;
begin
  if PreviousVersion = '{#AppVersion}' then
    Result := '重新安装 ' + Dir + ' 中的 {#AppName} {#AppVersion}'
  else
    Result := '将 ' + Dir + ' 中的 ' + PreviousVersion + ' 升级到 {#AppVersion}';
end;

// The location box is checked as it changes: a folder that already holds the app is upgraded in place and keeps its data.
procedure DirTyped(Sender: TObject);
var
  Dir: String;
begin
  Dir := RemoveBackslashUnlessRoot(Trim(DirInput.Text));
  PreviousVersion := InstalledVersion(Dir);
  if PreviousVersion = '' then begin
    WizardForm.Caption := '安装 {#AppName}';
    SetStatus('', MutedColor);
  end else begin
    if PreviousVersion = '{#AppVersion}' then WizardForm.Caption := '重新安装 {#AppName}' else WizardForm.Caption := '升级 {#AppName}';
    SetStatus('检测到已安装的版本：' + UpgradeText(Dir) + '，对话会话、API 密钥、设置和项目文件夹会保留。', MutedColor);
  end;
end;

procedure ShowDirInput(Sender: TObject);
begin
  ChangeLink.Visible := False;
  DirInput.Visible := True;
  DirBrowse.Visible := True;
  WizardForm.ActiveControl := DirInput;
end;

procedure BrowseDir(Sender: TObject);
var
  Dir: String;
begin
  Dir := DirInput.Text;
  if BrowseForFolder('选择安装位置', Dir, True) then DirInput.Text := Dir;
end;

procedure InstallClick(Sender: TObject);
var
  Error: String;
begin
  WizardForm.DirEdit.Text := RemoveBackslashUnlessRoot(Trim(DirInput.Text));
  InstallButton.Enabled := False;
  try
    Error := InteractiveCheck(WizardForm.DirEdit.Text);
  finally
    InstallButton.Enabled := True;
  end;
  if Error <> '' then begin
    SetStatus(Error, ErrorColor);
    Exit;
  end;
  WizardForm.NextButton.OnClick(WizardForm.NextButton);
end;

procedure FinishClick(Sender: TObject);
var
  Code: Integer;
begin
  if not WizardSilent and not PortableInstall and LaunchCheck.Visible and LaunchCheck.Checked then
    ExecAsOriginalUser(ExpandConstant('{app}\app\{#AppExe}'), '', ExpandConstant('{app}\app'), SW_SHOWNORMAL, ewNoWait, Code);
  WizardForm.NextButton.OnClick(WizardForm.NextButton);
end;

procedure InitializeWizard;
begin
  // The stock wizard chrome stays alive for page flow but is replaced by the controls below.
  WizardForm.OuterNotebook.Visible := False;
  WizardForm.Bevel.Visible := False;
  // Inno advances pages (silent installs, InstallClick) only through a visible Next button, and the title bar's close
  // button works only through a visible Cancel button, so both are moved off-screen instead of hidden.
  NextLeft := WizardForm.NextButton.Left;
  WizardForm.NextButton.Left := -ScaleX(1000);
  CancelLeft := WizardForm.CancelButton.Left;
  WizardForm.CancelButton.Left := -ScaleX(1000);
  WizardForm.BackButton.Visible := False;
  WizardForm.ClientWidth := ScaleX(PageWidth);
  WizardForm.ClientHeight := ScaleY(PageHeight);
  WizardForm.Caption := '安装 {#AppName}';
  HomePage := CreateCustomPage(wpWelcome, '', '');

  WizardForm.Color := clWhite;
  Surface := TPanel.Create(WizardForm);
  Surface.Parent := WizardForm;
  Surface.BevelOuter := bvNone;
  Surface.Color := clWhite;
  Surface.Align := alClient;
  ExtractTemporaryFile('icon-windows.png');
  Brand := TBitmapImage.Create(WizardForm);
  Brand.Parent := Surface;
  Brand.BackColor := clWhite;
  Brand.Stretch := True;
  Brand.PngImage.LoadFromFile(ExpandConstant('{tmp}\icon-windows.png'));
  Place(Brand, (PageWidth - 120) div 2, 92, 120, 120);
  BrandTitle := MakeText('{#AppName}', 220, 24, $74300E);
  BrandTitle.Font.Name := 'Segoe UI';
  BrandTitle.Font.Style := [fsBold];
  MakeText('Windows  x64     ·     {#AppVersion}', 276, 10, MutedColor);

  PreviousVersion := InstalledVersion(WizardForm.DirEdit.Text);
  if PreviousVersion <> '' then begin
    if PreviousVersion = '{#AppVersion}' then WizardForm.Caption := '重新安装 {#AppName}' else WizardForm.Caption := '升级 {#AppName}';
    ChangeLink := MakeText(UpgradeText(WizardForm.DirEdit.Text) + '　更改' + #13#10 + '对话会话、API 密钥、设置和项目文件夹会保留', 360, 9, MutedColor);
    ChangeLink.Cursor := crHand;
    ChangeLink.OnClick := @ShowDirInput;
    Place(ChangeLink, 48, 364, PageWidth - 96, 48);
  end else begin
    ChangeLink := MakeText('安装到 ' + WizardForm.DirEdit.Text + '　更改', 372, 9, MutedColor);
    ChangeLink.Cursor := crHand;
    ChangeLink.OnClick := @ShowDirInput;
    Place(ChangeLink, 48, 380, PageWidth - 96, 24);
  end;

  DirInput := TNewEdit.Create(WizardForm);
  DirInput.Parent := Surface;
  DirInput.Text := WizardForm.DirEdit.Text;
  DirInput.Font.Name := 'Microsoft YaHei UI';
  DirInput.Font.Size := 10;
  DirInput.Visible := False;
  Place(DirInput, 96, 374, 320, 30);
  DirBrowse := TNewButton.Create(WizardForm);
  DirBrowse.Parent := Surface;
  DirBrowse.Caption := '选择';
  DirBrowse.OnClick := @BrowseDir;
  DirBrowse.Visible := False;
  Place(DirBrowse, 424, 374, 80, 30);

  InstallButton := ImageButton('button-install.png', '立即安装', 424);
  InstallButton.OnClick := @InstallClick;

  Progress := TNewProgressBar.Create(WizardForm);
  Progress.Parent := Surface;
  Progress.Min := 0;
  Progress.Max := 1000;
  Progress.Visible := False;
  Place(Progress, 64, 436, PageWidth - 128, 6);

  LaunchCheck := TNewCheckBox.Create(WizardForm);
  LaunchCheck.Parent := Surface;
  LaunchCheck.Caption := '立即启动 {#AppName}';
  LaunchCheck.Checked := False;
  LaunchCheck.Font.Name := 'Microsoft YaHei UI';
  LaunchCheck.Font.Size := 9;
  LaunchCheck.Visible := False;
  Place(LaunchCheck, (PageWidth - 180) div 2, 380, 180, 24);

  FinishButton := ImageButton('button-finish.png', '完成', 424);
  FinishButton.OnClick := @FinishClick;
  FinishButton.Visible := False;

  StatusText := MakeText('', 482, 9, MutedColor);
  Place(StatusText, 48, 482, PageWidth - 96, 60);
  DirInput.OnChange := @DirTyped;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  // Components and tasks keep their defaults (everything, with a desktop shortcut); /COMPONENTS and /TASKS still apply.
  Result := (PageID = wpSelectComponents) or (PageID = wpSelectTasks);
end;

procedure StockWizard(Visible: Boolean);
begin
  Surface.Visible := not Visible;
  WizardForm.OuterNotebook.Visible := Visible;
  if Visible then WizardForm.NextButton.Left := NextLeft else WizardForm.NextButton.Left := -ScaleX(1000);
  if Visible then WizardForm.CancelButton.Left := CancelLeft else WizardForm.CancelButton.Left := -ScaleX(1000);
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  // The Preparing page (applications to close, or a refusal) has no custom equivalent, so it uses the stock wizard.
  StockWizard(CurPageID = wpPreparing);
  if CurPageID = wpInstalling then begin
    ChangeLink.Visible := False;
    DirInput.Visible := False;
    DirBrowse.Visible := False;
    InstallButton.Visible := False;
    Progress.Visible := True;
    SetStatus('正在安装文件… 0%', MutedColor);
  end else if CurPageID = wpFinished then begin
    Progress.Visible := False;
    FinishButton.Visible := True;
    if InstallSucceeded then begin
      LaunchCheck.Visible := True;
      if PreviousVersion = '{#AppVersion}' then
        SetStatus('重新安装完成，原有对话会话、API 密钥和设置已保留。', MutedColor)
      else if PreviousVersion <> '' then
        SetStatus('升级完成，原有对话会话、API 密钥和设置已保留。', MutedColor)
      else
        SetStatus('安装完成。首次启动后，可在「设置 → 模型」中配置服务。', MutedColor);
    end else
      SetStatus(SetupFailure, ErrorColor);
    WizardForm.ActiveControl := FinishButton;
  end;
end;

procedure CurInstallProgressChanged(CurProgress, MaxProgress: Integer);
begin
  if MaxProgress <= 0 then Exit;
  Progress.Position := CurProgress * 1000 div MaxProgress;
  StatusText.Caption := '正在安装文件… ' + IntToStr(CurProgress * 100 div MaxProgress) + '%';
end;

function VCRuntimeMissing: Boolean;
var
  Installed, Minor: Cardinal;
begin
  Result := not (RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', Installed) and (Installed = 1)
    and RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Minor', Minor) and (Minor >= 40));
end;

procedure Fail(Message: String);
begin
  SetupFailure := Message;
  Log(Message);
  SuppressibleMsgBox(Message, mbCriticalError, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Code, I: Integer;
begin
  if CurStep <> ssPostInstall then Exit;
  // Publish stamps only after all component files have been installed.
  for I := 0 to 3 do
    if Runtimes[I].NewStamp <> '' then
      if not SaveStringToFile(RuntimeStampPath(Runtimes[I].Name), AnsiString(Runtimes[I].NewStamp), False) then
        RaiseException('无法写入运行时组件指纹：' + Runtimes[I].Name);
  // 1638: a newer runtime is already present; 3010: installed, reboot pending.
  if FileExists(ExpandConstant('{tmp}\vc_redist.x64.exe')) then begin
    StatusText.Caption := '正在安装 Microsoft VC++ 运行库…';
    if not Exec(ExpandConstant('{tmp}\vc_redist.x64.exe'), '/install /quiet /norestart', '', SW_HIDE, ewWaitUntilTerminated, Code) then
      Fail('无法运行 Microsoft VC++ 运行库安装程序：' + SysErrorMessage(Code))
    else if (Code <> 0) and (Code <> 1638) and (Code <> 3010) then
      Fail('Microsoft VC++ 运行库安装失败（退出码 ' + IntToStr(Code) + '）。请以管理员身份手动运行安装包中的 vc_redist.x64.exe 后再启动 CoServe AI。');
  end;
end;

// Silent installs never click the install button, so /DIR= is checked here.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Upgrading: Boolean;
begin
  Result := TargetError(RemoveBackslashUnlessRoot(WizardDirValue));
  if Result <> '' then Exit;
  TargetId := IdFor(WizardDirValue);
  Upgrading := HasApp(WizardDirValue);
  PlanRuntime(0, 'python', '{#pythonStamp}', True, Upgrading);
  PlanRuntime(1, 'calculix', '{#calculixStamp}', True, Upgrading);
  PlanRuntime(2, 'mingit', '{#mingitStamp}', True, Upgrading);
  PlanRuntime(3, 'thermal', '{#thermalStamp}', WizardIsComponentSelected('thermal'), Upgrading);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if (CurUninstallStep = usPostUninstall) and DirExists(ExpandConstant('{app}\app\data')) and not UninstallSilent then
    if MsgBox('是否同时删除对话会话与设置（' + ExpandConstant('{app}\app\data') + '）？选择“否”将保留它们。CAD 项目文件夹不会被删除。', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      DelTree(ExpandConstant('{app}\app\data'), True, True, True);
end;

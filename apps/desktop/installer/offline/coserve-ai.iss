; CoServe AI offline installer (Inno Setup 7). One setup exe carries the desktop app and every runtime; installing needs no network.
; Build with build-installer.ps1, which computes component stamps after staging the payload.
; The wizard is a single page in the CoServe AI installer layout: brand, install button, optional install location, progress, launch.
#ifndef AppVersion
  #error Pass /DAppVersion=<version>
#endif
#ifndef Payload
  #error Pass /DPayload=<payload directory>
#endif
#define AppName "CoServe AI"
#define AppExe "CoServe AI.exe"

[Setup]
AppId={{6F1C2A9E-3B7D-4E2A-9C41-8D5B0E7A1F32}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Coserve
; Python, CUDA and gmsh need a short ASCII path without spaces, so the default avoids Program Files and the user profile.
; An upgrade installs into the existing folder, on any drive (C:\CoserveCAD for installs made under the old name), where app\data holds its
; sessions, keys and settings; DefaultDir reads it from the uninstall entry of either install mode and falls back to {sd}\CoServeAI.
DefaultDirName={code:DefaultDir}
UsePreviousAppDir=no
DisableWelcomePage=yes
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
; Installs for the signed-in user without an administrator account. /ALLUSERS (run elevated) installs for every user, sets the long-path
; switch and installs the VC++ runtime; the per-user install uses the copies of the runtime that the components carry.
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
Compression=lzma2/max
SolidCompression=yes
LZMANumBlockThreads=8
OutputBaseFilename=CoServe-AI-{#AppVersion}-win-x64-offline-unsigned
SetupIconFile=coserve-ai.ico
ChangesAssociations=yes
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\app\{#AppExe}
WizardStyle=modern light windows11 hidebevels
WizardBackColor=#ffffff
CloseApplications=yes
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
; Shortcuts created by installers released as "Coserve CAD".
Type: files; Name: "{autoprograms}\Coserve CAD.lnk"
Type: files; Name: "{autodesktop}\Coserve CAD.lnk"
Type: files; Name: "{app}\app\Coserve CAD.exe"
Type: files; Name: "{autoprograms}\{#AppName}.lnk"
Type: files; Name: "{autodesktop}\{#AppName}.lnk"

[Files]
Source: "icon-windows.png"; Flags: dontcopy
Source: "button-install.png"; Flags: dontcopy
Source: "button-finish.png"; Flags: dontcopy
Source: "{#Payload}\app\*"; DestDir: "{app}\app"; Components: main; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Payload}\runtime\python\*"; DestDir: "{app}\runtime\python"; Components: main; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('python')
Source: "{#Payload}\runtime\calculix\*"; DestDir: "{app}\runtime\calculix"; Components: main; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('calculix')
Source: "{#Payload}\runtime\mingit\*"; DestDir: "{app}\runtime\mingit"; Components: main; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('mingit')
Source: "{#Payload}\runtime\thermal\*"; DestDir: "{app}\runtime\thermal"; Components: thermal; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('thermal')
Source: "{#Payload}\vc_redist.x64.exe"; DestDir: "{tmp}"; Flags: solidbreak deleteafterinstall; Check: IsAdminInstallMode and VCRuntimeMissing

[Registry]
Root: HKLM; Subkey: "SYSTEM\CurrentControlSet\Control\FileSystem"; ValueType: dword; ValueName: "LongPathsEnabled"; ValueData: 1; Check: IsAdminInstallMode

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\app\{#AppExe}"; WorkingDir: "{app}\app"; Check: NoSharedShortcut('{commonprograms}')
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\app\{#AppExe}"; WorkingDir: "{app}\app"; Tasks: desktopicon; Check: NoSharedShortcut('{commondesktop}')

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
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{6F1C2A9E-3B7D-4E2A-9C41-8D5B0E7A1F32}_is1';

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
  PreviousVersion: String;
  Runtimes: array[0..3] of TRuntimeComponent;

function HasApp(Dir: String): Boolean;
begin
  Result := FileExists(AddBackslash(Dir) + 'app\{#AppExe}') or FileExists(AddBackslash(Dir) + 'app\Coserve CAD.exe');
end;

// The version this AppId registered under `Root` for the folder `Dir`, or '' when that entry records another folder or none.
function RegisteredVersion(Root: Integer; Dir: String): String;
var
  Path: String;
begin
  Result := '';
  if not RegQueryStringValue(Root, UninstallKey, 'Inno Setup: App Path', Path) then Exit;
  if CompareText(RemoveBackslashUnlessRoot(Path), RemoveBackslashUnlessRoot(Dir)) <> 0 then Exit;
  if not RegQueryStringValue(Root, UninstallKey, 'DisplayVersion', Result) then Result := '';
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
function ExistingDir: String;
begin
  if RegQueryStringValue(HKCU, UninstallKey, 'Inno Setup: App Path', Result) and HasApp(Result) then Exit;
  if RegQueryStringValue(HKLM, UninstallKey, 'Inno Setup: App Path', Result) and HasApp(Result) then Exit;
  Result := '';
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

// Counts the processes started from the install folder (the app, its Claude Code engine and the CAD runtimes) and ends them when `Kill` is set.
// A machine where WMI cannot be queried reports none; Setup's own application check then handles the files in use.
function AppProcesses(Dir: String; Kill: Boolean): Integer;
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
        if Kill then Item.Terminate();
      end;
    end;
  except
    Log('Cannot list running processes: ' + GetExceptionMessage);
  end;
  Log('Processes under ' + Dir + ': ' + IntToStr(Result));
end;

// Ends the app and everything it started. Closing the app's window only hides it in the tray, so a close request would leave it running.
// A pass that finds nothing to end means the folder is free; a process that cannot be ended turns up in every pass until the limit.
function CloseApp(Dir: String): Boolean;
var
  Pass: Integer;
begin
  Result := False;
  for Pass := 1 to 20 do begin
    if AppProcesses(Dir, True) = 0 then begin
      Result := True;
      Exit;
    end;
    Sleep(500);
  end;
end;

function SwitchGiven(Name: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), Name) = 0 then Result := True;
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
  Error := DirError(WizardForm.DirEdit.Text);
  if Error <> '' then begin
    SetStatus(Error, ErrorColor);
    Exit;
  end;
  // A running app is ended only after the user confirms the project is saved: its tasks stop and unsaved changes are lost.
  if AppProcesses(WizardForm.DirEdit.Text, False) > 0 then begin
    if TaskDialogMsgBox('{#AppName} 正在运行',
      '安装前需要关闭它。进行中的对话和计算会中断，未保存的项目修改会丢失。' + #13#10#13#10 + '请先确认项目已保存。对话会话、API 密钥和设置会保留。',
      mbConfirmation, MB_YESNO, ['已保存，自动关闭并安装', '返回，我先去保存'], 0) <> IDYES then begin
      SetStatus('请先保存项目并退出 {#AppName}，然后再点击“立即安装”。', MutedColor);
      Exit;
    end;
    SetStatus('正在关闭 {#AppName}…', MutedColor);
    if not CloseApp(WizardForm.DirEdit.Text) then begin
      SetStatus('无法关闭 {#AppName}。请在系统托盘中退出它，然后再点击“立即安装”。', ErrorColor);
      Exit;
    end;
  end;
  WizardForm.NextButton.OnClick(WizardForm.NextButton);
end;

procedure FinishClick(Sender: TObject);
var
  Code: Integer;
begin
  if LaunchCheck.Visible and LaunchCheck.Checked then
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
    // Upgrading in place keeps app\data; a different folder would start without the user's sessions and keys, so it is not offered.
    if PreviousVersion = '{#AppVersion}' then WizardForm.Caption := '重新安装 {#AppName}' else WizardForm.Caption := '升级 {#AppName}';
    ChangeLink := MakeText(UpgradeText(WizardForm.DirEdit.Text) + #13#10 + '对话会话、API 密钥、设置和项目文件夹会保留', 360, 9, MutedColor);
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
  LaunchCheck.Checked := True;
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
  // A successful all-users install leaves the signed-in user one shortcut of each kind and one registration for the same directory.
  if (CurStep = ssDone) and IsAdminInstallMode then begin
    DeleteFile(ExpandConstant('{userprograms}\{#AppName}.lnk'));
    DeleteFile(ExpandConstant('{userdesktop}\{#AppName}.lnk'));
    DeleteFile(ExpandConstant('{userprograms}\Coserve CAD.lnk'));
    DeleteFile(ExpandConstant('{userdesktop}\Coserve CAD.lnk'));
    if (RegisteredVersion(HKCU, WizardDirValue) <> '') and not RegDeleteKeyIncludingSubkeys(HKCU, UninstallKey) then
      Log('Could not remove the duplicate per-user registration.');
  end;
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
  Result := DirError(RemoveBackslashUnlessRoot(WizardDirValue));
  if Result <> '' then Exit;
  // A silent install cannot ask, so it ends a running app as Setup's own application closing would, unless /NOCLOSEAPPLICATIONS is given.
  if WizardSilent and not SwitchGiven('/NOCLOSEAPPLICATIONS') and not CloseApp(WizardDirValue) then begin
    Result := '{#AppName} 正在运行且无法关闭。请先退出它，然后重新安装。';
    Exit;
  end;
  Upgrading := InstalledVersion(WizardDirValue) <> '';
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

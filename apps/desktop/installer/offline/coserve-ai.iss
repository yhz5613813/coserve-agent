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
DefaultDirName={sd}\CoServeAI
; An upgrade installs into the existing folder (C:\CoserveCAD for installs made under the old name), where app\data holds its sessions, keys and settings.
UsePreviousAppDir=yes
DisableWelcomePage=yes
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
Compression=lzma2/max
SolidCompression=yes
LZMANumBlockThreads=8
OutputBaseFilename=CoServe-AI-{#AppVersion}-win-x64-offline-unsigned
SetupIconFile=coserve-ai.ico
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
Name: "{app}"; Permissions: users-modify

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

[Files]
Source: "brand-2x.png"; Flags: dontcopy
Source: "button-install.png"; Flags: dontcopy
Source: "button-finish.png"; Flags: dontcopy
Source: "{#Payload}\app\*"; DestDir: "{app}\app"; Components: main; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Payload}\runtime\python\*"; DestDir: "{app}\runtime\python"; Components: main; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('python')
Source: "{#Payload}\runtime\calculix\*"; DestDir: "{app}\runtime\calculix"; Components: main; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('calculix')
Source: "{#Payload}\runtime\mingit\*"; DestDir: "{app}\runtime\mingit"; Components: main; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('mingit')
Source: "{#Payload}\runtime\thermal\*"; DestDir: "{app}\runtime\thermal"; Components: thermal; Flags: solidbreak ignoreversion recursesubdirs createallsubdirs; Check: ReplaceRuntime('thermal')
Source: "{#Payload}\vc_redist.x64.exe"; DestDir: "{tmp}"; Flags: solidbreak deleteafterinstall; Check: VCRuntimeMissing

[Registry]
Root: HKLM; Subkey: "SYSTEM\CurrentControlSet\Control\FileSystem"; ValueType: dword; ValueName: "LongPathsEnabled"; ValueData: 1

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\app\{#AppExe}"; WorkingDir: "{app}\app"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\app\{#AppExe}"; WorkingDir: "{app}\app"; Tasks: desktopicon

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

type
  TRuntimeComponent = record
    Name, NewStamp: String;
    Keep: Boolean;
  end;

var
  SetupFailure: String;
  Brand: TBitmapImage;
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

// The version this AppId last installed into `Dir`, or '' on a first install or when that folder no longer holds the app.
function InstalledVersion(Dir: String): String;
begin
  if not RegQueryStringValue(HKLM, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{6F1C2A9E-3B7D-4E2A-9C41-8D5B0E7A1F32}_is1', 'DisplayVersion', Result)
    or not (FileExists(AddBackslash(Dir) + 'app\{#AppExe}') or FileExists(AddBackslash(Dir) + 'app\Coserve CAD.exe')) then
    Result := '';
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

procedure Place(Control: TControl; X, Y, W, H: Integer);
begin
  Control.SetBounds(ScaleX(X), ScaleY(Y), ScaleX(W), ScaleY(H));
end;

function MakeText(Caption: String; Y, Size: Integer; Color: TColor): TNewStaticText;
begin
  Result := TNewStaticText.Create(WizardForm);
  Result.Parent := WizardForm;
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
  Result.Parent := WizardForm;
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
var
  VersionMessage: String;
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

  ExtractTemporaryFile('brand-2x.png');
  Brand := TBitmapImage.Create(WizardForm);
  Brand.Parent := WizardForm;
  Brand.BackColor := clWhite;
  Brand.Stretch := True;
  Brand.PngImage.LoadFromFile(ExpandConstant('{tmp}\brand-2x.png'));
  Place(Brand, 0, 120, PageWidth, 196);

  PreviousVersion := InstalledVersion(WizardForm.DirEdit.Text);
  if PreviousVersion <> '' then begin
    // Upgrading in place keeps app\data; a different folder would start without the user's sessions and keys, so it is not offered.
    if PreviousVersion = '{#AppVersion}' then begin
      WizardForm.Caption := '重新安装 {#AppName}';
      VersionMessage := '重新安装 ' + WizardForm.DirEdit.Text + ' 中的 {#AppName} {#AppVersion}';
    end else begin
      WizardForm.Caption := '升级 {#AppName}';
      VersionMessage := '将 ' + WizardForm.DirEdit.Text + ' 中的 ' + PreviousVersion + ' 升级到 {#AppVersion}';
    end;
    ChangeLink := MakeText(VersionMessage + #13#10 + '对话会话、API 密钥、设置和项目文件夹会保留', 360, 9, MutedColor);
    Place(ChangeLink, 48, 364, PageWidth - 96, 48);
  end else begin
    ChangeLink := MakeText('安装到 ' + WizardForm.DirEdit.Text + '　更改', 372, 9, MutedColor);
    ChangeLink.Cursor := crHand;
    ChangeLink.OnClick := @ShowDirInput;
    Place(ChangeLink, 48, 380, PageWidth - 96, 24);
  end;

  DirInput := TNewEdit.Create(WizardForm);
  DirInput.Parent := WizardForm;
  DirInput.Text := WizardForm.DirEdit.Text;
  DirInput.Font.Name := 'Microsoft YaHei UI';
  DirInput.Font.Size := 10;
  DirInput.Visible := False;
  Place(DirInput, 96, 374, 320, 30);
  DirBrowse := TNewButton.Create(WizardForm);
  DirBrowse.Parent := WizardForm;
  DirBrowse.Caption := '选择';
  DirBrowse.OnClick := @BrowseDir;
  DirBrowse.Visible := False;
  Place(DirBrowse, 424, 374, 80, 30);

  InstallButton := ImageButton('button-install.png', '立即安装', 424);
  InstallButton.OnClick := @InstallClick;

  Progress := TNewProgressBar.Create(WizardForm);
  Progress.Parent := WizardForm;
  Progress.Min := 0;
  Progress.Max := 1000;
  Progress.Visible := False;
  Place(Progress, 64, 436, PageWidth - 128, 6);

  LaunchCheck := TNewCheckBox.Create(WizardForm);
  LaunchCheck.Parent := WizardForm;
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
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  // Components and tasks keep their defaults (everything, with a desktop shortcut); /COMPONENTS and /TASKS still apply.
  Result := (PageID = wpSelectComponents) or (PageID = wpSelectTasks);
end;

procedure StockWizard(Visible: Boolean);
begin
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
        SetStatus('安装完成。首次启动选择“使用 API Key”，按管理员提供的信息填写 API Key 与 API 地址（例如 https://api.deepseek.com/v1）。', MutedColor);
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
  Result := DirError(RemoveBackslashUnlessRoot(WizardDirValue));
  if Result <> '' then Exit;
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

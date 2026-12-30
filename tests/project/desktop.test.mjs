import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {projectRoot} from '../../src/paths.mjs';
import {callRanges,captionMenu} from '../../src/calls/call-options.mjs';

test('The Windows launcher stays portable across spaces and non-ASCII installation paths', () => {
  const launcher = readFileSync(join(projectRoot, '启动 DragonBot.cmd'), 'utf8');
  assert.match(launcher, /set "ASTRA_QQ_DIR=%~dp0desktop"/i);
  assert.match(launcher, /powershell\.exe" -NoLogo -NoProfile -STA -WindowStyle Hidden/);
  assert.match(launcher, /--background/);
  assert.match(launcher, /panel\.ps1/);
  assert.doesNotMatch(launcher, /[^\x00-\x7F]|DragonBot\.exe|build-desktop|ExecutionPolicy|Astra QQ/i);
  const ps = readFileSync(join(projectRoot, 'desktop', 'panel.ps1'), 'utf8');
  const markup = readFileSync(join(projectRoot, 'desktop', 'panel.xaml'), 'utf8');
  assert.doesNotMatch(ps + markup, /深度|ModeDeep|ModeLive|最小化到托盘|打开 Astra QQ/);
  assert.match(ps, /\$uiMinimize\.Add_Click\(\{\$window\.WindowState='Minimized'\}\)/);
  assert.match(ps, /\$uiClose\.Add_Click\(\{Hide-AstraPanel\}\)/);
  assert.match(ps, /打开 DragonBot/);
  assert.match(markup,/ShowInTaskbar="True"/);
  assert.match(ps,/Initialize-DragonTaskbar \$instance[\s\S]+?XamlReader\]::Parse/);
  assert.match(ps,/\$window\.Icon=.*\$iconPath/);
  assert.match(ps, /WorkingDirectory=Join-Path \$repo 'src'/);
  assert.match(ps, /Arguments='bridge\.mjs'/);
  assert.match(ps, /Join-Path \$repo 'docs\\使用说明\.md'/);
  assert.match(ps, /Join-Path \$localRoot 'prompts'/);
});

test('DragonBot 任务栏与 PowerShell 分组隔离，便携版使用自己的标识',
  {skip:process.platform!=='win32'},()=>{
    const script=String.raw`
$ErrorActionPreference='Stop'
$src=[IO.File]::ReadAllText((Resolve-Path -LiteralPath 'desktop/panel.ps1').Path)
$start=$src.IndexOf('function Initialize-DragonTaskbar(')
$end=$src.IndexOf('Initialize-DragonTaskbar $instance',$start)
. ([scriptblock]::Create($src.Substring($start,$end-$start)))
Add-Type -Namespace DragonTest -Name Shell -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("shell32.dll", ExactSpelling=true)]
public static extern int GetCurrentProcessExplicitAppUserModelID([System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.LPWStr)] out string id);
'@
foreach($suffix in @('','_ABC123')){
    Initialize-DragonTaskbar $suffix
    $id=''
    if([DragonTest.Shell]::GetCurrentProcessExplicitAppUserModelID([ref]$id) -ne 0 -or $id -cne ('Silverdragon003.DragonBot'+$suffix)){throw 'AppUserModelID'}
}
`;
    const result=spawnSync('powershell.exe',['-NoLogo','-NoProfile','-STA','-NonInteractive','-EncodedCommand',
      Buffer.from(script,'utf16le').toString('base64')],{cwd:projectRoot,windowsHide:true,encoding:'utf8',timeout:15000});
    assert.equal(result.status,0,result.stderr||result.stdout);
  });

test('The hidden panel verifies preview files without Get-FileHash and refuses a changed SDK',
  {skip:process.platform!=='win32'},t=>{
    const dir=mkdtempSync(join(tmpdir(),'dragonbot-preview-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}));
    const sdk=join(dir,'components','webview2','1.0.4443.33');
    mkdirSync(sdk,{recursive:true});
    writeFileSync(join(sdk,'Microsoft.Web.WebView2.Core.dll'),'abc');
    const check=String.raw`
$ErrorActionPreference='Stop'
function Get-FileHash {throw 'unavailable in the hidden launcher'}
$dir=$env:TEST_STAGE_DIR
$tokens=$null;$errors=$null
$tree=[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'desktop/call-center.ps1').Path,[ref]$tokens,[ref]$errors)
foreach($fn in $tree.FindAll({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -in 'Get-PanelSha256','Initialize-PreviewRuntime'},$false)){
    . ([ScriptBlock]::Create($fn.Extent.Text))
}
$path=Join-Path $dir 'components\webview2\1.0.4443.33\Microsoft.Web.WebView2.Core.dll'
if((Get-PanelSha256 $path) -cne 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD'){throw 'digest'}
try{Initialize-PreviewRuntime;throw 'unexpected load'}catch{if($_.Exception.Message -ne 'SDK_HASH'){throw}}
if($script:centerSdk){throw 'unverified runtime'}
[IO.File]::Delete($path)
try{Initialize-PreviewRuntime;throw 'unexpected load'}catch{if($_.Exception.Message -ne 'SDK'){throw}}
Write-Output 'preview-verified'
`;
    const result=spawnSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-STA','-Command',check],
      {cwd:projectRoot,env:{...process.env,TEST_STAGE_DIR:dir},windowsHide:true,encoding:'utf8',timeout:15000});
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/preview-verified/);
  });

test('Windows PowerShell parses the panel and WPF binds every referenced control without starting QQ',
  {skip: process.platform !== 'win32'}, t => {
    // Parse the source as data. Do not execute the panel, load its state or show a window.
    const check = [
      "$ErrorActionPreference='Stop'",
      '$tokens=$null; $errors=$null',
      "$source=(Resolve-Path -LiteralPath 'desktop/panel.ps1').Path",
      '[void][System.Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)',
      'if($errors.Count){throw $errors[0].Message}',
      "foreach($part in 'memory-editor','companions','companion-editor','subscription-proxy','imports','call-center','native-voice','shortcuts','desktop-pet','pet-wake','pet-microphone'){",
      "$editor=(Resolve-Path -LiteralPath ('desktop/'+$part+'.ps1')).Path",
      '$editorTokens=$null',
      '[void][System.Management.Automation.Language.Parser]::ParseFile($editor,[ref]$editorTokens,[ref]$errors)',
      'if($errors.Count){throw $errors[0].Message}',
      '$tokens=@($tokens)+@($editorTokens)',
      '}',
      'Add-Type -AssemblyName PresentationFramework',
      "$markup=[IO.File]::ReadAllText((Resolve-Path -LiteralPath 'desktop/panel.xaml').Path)",
      '$window=[Windows.Markup.XamlReader]::Parse($markup)',
      // Template children have their own WPF name scope. Bind those on a sample tab.
      "$nodes=([xml]$markup).SelectNodes('//*[@Name and not(ancestor::*[local-name()=\"ControlTemplate\"])]')",
      '$tab=New-Object Windows.Controls.RadioButton',
      "$tab.Style=$window.FindResource('PageTab')",
      '[void]$tab.ApplyTemplate()',
      "foreach($part in 'Highlight','Active'){if(!$tab.Template.FindName($part,$tab)){throw $part}}",
      "foreach($node in $nodes){if($null -eq $window.FindName($node.GetAttribute('Name'))){throw 'Missing control'}}",
      "$used=@($tokens | Where-Object {$_.Kind -eq 'Variable' -and $_.Text -match '^\\$ui[A-Z]'} | ForEach-Object {$_.Text.Substring(3)} | Sort-Object -Unique)",
      'foreach($name in $used){if($null -eq $window.FindName($name)){throw $name}}',
      "$icon=[Windows.Media.Imaging.BitmapFrame]::Create([Uri]::new((Resolve-Path -LiteralPath 'assets/astra.ico').Path))",
      "if(!$icon.PixelWidth -or !$used.Count){throw 'Empty desktop resources'}",
      "$fallback=$window.FindName('FallbackSky')",
      '$size=New-Object Windows.Size $window.Width,$window.Height',
      '$window.Content.Measure($size)',
      '$window.Content.Arrange((New-Object Windows.Rect 0,0,$size.Width,$size.Height))',
      '$window.Content.UpdateLayout()',
      // The panel is still disconnected here. Exercise the actual input
      // template without opening a window, reading credentials or starting QQ.
      `$ranges='${JSON.stringify(callRanges)}'|ConvertFrom-Json`,
      'foreach($pair in $ranges.PSObject.Properties){',
      '  $key=$pair.Name; $range=$pair.Value',
      '  $field=$window.FindName($key.Substring(0,1).ToUpperInvariant()+$key.Substring(1))',
      '  if($field -isnot [Windows.Controls.TextBox] -or $field.Tag -cne $key){throw $key}',
      '  $hint="$($range.min)–$($range.max)"',
      '  [Windows.Automation.AutomationProperties]::SetHelpText($field,$hint)',
      '  [void]$field.ApplyTemplate()',
      "  if(!$field.Template.FindName('PART_ContentHost',$field)){throw $key}",
      "  $unit=if($range.unit){$range.unit}elseif($key -in @('callMinutes','inviteMinutes')){'分钟'}else{'秒'}",
      "  if($field.Template.FindName('Unit',$field).Text -ne $unit){throw $key}",
      "  if($field.Template.FindName('Range',$field).Text -ne $hint){throw $key}",
      '}',
      "if($window.FindName('NativePicker').Items.Count -or $window.FindName('NativeDesignPanel').Visibility -ne 'Collapsed'){throw 'Native editor must start empty'}",
      "if($fallback.Visibility -ne 'Visible'){throw 'No fallback without artwork'}",
      "$window.FindName('Art').Source=$icon",
      '[void]$window.Dispatcher.Invoke([Windows.Threading.DispatcherPriority]::Background,[Action]{})',
      "if($fallback.Visibility -ne 'Collapsed'){throw 'Fallback must disappear with a local banner'}",
      "Write-Output ($nodes.Count.ToString()+' controls, '+$used.Count+' static references')",
      '$window.Close()'
    ].join('\n');
    const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', check],
      {cwd: projectRoot, windowsHide: true, timeout: 25000, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /controls, \d+ static references/);
    t.diagnostic(result.stdout.trim());
  });

test('QQ navigation keeps binding on the QQ tab and keeps search and public Bilibili controls usable when QQ is paused',
  {skip:process.platform!=='win32'},()=>{
    const check=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$markup=[IO.File]::ReadAllText((Resolve-Path 'desktop/panel.xaml').Path)
$window=[Windows.Markup.XamlReader]::Parse($markup)
foreach($node in ([xml]$markup).SelectNodes('//*[@Name]')){
    $name=$node.GetAttribute('Name')
    $control=$window.FindName($name)
    if($control){Set-Variable -Name ('ui'+$name) -Value $control}
}
$tokens=$null;$errors=$null
$tree=[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'desktop/panel.ps1').Path,[ref]$tokens,[ref]$errors)
if($errors.Count){throw $errors[0].Message}
# Load only the view logic and navigation handlers. No tray, account or worker is started.
foreach($stmt in $tree.EndBlock.Statements){
    if($stmt.Extent.Text -match '^function (Show-View|Set-Display|Update-QQControls|Update-BiliButtons|Set-Available|Clear-Feedback|Fit-Panel|Request-Rebind|Switch-QQConnection)\b' -or
        $stmt.Extent.Text -match '^\$script:(needsConnection|working|errorStates|preferences)=' -or
        $stmt.Extent.Text -match '^\$ui(HomeTab|QQTab|BiliTab|SettingsTab|LocalQQ|LocalSearch|BiliOpenQQ|QQConnection|CancelBinding|Repair|Help|Reconnect)\.Add_'){
        . ([ScriptBlock]::Create($stmt.Extent.Text))
    }
}
function Stop-CenterPreview {}
function Confirm-Interrupt {return $true}
function Reset-PendingPreferences {}
function Set-SourceLinks {}
function Update-LiveButtons {}
function Read-AutoStart {}
function Read-SubscriptionProxy {}
function Get-Companion {return @{chatSource='api'}}
function Get-CompanionGreeting {return '靠窗的位置，给你留着呢。'}
function Test-CompanionBusy {return $false}
function Invoke-Start($fresh){$script:slots.astra.scanning=$fresh}
function Fit-WorkArea {Fit-Panel 1100 860}
function Click-PanelButton($button){$button.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Primitives.ButtonBase]::ClickEvent))}
function Set-TestPhase($phase){
    $script:state=$phase
    Set-Display $phase '测试'
}
function Assert-PanelView($tab,$view){
    $visible=@($uiViewPadding.Children | Where-Object Visibility -eq 'Visible')
    if($script:tab -ne $tab -or $visible.Count -ne 1 -or $visible[0].Name -ne ($view+'View')){throw "Expected $tab/$view, got $script:tab/$($visible.Name)"}
    if($tab -eq 'QQ' -and !$uiQQTab.IsChecked){throw 'QQ tab not selected'}
}
$chrome=@{};$tray=@{};$trayStatus=@{};$script:feedbackUntil=[datetime]::MinValue
$script:activeId='astra';$script:slots=@{astra=@{scanning=$false}}
$script:vault=Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$script:worker=@{};$script:hasReport=$true;$script:tab='Home'
$script:stats=@{qqState='unbound';webMode='auto';proactive=$true;callAvailable=$true;biliEnabled=$true;browseEnabled=$true}
Set-TestPhase 'local'
Assert-PanelView Home Home
Click-PanelButton $uiLocalQQ
Assert-PanelView QQ QQ
if(!$uiQQConnection.IsEnabled -or $uiMulti.IsEnabled -or $uiQQVoiceImport.IsEnabled -or $uiRebind.Visibility -eq 'Visible'){throw 'unbound'}
Click-PanelButton $uiQQConnection
if(!$script:slots.astra.scanning){throw 'bind'}
foreach($phase in 'loading','qr','refresh','chooseBot','pair','badScan','duplicateBot','badLogin','blocked'){
    Set-TestPhase $phase
    Assert-PanelView QQ Connect
    if($uiCancelBinding.Visibility -ne 'Visible'){throw 'cancel inaccessible'}
}
Click-PanelButton $uiCancelBinding
if($script:slots.astra.scanning){throw 'cancel'}
Set-TestPhase 'local'
Assert-PanelView QQ QQ
$uiHomeTab.IsChecked=$true
Set-TestPhase 'qr'
Assert-PanelView QQ Connect
$script:stats.qqState='online'
Set-TestPhase 'online'
Assert-PanelView QQ QQ
if(!$uiMulti.IsEnabled -or !$uiBrowse.IsEnabled -or !$uiBiliShare.IsEnabled -or !$uiQQVoiceImport.IsEnabled -or $uiRebind.Visibility -ne 'Visible'){throw 'online'}
Click-PanelButton $uiReconnect
Assert-PanelView QQ QQ
Click-PanelButton $uiHelp
Assert-PanelView Help Help
Click-PanelButton $uiHelp
Assert-PanelView QQ QQ
$uiBiliTab.IsChecked=$true
Assert-PanelView Bili Bili
Click-PanelButton $uiBiliOpenQQ
Assert-PanelView QQ QQ
$script:stats.qqState='paused'
Set-TestPhase 'local'
Assert-PanelView QQ QQ
if(!$uiQQConnection.IsEnabled -or $uiProactive.IsEnabled -or $uiBiliShare.IsEnabled -or !$uiBiliEnable.IsEnabled){throw 'paused'}
foreach($qq in 'connecting','retry','badLogin','disconnected','blocked'){
    $script:stats.qqState=$qq
    Set-TestPhase 'local'
    Assert-PanelView QQ QQ
    if(!$uiQQConnection.IsEnabled -or $uiBiliShare.IsEnabled -or $uiQQVoiceImport.IsEnabled){throw "offline $qq"}
}
$uiHomeTab.IsChecked=$true
Click-PanelButton $uiLocalSearch
Assert-PanelView Settings Settings
if(!$uiWebAuto.IsEnabled -or !$uiEngineExa.IsEnabled){throw 'shared search'}
$uiQQTab.IsChecked=$true
Assert-PanelView QQ QQ
$window.Close()
Write-Output 'qq-navigation-ok'`;
    const result=spawnSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-STA','-Command',check],
      {cwd:projectRoot,windowsHide:true,timeout:25000,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/qq-navigation-ok/);
  });

test('desktop editor keeps drafts through stale replies, escapes a full Unicode turn clears it on exit and checks private export confirmation',
  {skip:process.platform!=='win32'},()=>{
    const check=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$markup=[IO.File]::ReadAllText((Resolve-Path 'desktop/panel.xaml').Path)
$window=[Windows.Markup.XamlReader]::Parse($markup)
foreach($node in ([xml]$markup).SelectNodes('//*[@Name]')){
    $n=$node.GetAttribute('Name')
    $control=$window.FindName($n)
    if($control){Set-Variable -Name "ui$n" -Value $control}
}
function Write-State {}
function Show-Feedback {}
$script:worker=[pscustomobject]@{StandardInput=[IO.StringWriter]::new();HasExited=$false}
$script:tab='Memory'
$script:connected=$true
. ([ScriptBlock]::Create([IO.File]::ReadAllText((Resolve-Path 'desktop/memory-editor.ps1').Path)))
Open-MemorySection 'turns'
$writer=$script:worker.StandardInput
$req=$writer.ToString()|ConvertFrom-Json
if($req.type -ne 'memory' -or $req.action -ne 'list'){throw 'list'}
[void]$writer.GetStringBuilder().Clear()
$row=[pscustomobject]@{id='1';user='demo';assistant='reply'}
Receive-MemoryResult @{request=$req.request;section='turns';result='ok';page=1;pages=1;total=1;filtered=1;items=@($row);revision='snapshot'}
if($uiMemoryText.Text -ne 'demo' -or $uiMemoryReply.Text -ne 'reply' -or $script:memoryDirty){throw 'read'}
$dragon=[char]::ConvertFromUtf32(0x1f409)
$uiMemoryText.Text=$dragon*3200
$uiMemoryReply.Text=([string][char]0x661f)*9200
if(!$script:memoryDirty -or !$uiMemorySave.IsEnabled){throw 'draft'}
Save-MemoryRow
$json=$writer.ToString()
if($json.Length -gt 100000 -or $json -match '[^\x00-\x7f]'){throw 'pipe encoding'}
$post=$json|ConvertFrom-Json
if($post.user -cne $uiMemoryText.Text -or $post.assistant -cne $uiMemoryReply.Text -or $post.revision -ne 'snapshot'){throw 'write'}
Receive-MemoryResult @{request=$req.request;result='ok'}
if(!$script:memoryFlight){throw 'late reply'}
Receive-MemoryResult @{request=$post.request;result='conflict'}
if(!$script:memoryDirty -or $script:memoryFlight -or $uiMemoryText.Text -cne $post.user){throw 'conflict'}
Clear-MemoryView
if($uiMemoryText.CanUndo -or $uiMemoryText.Text -or $uiMemoryReply.Text -or $script:memoryRow -or $script:memoryData -or $uiMemoryList.Items.Count){throw 'clear'}
# No real user folder, dialog or worker is involved. Only the selected
# account may receive the counts, and only the WPF side sees the path.
function Get-Companion {return @{name='mock'}}
function ConvertTo-BridgeLine($msg){return ($msg|ConvertTo-Json -Compress -Depth 5)}
. ([ScriptBlock]::Create([IO.File]::ReadAllText((Resolve-Path 'desktop/imports.ps1').Path)))
$script:activeId='one'
# Preview only. The same panel handles skipped notes and rejected files.
function Get-ImportFile {return 'sample.md'}
function Stop-VoiceSample {}
function Test-NotePreview($answer){
  [void]$writer.GetStringBuilder().Clear()
  Open-FileImport 'memory'
  $req=$writer.ToString()|ConvertFrom-Json
  if($req.action -ne 'preview' -or $req.kind -ne 'memory'){throw 'expected preview only'}
  $answer.request=$req.request
  [void]$writer.GetStringBuilder().Clear()
  Receive-FileImport $answer
  if($writer.ToString()){throw 'preview sent another command'}
}
$counts=@{notes=2;turns=0;summaries=0;pinned=0;duplicates=0;skipped=1;kept=0}
Test-NotePreview @{result='preview';counts=$counts;sample='safe';revision='preview';longNotes=@(@{noteNumber=2});longNoteCount=1}
if(!$uiImportConfirm.IsEnabled -or $uiImportWarning.Text -notmatch '第 2 条记忆超过 80 字，已跳过.*2 到 80 字'){throw 'skipped long note'}
Test-NotePreview @{result='noteTooLong';noteNumber=2;lineNumber=4}
if($uiImportConfirm.IsEnabled -or $uiImportSample.Text -or $script:importPanel.revision -or
    $uiImportWarning.Text -notmatch '第 2 条记忆.*第 4 行.*太长.*2 到 80 字' -or $uiImportWarning.Text -match 'UTF-8'){throw 'rejected long note'}
$counts.notes=0
$counts.skipped=4
Test-NotePreview @{result='unchanged';counts=$counts;longNotes=@(@{noteNumber=1},@{noteNumber=2},@{noteNumber=3});longNoteCount=4}
if($uiImportConfirm.IsEnabled -or $uiImportWarning.Text -notmatch '没有可新增.*等 4 条记忆.*2 到 80 字'){throw 'all skipped'}
Test-NotePreview @{result='format'}
if($uiImportConfirm.IsEnabled -or $uiImportWarning.Text -notmatch 'UTF-8'){throw 'wrong format message'}
[void](Close-FileImport)
[void]$writer.GetStringBuilder().Clear()
Open-MemoryExport
$preview=$writer.ToString()|ConvertFrom-Json
if($preview.action -ne 'preview' -or $preview.type -ne 'export' -or $preview.file){throw 'snapshot request'}
$snapshot=@{request=$preview.request;result='preview';revision='one';counts=@{notes=2;turns=1;digest=0;callSummary=1;skipped=0}}
$script:activeId='two'
Receive-FileImport $snapshot
if($uiImportConfirm.IsEnabled){throw 'wrong account'}
$script:activeId='one'
Receive-FileImport $snapshot
if(!$uiImportConfirm.IsEnabled -or !$uiExportNotes.IsChecked -or $uiExportTurns.IsChecked -or
   $uiExportDigest.IsEnabled -or !$uiExportCall.IsEnabled -or $uiExportCall.IsChecked){throw 'unsafe selection'}
$uiExportNotes.IsChecked=$false
Update-ExportSelection
if($uiImportConfirm.IsEnabled){throw 'empty export'}
$uiExportTurns.IsChecked=$true
Update-ExportSelection
$script:path=[IO.Path]::Combine([IO.Path]::GetTempPath(),[IO.Path]::GetRandomFileName()+'.json')
function Get-ExportFile {return $script:path}
try{
  [void]$writer.GetStringBuilder().Clear()
  Save-MemoryExport
  $req=$writer.ToString()|ConvertFrom-Json
  if($req.action -ne 'apply' -or $req.sections.Count -ne 1 -or $req.sections[0] -ne 'turns' -or
     $req.revision -ne 'one' -or $req.file -or [IO.File]::Exists($script:path)){throw 'export request'}
  $payload=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"version":2,"notes":[]}'))
  Receive-FileImport @{request=$preview.request;result='ok';payload=$payload}
  if([IO.File]::Exists($script:path)){throw 'stale export wrote a file'}
  Receive-FileImport @{request=$req.request;result='ok';payload=$payload}
  if($script:importPanel -or ![IO.File]::Exists($script:path)){throw 'missing export'}
  Write-ExportFile @{file=$script:path;existed=$true} ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('updated')))
  if([IO.File]::ReadAllText($script:path) -cne 'updated'){throw 'overwrite'}
}finally{if([IO.File]::Exists($script:path)){[IO.File]::Delete($script:path)}}
$window.Close()
Write-Output 'editor-ok'
`;
    const out=spawnSync('powershell.exe',['-NoProfile','-NoLogo','-NonInteractive','-STA','-Command',check],
      {cwd:projectRoot,windowsHide:true,timeout:25000,encoding:'utf8'});
    assert.equal(out.status,0,out.stderr);assert.match(out.stdout,/editor-ok/);
  });

test('WPF enables a language-only edit in SelectionChanged, shows affected settings and keeps rejected drafts',
  {skip:process.platform!=='win32'},()=>{
    const check=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$dir=[IO.Path]::GetTempPath()
$markup=[IO.File]::ReadAllText((Resolve-Path 'desktop/panel.xaml').Path)
$window=[Windows.Markup.XamlReader]::Parse($markup)
foreach($node in ([xml]$markup).SelectNodes('//*[@Name]')){
    $n=$node.GetAttribute('Name')
    $control=$window.FindName($n)
    if($control){Set-Variable -Name "ui$n" -Value $control}
}
foreach($file in 'companions','memory-editor','imports','call-center'){
    . ([ScriptBlock]::Create([IO.File]::ReadAllText((Resolve-Path "desktop/$file.ps1").Path)))
}
$script:worker=[pscustomobject]@{StandardInput=[IO.StringWriter]::new()}
$script:connected=$true
$script:book=@(@{id='astra';name='Astra'})
$clip=[pscustomobject]@{id='iro';name='Iro'}
$script:slots.astra=@{menu=@{voices=@($clip,@{id='yun';name='云';language='zh'})};
    report=@{ttsJa='iro';ttsZh='iro';qqTtsJa='iro';qqTtsZh='@call'}}
$script:importPanel=@{kind='voiceEdit';worker=$script:worker;id='astra';revision='rev';ready=$true;clips=@{iro=$clip}}
[void]$uiVoiceEditList.Items.Add([pscustomobject]@{Tag='iro';Content='Iro'})
$uiVoiceEditList.SelectedIndex=0
if($uiVoiceEditLanguages.SelectedValue -ne 'both' -or $uiVoiceEditSave.IsEnabled){throw 'initial picker'}
$uiVoiceEditLanguages.SelectedValue='ja'
if(!$uiVoiceEditSave.IsEnabled -or $uiVoiceEditHint.Text -notmatch '中文改用「云」' -or
   $uiVoiceEditHint.Text -match '日语' -or $script:worker.StandardInput.ToString()){throw 'preview'}
$uiVoiceEditLanguages.SelectedValue='both'
if($uiVoiceEditSave.IsEnabled){throw 'unchanged'}
$uiVoiceEditLanguages.SelectedIndex=1
$uiVoiceEditName.Text='小云'
$uiVoiceEditSave.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Primitives.ButtonBase]::ClickEvent))
$sent=$script:worker.StandardInput.ToString()|ConvertFrom-Json
if($sent.operation -ne 'update' -or $sent.name -ne '小云' -or $sent.language -ne 'zh' -or $sent.voiceId -ne 'iro'){throw 'update'}
Receive-FileImport @{result='sameName';request=$sent.request}
if(!$uiVoiceEditSave.IsEnabled -or $uiVoiceEditLanguages.SelectedValue -ne 'zh' -or $uiVoiceEditName.Text -ne '小云'){throw 'lost draft'}
$window.Close()
Write-Output 'language-ok'
`;
    const result=spawnSync('powershell.exe',['-NoProfile','-NoLogo','-NonInteractive','-STA','-Command',check],
      {cwd:projectRoot,windowsHide:true,timeout:25000,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/language-ok/);
  });

test('WPF loads the official catalog without changing the draft and discards stale results on a provider switch',
  {skip:process.platform!=='win32'},()=>{
    const check=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$markup=[IO.File]::ReadAllText((Resolve-Path 'desktop/panel.xaml').Path)
$window=[Windows.Markup.XamlReader]::Parse($markup)
foreach($node in ([xml]$markup).SelectNodes('//*[@Name]')){
    $n=$node.GetAttribute('Name')
    $control=$window.FindName($n)
    if($control){Set-Variable -Name "ui$n" -Value $control}
}
function Write-State {}
$repo=(Get-Location).Path
$dir=Join-Path $repo 'tests\fixture-only'
$localRoot=$dir
. ([ScriptBlock]::Create([IO.File]::ReadAllText((Resolve-Path 'desktop/memory-editor.ps1').Path)))
. ([ScriptBlock]::Create([IO.File]::ReadAllText((Resolve-Path 'desktop/companions.ps1').Path)))
. ([ScriptBlock]::Create([IO.File]::ReadAllText((Resolve-Path 'desktop/companion-editor.ps1').Path)))
function Invoke-LocalCompanionCheck($request){return @{models=@()}}
$script:queries=0
function Start-CompanionHelper($request){
    $script:queries++
    $script:lastQuery=$request
    $script:deferred=[Threading.Tasks.TaskCompletionSource[string]]::new()
    return @{task=$script:deferred.Task;until=[datetime]::UtcNow.AddSeconds(10)}
}
$primary=New-CompanionRecord 'astra' 'Astra'
$primary.useEnv=$false
$primary.openaiKey='fixture'
$primary.model='keep-me'
$script:book=@($primary)
Open-CompanionEditor 'astra' $true
if($script:queries -ne 1 -or $script:lastQuery.credential -ne 'fixture'){throw 'missing lookup'}
$script:deferred.SetResult('{"ids":["general","voice"],"chatCount":1}')
Complete-CompanionLookup
if($script:profileDirty -or $uiCompanionModel.Text -ne 'keep-me' -or $uiCompanionModelChoices.Visibility -ne 'Collapsed'){throw 'changed draft'}
Show-CompanionModels
if($uiCompanionModels.Items.Count -ne 1){throw 'chat-first view'}
$uiCompanionSearch.Text='VoI'
if($uiCompanionModels.Items[0] -ne 'voice'){throw 'full search'}
Request-CompanionModels
$old=$script:deferred
$uiCompanionChatSource.SelectedValue='custom'
$uiCompanionCallSource.SelectedValue='custom'
$uiCompanionAuxSource.SelectedValue='custom'
$uiCompanionCustomProtocol.SelectedValue='chat'
$old.SetResult('{"ids":["stale"]}')
Complete-CompanionLookup
if($script:queries -ne 2 -or $script:catalogs.openai.job -or $script:catalogs.custom.ids.Count -or $script:catalogs.openai.ids -contains 'stale'){throw 'stale on switch'}
$uiCompanionEndpoint.Text='http://127.0.0.1:11434/v1'
$uiCompanionCustomKey.Password='alternate'
Complete-CompanionLookup
if($script:queries -ne 2){throw 'implicit custom request'}
Show-CompanionModels
if($script:lastQuery.credential -ne 'alternate' -or $script:lastQuery.protocol -ne 'chat'){throw 'wrong credential'}
$script:deferred.SetResult('{"ids":["local:one"]}')
Complete-CompanionLookup
if($uiCompanionModels.Items[0] -ne 'local:one'){throw 'manual query'}
$uiCompanionEndpoint.Text='http://127.0.0.1:11435/v1'
if($script:catalogs.custom.ids.Count -or $uiCompanionCustomKey.Password -or (Get-ProviderSecret custom)){throw 'stale custom key'}
$window.Close()
Write-Output 'models-ok'
`;
    const out=spawnSync('powershell.exe',['-NoProfile','-NoLogo','-NonInteractive','-STA','-Command',check],
      {cwd:projectRoot,windowsHide:true,timeout:25000,encoding:'utf8'});
    assert.equal(out.status,0,out.stderr);assert.match(out.stdout,/models-ok/);
  });

test('WPF saves caption and ASR models separately from TTS and refreshes hints per companion',
  {skip:process.platform!=='win32'},()=>{
    const check=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$markup=[IO.File]::ReadAllText((Resolve-Path 'desktop/panel.xaml').Path)
$window=[Windows.Markup.XamlReader]::Parse($markup)
foreach($node in ([xml]$markup).SelectNodes('//*[@Name]')){
    $n=$node.GetAttribute('Name')
    Set-Variable -Name "ui$n" -Value $window.FindName($n)
}
$tokens=$problems=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'desktop/panel.ps1').Path,[ref]$tokens,[ref]$problems)
if($problems){throw $problems[0].Message}
$helpers='Add-CallChoice','Set-CallChoices','Set-RvcChoices','Sync-CallOptions','Get-EditorValue','Send-Preference','Reset-PendingPreferences','Set-Available'
foreach($part in $ast.EndBlock.Statements){
    if(($part -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $part.Name -in $helpers) -or
       ($part -is [System.Management.Automation.Language.AssignmentStatementAst] -and $part.Left.Extent.Text -in '$script:rvcPickers','$script:allCallPickers','$script:timeInputs','$script:rvcInputs','$script:numberInputs') -or
       ($part -is [System.Management.Automation.Language.ForEachStatementAst] -and $part.Condition.Extent.Text -eq '$script:allCallPickers' -and $part.Extent.Text.Contains('Add_SelectionChanged'))){
        . ([scriptblock]::Create($part.Extent.Text))
    }
}
function Get-Companion {return @{chatSource='api'}}
function Update-QQControls {}
function Update-LiveButtons {}
function Update-BiliButtons {}
function Restore-Editing {Reset-PendingPreferences;Set-Available}
function Show-Feedback {}
function Update-RvcHint {}
. ([ScriptBlock]::Create([IO.File]::ReadAllText((Resolve-Path 'desktop/call-center.ps1').Path)))
function Update-QQVoiceHint {}
function Get-NativeName {}
function Sync-NativePicker {}
function Stop-VoiceSample {throw 'translator must not interrupt a voice preview'}
function Flush-Ui {
    [void]$window.Dispatcher.Invoke([Windows.Threading.DispatcherPriority]::Background,[Action]{})
}
$script:worker=@{StandardInput=[IO.StringWriter]::new()}
$script:connected=$script:hasReport=$true
$script:state='local'
$script:stats=@{captionModel='auto';topicsEnabled=$false;ttsJa='iro'}
$script:queuedPreferences=@{}
$script:rvcRanges=@{}
$menu=@{captionModels=('${JSON.stringify(captionMenu({protocol:'openai',model:'gpt-6-luna'}))}'|ConvertFrom-Json);voices=@(@{id='iro';name='Iro';language='ja';sha256=('a'*64)})}
Set-CallChoices $menu
Flush-Ui
if($uiCaptionModel.Items.Count -ne 4 -or $uiCaptionModel.SelectedItem.Tag -cne 'gpt-6-luna' -or
   $uiCaptionModel.SelectedItem.Content -cne 'API · GPT-6 Luna' -or $uiCaptionModelHint.Text -notmatch 'API'){throw 'missing default or hint'}
if($script:ttsChoices.ttsJa.Count -ne 1 -or $script:ttsChoices.ttsZh.Count -or $script:worker.StandardInput.ToString()){throw 'mixed voice choices or spontaneous change'}
$uiCaptionModel.SelectedValue='gpt-6.1-terra'
Flush-Ui
$command=ConvertFrom-Json $script:worker.StandardInput.ToString()
if($command.type -cne 'preference' -or $command.name -cne 'captionModel' -or $command.value -cne 'gpt-6.1-terra'){throw 'wrong preference'}
if(!$uiCaptionModelHint.Text -or $uiCaptionModelHint.Text -ne $uiCaptionModel.SelectedItem.ToolTip){throw 'stale selection hint'}
[void]$script:worker.StandardInput.GetStringBuilder().Clear()
Set-CallChoices $menu
if($uiCaptionModel.SelectedItem.Tag -ne $command.value){throw 'pending selection reset'}
Restore-Editing
$script:stats.captionModel=$command.value
Sync-CallOptions
if($uiCaptionModel.SelectedItem.Tag -cne 'gpt-6.1-terra' -or (Get-CallVoiceName 'ttsJa') -ne 'Iro'){throw 'wrong restored translator or voice'}
$script:stats.captionModel='auto'
$menu.captionModels='${JSON.stringify(captionMenu({callSource:'subscription',chatSource:'subscription'},{catalog:{models:[{id:'sub-lite',label:'Sub Lite'}]}}))}'|ConvertFrom-Json
Set-CallChoices $menu
Flush-Ui
if($uiCaptionModel.SelectedIndex -ne 0 -or $uiCaptionModelHint.Text -ne $menu.captionModels[0].hint -or $uiCaptionModel.SelectedItem.Content -cne '订阅 · GPT-6 Luna' -or
   $uiCaptionModel.SelectedItem.Tag -cne 'subscription:gpt-6-luna' -or $uiCaptionModelHint.Text -notmatch '订阅额度'){throw 'stale companion'}
if($script:worker.StandardInput.ToString()){throw 'menu refresh must not send a preference'}
$uiCaptionModel.SelectedValue='off'
Flush-Ui
$command=ConvertFrom-Json $script:worker.StandardInput.ToString()
if($command.name -cne 'captionModel' -or $command.value -cne 'off' -or $uiCaptionModelHint.Text -notmatch '原文'){throw '未关闭翻译'}
[void]$script:worker.StandardInput.GetStringBuilder().Clear()
Restore-Editing
$script:stats.captionModel='off'
Sync-CallOptions
if($uiCaptionModel.SelectedItem.Tag -cne 'off' -or (Get-CallVoiceName 'ttsJa') -ne 'Iro'){throw '未保留原文选择或声线'}
$script:stats.captionModel='gpt-6.1-terra'
Sync-CallOptions
Flush-Ui
if($uiCaptionModel.SelectedItem.IsEnabled -or $uiCaptionModelHint.Text -notmatch '重新选择'){throw 'silent provider switch'}
$uiCaptionModel.SelectedValue='subscription:sub-lite'
Flush-Ui
$command=ConvertFrom-Json $script:worker.StandardInput.ToString()
if($command.name -ne 'captionModel' -or $command.value -cne 'subscription:sub-lite' -or $uiCaptionModel.Items.Count -ne 3){throw 'replacement selection'}
[void]$script:worker.StandardInput.GetStringBuilder().Clear()
Restore-Editing
$script:stats.captionModel=$command.value
$script:localAsrCall=$true
$menu.ranges=@{asrPauseMs=@{min=100;max=5000;unit='毫秒'}}
$menu.engines=@{asr=$true;qwenAsr=$false}
Set-CallChoices $menu
Flush-Ui
if($uiCaptionSettings.Visibility -ne 'Visible' -or !$uiCaptionModel.IsEnabled -or $uiCaptionModel.SelectedItem.Tag -cne 'auto' -or
   $uiCaptionModel.Items.Count -ne 2 -or $uiCaptionMethod.Text -notmatch '一次生成.*记忆.*不额外调用翻译模型' -or
   $script:worker.StandardInput.ToString()){throw 'local caption menu'}
$script:localAsrCall=$false
Set-CallChoices $menu
Flush-Ui
if(!$uiCaptionModel.IsEnabled -or $uiCaptionModel.SelectedItem.Tag -ne 'subscription:sub-lite' -or
   $script:worker.StandardInput.ToString()){throw 'return to Live lost the previous translator'}
$script:localAsrCall=$true
Set-CallChoices $menu
foreach($value in 'off','auto'){
    $uiCaptionModel.SelectedValue=$value
    Flush-Ui
    $command=ConvertFrom-Json $script:worker.StandardInput.ToString()
    if($command.name -ne 'captionModel' -or $command.value -cne $value){throw 'local caption preference'}
    [void]$script:worker.StandardInput.GetStringBuilder().Clear()
    Restore-Editing
    $script:stats.captionModel=$value
    Set-CallChoices $menu
    if($uiCaptionModel.SelectedItem.Tag -cne $value -or $script:worker.StandardInput.ToString()){throw 'local caption reset'}
}
if($uiAsrModel.Items.Count -ne 3 -or $uiAsrModel.SelectedItem.Tag -ne 'sensevoice' -or
    $uiAsrModel.Items[1].IsEnabled -or $uiAsrModel.Items[1].ToolTip -notmatch '选 4 安装 Qwen3-ASR'){throw 'missing ASR installation state'}
[void]$uiAsrPauseMs.ApplyTemplate()
if($uiAsrPauseMs.Text -ne '600' -or $uiAsrPauseMs.Template.FindName('Unit',$uiAsrPauseMs).Text -ne '毫秒' -or
    $uiSenseLanguage.SelectedItem.Tag -ne 'zh'){throw 'default local ASR controls'}
$script:stats.asrPauseMs=601
$uiSenseLanguage.SelectedIndex=1
$command=ConvertFrom-Json $script:worker.StandardInput.ToString()
if($command.name -cne 'senseLanguage' -or $command.value -cne 'auto'){throw 'wrong SenseVoice language sent'}
[void]$script:worker.StandardInput.GetStringBuilder().Clear()
Restore-Editing
$script:stats.senseLanguage='auto'
$menu.engines.qwenAsr=$true
Set-CallChoices $menu
$uiAsrModel.SelectedIndex=2
Flush-Ui
$command=ConvertFrom-Json $script:worker.StandardInput.ToString()
if($command.name -cne 'asrModel' -or $command.value -cne 'auto' -or $uiAsrModelHint.Text -notmatch 'SenseVoice.*Qwen3-ASR'){throw 'ASR follow voice'}
[void]$script:worker.StandardInput.GetStringBuilder().Clear()
Restore-Editing
$script:stats.asrModel='auto'
Set-CallChoices $menu
if($uiAsrModel.SelectedItem.Tag -ne 'auto'){throw 'lost ASR follow voice'}
$uiAsrModel.SelectedIndex=1
Flush-Ui
$command=ConvertFrom-Json $script:worker.StandardInput.ToString()
if($command.type -cne 'preference' -or $command.name -cne 'asrModel' -or $command.value -cne 'qwen3-asr-0.6b-int8' -or
    $uiAsrModelHint.Text -notmatch 'CPU'){throw 'wrong ASR preference or hint'}
[void]$script:worker.StandardInput.GetStringBuilder().Clear()
Set-CallChoices $menu
if($uiAsrModel.SelectedItem.Tag -ne $command.value){throw 'pending ASR reset'}
Restore-Editing
$script:stats.asrModel=$command.value
$menu.engines.qwenAsr=$false
Set-CallChoices $menu
Flush-Ui
if($uiAsrModel.SelectedItem.Tag -ne $command.value -or $uiAsrModelHint.Text -notmatch '选 4 安装 Qwen3-ASR' -or
   !$uiAsrModel.Items[0].IsEnabled -or $script:worker.StandardInput.ToString()){throw 'missing model silently replaced'}
$uiAsrModel.SelectedIndex=0
$command=ConvertFrom-Json $script:worker.StandardInput.ToString()
if($command.name -cne 'asrModel' -or $command.value -cne 'sensevoice'){throw 'cannot switch back to SenseVoice'}
[void]$script:worker.StandardInput.GetStringBuilder().Clear()
Restore-Editing
$script:stats.asrModel='sensevoice'
Sync-CallOptions
if($uiSenseLanguage.SelectedItem.Tag -ne 'auto' -or $uiAsrPauseMs.Text -ne '601'){throw 'lost ASR settings'}
$script:stats=@{captionModel='auto';ttsJa='iro';topicsEnabled=$false}
Sync-CallOptions
if($uiSenseLanguage.SelectedItem.Tag -ne 'zh' -or $uiAsrPauseMs.Text -ne '600' -or
   $script:worker.StandardInput.ToString()){throw 'ASR controls leaked across profiles'}
$window.Close()
Write-Output 'captions-ok'
`;
    const out=spawnSync('powershell.exe',['-NoProfile','-NoLogo','-NonInteractive','-STA','-EncodedCommand',Buffer.from(check,'utf16le').toString('base64')],
      {cwd:projectRoot,windowsHide:true,timeout:25000,encoding:'utf8'});
    assert.equal(out.status,0,out.stderr);assert.match(out.stdout,/captions-ok/);
  });

test('WPF 自动断句开关和固定时间编辑按顺序保存，刷新与失败回滚不误发偏好',
  {skip:process.platform!=='win32'},()=>{
    const check=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$markup=[IO.File]::ReadAllText((Resolve-Path 'desktop/panel.xaml').Path)
$window=[Windows.Markup.XamlReader]::Parse($markup)
foreach($node in ([xml]$markup).SelectNodes('//*[@Name]')){
    $name=$node.GetAttribute('Name')
    Set-Variable -Name "ui$name" -Value $window.FindName($name)
}
# 加载实际保存事件、状态回显与可用性逻辑，不打开窗口或启动后台进程。
$tokens=$problems=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'desktop/panel.ps1').Path,[ref]$tokens,[ref]$problems)
if($problems){throw $problems[0].Message}
$helpers='Set-Available','Sync-Statistics','Sync-CallOptions','Receive-State','Set-PreferenceSwitch','Save-CallNumber',
    'Format-Count','Get-EditorValue','Send-Preference','Reset-PendingPreferences','Reject-Update'
foreach($part in $ast.EndBlock.Statements){
    $line=$part.Extent.Text
    if(($part -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $part.Name -in $helpers) -or
       $line -match '^\$script:(queuedPreferences|timeInputs|rvcInputs|rvcRanges|numberInputs|statNames|rvcStatNames|working)\+?=' -or
       ($part -is [System.Management.Automation.Language.ForEachStatementAst] -and
         ($line.Contains('Add_LostKeyboardFocus') -or $line.Contains('Set-PreferenceSwitch')))){
        . ([scriptblock]::Create($line))
    }
}
function Get-Companion {return @{chatSource='deepseek'}}
function Update-QQControls {}
function Update-LiveButtons {}
function Update-BiliButtons {}
function Update-Meter {}
function Update-RvcHint {}
function Get-NativeName {}
function Sync-NativePicker {}
function Get-CallVoiceName {}
function Sync-QQVoicePicker {}
function Update-QQVoiceHint {}
function Write-State {}
function Show-Feedback {}
$script:worker=@{StandardInput=[IO.StringWriter]::new()}
$script:connected=$script:localAsrCall=$true
$script:state='local'
$script:timeRanges=@{asrPauseMs=('${JSON.stringify(callRanges.asrPauseMs)}'|ConvertFrom-Json)}
function Receive-PauseReport([bool]$auto,[int]$ms){
    Receive-State @{type='preferences';calls=0;asrAutoPause=$auto;asrPauseMs=$ms;topicsEnabled=$false}
}
function Confirm-Preference($name,$value){
    $line=$script:worker.StandardInput.ToString().Trim()
    [void]$script:worker.StandardInput.GetStringBuilder().Clear()
    if(!$line -or $line.Contains([char]10)){throw "expected one command for $name"}
    $command=ConvertFrom-Json $line
    if($command.type -cne 'preference' -or $command.name -cne $name -or
        $command.value.GetType() -ne $value.GetType() -or $command.value -ne $value){throw "wrong preference $line"}
}
function Edit-Pause([string]$value){
    $uiAsrPauseMs.Text=$value
    $evt=[Windows.Input.KeyboardFocusChangedEventArgs]::new([Windows.Input.Keyboard]::PrimaryDevice,0,$uiAsrPauseMs,$uiAsrAutoPause)
    $evt.RoutedEvent=[Windows.Input.Keyboard]::LostKeyboardFocusEvent
    $uiAsrPauseMs.RaiseEvent($evt)
}
function Assert-Pause([bool]$auto,[bool]$editable,[string]$ms){
    $row=if($auto -or !$script:localAsrCall){'Collapsed'}else{'Visible'}
    if($uiAsrAutoPause.IsChecked -ne $auto -or $uiAsrFixedPauseRow.Visibility -ne $row -or
       $uiAsrPauseMs.IsEnabled -ne $editable -or $uiAsrPauseMs.Text -ne $ms){throw "wrong pause state at $step"}
    if($script:worker.StandardInput.ToString()){throw "unexpected write at $step"}
}
$step='initial'
Receive-PauseReport $true 600
Assert-Pause $true $false 600
if(!$uiAsrAutoPause.IsEnabled){throw 'automatic switch disabled'}
Edit-Pause 400
Assert-Pause $true $false 600
$step='switch off'
$uiAsrAutoPause.IsChecked=$false
Confirm-Preference 'asrAutoPause' $false
Assert-Pause $false $false 600
$step='refresh while saving'
Sync-Statistics
Set-Available
Assert-Pause $false $false 600
Receive-PauseReport $false 600
Assert-Pause $false $true 600
foreach($bad in '99','5001','500.5','300ms',''){
    $step="reject '$bad'"
    Edit-Pause $bad
    Assert-Pause $false $true 600
}
foreach($ms in 100,5000,601){
    $step="save $ms"
    Edit-Pause $ms
    Confirm-Preference 'asrPauseMs' $ms
    Receive-PauseReport $false $ms
    Assert-Pause $false $true $ms
}
$step='edit'
Edit-Pause 450
Confirm-Preference 'asrPauseMs' 450
$step='queue automatic while saving number'
$uiAsrAutoPause.IsChecked=$true
Assert-Pause $true $false 450
Receive-PauseReport $false 450
Confirm-Preference 'asrAutoPause' $true
Assert-Pause $true $false 450
Receive-PauseReport $true 450
Assert-Pause $true $false 450
$step='restore fixed'
$uiAsrAutoPause.IsChecked=$false
Confirm-Preference 'asrAutoPause' $false
Receive-PauseReport $false 450
Assert-Pause $false $true 450
$step='rollback'
$uiAsrAutoPause.IsChecked=$true
Confirm-Preference 'asrAutoPause' $true
Receive-State @{type='preferenceError';reason='storage'}
Assert-Pause $false $true 450
$step='change route'
$script:localAsrCall=$false
Set-Available
if($uiAsrAutoPause.IsEnabled){throw 'non-local switch enabled'}
Assert-Pause $false $false 450
$step='new companion'
$script:localAsrCall=$true
Receive-State @{type='preferences';calls=0;topicsEnabled=$false}
Assert-Pause $true $false 600
$window.Close()
Write-Output 'pause-ok'
`;
    const out=spawnSync('powershell.exe',['-NoProfile','-NoLogo','-NonInteractive','-STA','-EncodedCommand',Buffer.from(check,'utf16le').toString('base64')],
      {cwd:projectRoot,windowsHide:true,timeout:25000,encoding:'utf8'});
    assert.equal(out.status,0,out.stderr);assert.match(out.stdout,/pause-ok/);
  });

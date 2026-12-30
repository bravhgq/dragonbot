import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {projectRoot} from '../../src/paths.mjs';

test('network proxy is bound to the settings page, dispatcher and panel shutdown',()=>{
  const panel=readFileSync(join(projectRoot,'desktop','panel.ps1'),'utf8');
  assert.match(panel,/Join-Path \$root 'subscription-proxy\.ps1'/);
  assert.match(panel,/if\(\$name -eq 'Settings' -and \$reset\)\{\s*Read-AutoStart\s+Read-SubscriptionProxy/);
  assert.match(panel,/\$timer\.Add_Tick\(\{\s*try\{\s*Complete-SubscriptionProxy/);
  assert.match(panel,/\$timer\.Stop\(\)\s+Stop-SubscriptionProxy/);
});

test('the WPF proxy editor routes each service and tests only the chosen draft target without contacting providers',
  {skip:process.platform!=='win32'},()=>{
    const script=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$markup=[IO.File]::ReadAllText((Resolve-Path 'desktop/panel.xaml').Path)
$window=[Windows.Markup.XamlReader]::Parse($markup)
foreach($node in ([xml]$markup).SelectNodes('//*[@Name]')){
    $name=$node.GetAttribute('Name')
    $control=$window.FindName($name)
    if($control){Set-Variable -Name ('ui'+$name) -Value $control}
}
$script:requests=@()
function Start-CompanionHelper($request){
    if($script:missing){throw 'runtime'}
    $script:requests+=$request
    $script:reply=[Threading.Tasks.TaskCompletionSource[string]]::new()
    $script:child=[pscustomobject]@{HasExited=$false;disposed=$false;killed=$false}
    $child|Add-Member ScriptMethod Kill {$this.killed=$true}
    $child|Add-Member ScriptMethod Dispose {$this.disposed=$true}
    return @{process=$child;task=$reply.Task;until=[datetime]::UtcNow.AddSeconds(16)}
}
function Finish-Request($result){
    $child.HasExited=$true
    $reply.SetResult(($result|ConvertTo-Json -Depth 8 -Compress))
    Complete-SubscriptionProxy
    if(!$child.disposed -or $child.killed -or $script:proxyJob -or !$uiProxyTest.IsEnabled -or !$uiProxySave.IsEnabled -or !$uiProxyTarget.IsEnabled){throw 'cleanup'}
}
function Click-Button($button){
    $button.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Primitives.ButtonBase]::ClickEvent))
}
. ([ScriptBlock]::Create([IO.File]::ReadAllText((Resolve-Path 'desktop/subscription-proxy.ps1').Path)))
if($requests.Count -or !$uiProxyAuto.IsChecked -or $uiProxyField.Visibility -ne 'Collapsed'){throw 'not lazy'}
if($markup -notmatch '网络代理' -or $markup -notmatch 'Text="未勾选的服务将直连。"'){throw 'scope notice'}
if(!$uiProxySubscription.IsChecked -or !$uiProxyApi.IsChecked -or $uiProxyDeepSeek.IsChecked -or $uiProxyCustom.IsChecked){throw 'defaults'}
if($uiProxyTarget.SelectedValue -ne 'subscription' -or $uiProxyTarget.Items.Count -ne 2){throw 'targets'}
if($uiProxyNotice.Text -ne '检测会发送固定短句，消耗少量订阅额度。'){throw 'missing notice'}
$script:missing=$true
Read-SubscriptionProxy
if($uiProxyStatus.Text -notmatch 'Node.js' -or $script:proxyJob){throw 'missing runtime'}
$script:missing=$false
Read-SubscriptionProxy
Complete-SubscriptionProxy
if($requests.Count -ne 1 -or $requests[0].action -ne 'proxyRead' -or $requests[0].Count -ne 1 -or $uiProxyTest.IsEnabled){throw 'unexpected read'}
Finish-Request @{ok=$true;source='system';proxy=@{mode='auto';address='sensitive.invalid:1234'}}
if($uiProxyStatus.Text -notmatch '系统代理' -or $uiProxyAddress.Text -or $uiProxyStatus.Text -match 'sensitive'){throw 'automatic address exposed'}

Read-SubscriptionProxy
$uiProxyManual.IsChecked=$true
$uiProxyAddress.Text='localhost:8080'
Finish-Request @{ok=$true;proxy=@{mode='off'};source='off'}
Read-SubscriptionProxy
if($requests.Count -ne 2 -or $uiProxyField.Visibility -ne 'Visible' -or $uiProxyAddress.Text -ne 'localhost:8080'){throw 'read overwrote draft'}
foreach($bad in '','http://user:pass@host:1234','socks5://localhost:1080','https://localhost','localhost:0','host:65536','host:80/path'){
    $uiProxyAddress.Text=$bad
    Click-Button $uiProxySave
    Click-Button $uiProxyTest
    if($requests.Count -ne 2 -or $uiProxyStatus.Text -notmatch '端口'){throw 'invalid address sent'}
}
$uiProxyAddress.Text=' 127.0.0.1:7890 '
Click-Button $uiProxyTest
Click-Button $uiProxySave
$request=$requests[-1]
if($requests.Count -ne 3 -or $request.action -ne 'proxyTest' -or $request.Count -ne 3 -or $request.target -ne 'subscription' -or
   $request.proxy.mode -ne 'manual' -or $request.proxy.address -cne '127.0.0.1:7890' -or $uiProxySave.IsEnabled -or
   $script:proxyJob.until -lt [datetime]::UtcNow.AddSeconds(30)){throw 'test request'}
$scope=$request.proxy.services
if($scope.Count -ne 4 -or !$scope.subscription -or !$scope.api -or $scope.deepseek -or $scope.custom){throw 'default scope'}
$uiProxyAddress.Text='https://[::1]:443'
Finish-Request @{ok=$true;source='manual';ms=87;proxy=$request.proxy}
if($uiProxyStatus.Text -match '成功|87' -or $uiProxyAddress.Text -ne 'https://[::1]:443'){throw 'stale test'}
Click-Button $uiProxyTest
Finish-Request @{ok=$true;source='manual';ms=125;proxy=$requests[-1].proxy}
if($uiProxyStatus.Text -notmatch '成功.*125.*未保存' -or 'proxySave' -in $requests.action){throw 'test changed settings'}
Click-Button $uiProxySave
if($requests[-1].action -ne 'proxySave' -or $requests[-1].proxy.address -ne 'https://[::1]:443' -or $requests[-1].ContainsKey('target')){throw 'save request'}
Finish-Request @{ok=$false;reason='storage'}
if($uiProxyStatus.Text -notmatch '读写' -or !$script:proxyDirty -or $uiProxyAddress.Text -ne 'https://[::1]:443'){throw 'lost draft'}
$uiProxySubscription.IsChecked=$false
$uiProxyDeepSeek.IsChecked=$true
$uiProxyOff.IsChecked=$true
Click-Button $uiProxySave
if($requests[-1].proxy.address -or $requests[-1].proxy.mode -ne 'off'){throw 'retained hidden proxy'}
Finish-Request @{ok=$true;proxy=$requests[-1].proxy;source='off'}
if($uiProxyStatus.Text -notmatch '已保存.*直连' -or $uiProxyAddress.Text -or $script:proxyDirty -or $uiProxyScope.IsEnabled -or
   $uiProxySubscription.IsChecked -or !$uiProxyDeepSeek.IsChecked){throw 'save state'}
Read-SubscriptionProxy
Finish-Request @{ok=$true;proxy=@{mode='manual';address='http://127.0.0.1:8123'};source='manual'}
if(!$uiProxyManual.IsChecked -or $uiProxyAddress.Text -ne 'http://127.0.0.1:8123' -or $script:proxyDirty){throw 'saved manual address'}
if(!$uiProxyScope.IsEnabled -or !$uiProxySubscription.IsChecked -or !$uiProxyApi.IsChecked -or $uiProxyDeepSeek.IsChecked -or $uiProxyCustom.IsChecked){throw 'legacy defaults'}
Read-SubscriptionProxy
Finish-Request @{ok=$true;proxy=@{mode='off';services=@{api='false'}};source='off'}
if(!$uiProxyManual.IsChecked -or !$uiProxyApi.IsChecked -or $uiProxyStatus.Text -notmatch '有效结果'){throw 'malformed scope'}
Read-SubscriptionProxy
Finish-Request @{ok=$true;proxy=@{mode='manual';address='http://user:private@localhost:8080'};source='manual'}
if($uiProxyStatus.Text -match 'private' -or $uiProxyAddress.Text -ne 'http://127.0.0.1:8123'){throw 'malformed response exposed'}
$uiProxyAddress.Text='localhost:4567'
Click-Button $uiProxySave
$uiProxyAuto.IsChecked=$true
Finish-Request @{ok=$true;proxy=@{mode='manual';address='http://localhost:4567'};source='manual'}
if(!$uiProxyAuto.IsChecked -or !$script:proxyDirty -or $uiProxyStatus.Text -notmatch '尚未保存'){throw 'stale save'}
Click-Button $uiProxyTest
if($requests[-1].proxy.mode -ne 'auto' -or $requests[-1].proxy.address){throw 'auto test'}
Finish-Request @{ok=$false;reason='connection';source='env'}
if($uiProxyStatus.Text -notmatch '环境变量.*连接失败'){throw 'network feedback'}
Click-Button $uiProxyTest
Finish-Request @{ok=$false;reason='connection';source='unsupported'}
if($uiProxyStatus.Text -notmatch '未能识别系统代理'){throw 'unrecognized route'}
Click-Button $uiProxyTest
Finish-Request @{ok=$false;reason='unsupported';source='system'}
if($uiProxyStatus.Text -notmatch 'Codex.*订阅权限'){throw 'unsupported request'}
Click-Button $uiProxyTest
Finish-Request @{ok=$false;reason='format';source='direct'}
if($uiProxyStatus.Text -notmatch '有效的 Codex 回复'){throw 'invalid reply'}

$uiProxyApi.IsChecked=$false
$uiProxyCustom.IsChecked=$true
Click-Button $uiProxySave
$scope=$requests[-1].proxy.services
if(!$scope.subscription -or $scope.api -or $scope.deepseek -or !$scope.custom){throw 'independent service choices'}
foreach($value in $scope.Values){if($value -isnot [bool]){throw 'non-boolean scope'}}
Finish-Request @{ok=$true;proxy=$requests[-1].proxy;source='system'}
$before=$requests.Count
$uiProxyTarget.SelectedValue='api'
if($script:proxyDirty -or $requests.Count -ne $before -or $uiProxyNotice.Text -notmatch '直连.*HTTPS.*不发送密钥.*不调用模型' -or
   $uiProxyNotice.Text -match '订阅额度' -or $uiProxyTest.ToolTip -match 'Codex'){throw 'API notice'}
Click-Button $uiProxyTest
if($requests[-1].target -ne 'api' -or $requests[-1].proxy.services.api -or $uiProxyTarget.IsEnabled){throw 'API test ignored scope'}
Finish-Request @{ok=$true;proxy=$requests[-1].proxy;source='off';ms=47}
if($uiProxyStatus.Text -notmatch 'OpenAI API.*网络可达.*未验证密钥.*应用直连.*47' -or $script:proxyDirty){throw 'API success'}
$uiProxyTarget.SelectedValue='subscription'
if($uiProxyStatus.Text -match '可达' -or $uiProxyNotice.Text -notmatch '订阅额度' -or $script:proxyDirty){throw 'stale API success'}
Click-Button $uiProxyTest
$uiProxySubscription.IsChecked=$false
Finish-Request @{ok=$true;proxy=$requests[-1].proxy;source='system';ms=91}
if($uiProxyStatus.Text -match '成功|91' -or !$script:proxyDirty -or $uiProxyNotice.Text -notmatch '直连'){throw 'stale scope result'}
$uiProxyCustom.IsChecked=$false
Click-Button $uiProxySave
Finish-Request @{ok=$true;proxy=$requests[-1].proxy;source='system'}
if($uiProxyStatus.Text -notmatch '未勾选服务.*直连'){throw 'empty scope'}
Read-SubscriptionProxy
Finish-Request @{ok=$true;source='env';proxy=@{mode='auto';services=@{subscription=$false;api=$true;deepseek=$true;custom=$false}}}
if($uiProxySubscription.IsChecked -or !$uiProxyApi.IsChecked -or !$uiProxyDeepSeek.IsChecked -or $uiProxyCustom.IsChecked -or
   $script:proxyDirty -or $uiProxyStatus.Text -notmatch '环境变量'){throw 'service read'}
$uiProxyTarget.SelectedValue='api'
Click-Button $uiProxyTest
if(!$requests[-1].proxy.services.api -or $requests[-1].target -ne 'api' -or $uiProxyNotice.Text -match '直连'){throw 'API proxy draft'}
Finish-Request @{ok=$false;reason='connection';source='env'}
if($uiProxyStatus.Text -notmatch '环境变量.*连接失败'){throw 'API connection failure'}
$uiProxyTarget.SelectedIndex=-1
$before=$requests.Count
Click-Button $uiProxyTest
if($requests.Count -ne $before){throw 'no paid fallback for missing target'}
$uiProxyTarget.SelectedValue='subscription'
Click-Button $uiProxyTest
$script:proxyJob.until=[datetime]::UtcNow.AddSeconds(-1)
Complete-SubscriptionProxy
if(!$child.killed -or !$child.disposed -or $uiProxyStatus.Text -notmatch '超时'){throw 'timeout'}
Click-Button $uiProxyTest
Stop-SubscriptionProxy
if(!$child.killed -or !$child.disposed -or $script:proxyJob){throw 'shutdown'}

# 编辑严格模式时要明确保存 true/false，并保留首次读取前的既有策略。
$script:proxyDirty=$false
Read-SubscriptionProxy
Finish-Request @{ok=$true;source='manual';proxy=@{mode='manual';address='http://127.0.0.2:8124';strictSubscription=$true}}
if(!$uiProxyStrict.IsChecked -or !$uiProxyChooseProgram.IsEnabled -or $uiProxyLauncher.Visibility -ne 'Visible' -or $uiProxyNotice.Text -notmatch '只走代理'){throw 'strict read'}
$uiProxyOff.IsChecked=$true
$before=$requests.Count
Click-Button $uiProxyTest
Click-Button $uiProxySave
if($requests.Count -ne $before -or $uiProxyStatus.Text -notmatch '只走代理'){throw 'strict direct'}
$uiProxyStrict.IsChecked=$false
Click-Button $uiProxySave
if(!$requests[-1].proxy.ContainsKey('strictSubscription') -or $requests[-1].proxy.strictSubscription -ne $false){throw 'strict disable'}
Finish-Request @{ok=$true;source='off';proxy=$requests[-1].proxy}
$uiProxyManual.IsChecked=$true
$uiProxyAddress.Text='proxy.example.org:3210'
$uiProxyStrict.IsChecked=$true
if($uiProxyChooseProgram.IsEnabled){throw 'remote launcher'}
$uiProxyAddress.Text='localhost:3210'
if(!$uiProxyChooseProgram.IsEnabled){throw 'local launcher'}
$dir='C:\example'
$script:proxyProgram=@{version=1;path='C:\example\client.exe';sha256=('A'*64)}
$script:proxyProgramDirty=$true
function Save-Login($data,$where){$script:saved=$data;$script:location=$where}
Click-Button $uiProxyTest
if(!$requests[-1].proxy.strictSubscription -or ($requests[-1]|ConvertTo-Json -Depth 8) -match 'client.exe|sha256'){throw 'test privacy'}
Finish-Request @{ok=$true;source='manual';ms=100;proxy=$requests[-1].proxy}
if($script:saved){throw 'test saved launcher'}
Click-Button $uiProxySave
if(!$requests[-1].proxy.strictSubscription -or ($requests[-1]|ConvertTo-Json -Depth 8) -match 'client.exe|sha256'){throw 'save privacy'}
Finish-Request @{ok=$true;source='manual';proxy=$requests[-1].proxy}
if($script:saved.path -ne 'C:\example\client.exe' -or $script:location -ne 'C:\example\subscription-proxy-app.dpapi'){throw 'launcher storage'}
Click-Button $uiProxyClearProgram
Click-Button $uiProxySave
Finish-Request @{ok=$true;source='manual';proxy=$requests[-1].proxy}
if($script:saved.path -or $uiProxyClearProgram.IsEnabled){throw 'clear launcher'}
$window.Close()
Write-Output 'proxy-ui-ok'
`;
    const result=spawnSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-STA','-Command',script],
      {cwd:projectRoot,windowsHide:true,encoding:'utf8',timeout:25000});
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/proxy-ui-ok/);
  });

test('代理联动校验本机程序路径、文件指纹和回环监听地址', {skip:process.platform!=='win32'},()=>{
  const script=String.raw`
$ErrorActionPreference='Stop'
$src=[IO.File]::ReadAllText((Resolve-Path 'desktop/subscription-proxy.ps1').Path)
. ([ScriptBlock]::Create($src.Substring(0,$src.IndexOf('function Set-ProxyStatus'))))
foreach($bad in 'http://user:secret@localhost:8080','proxy.example.org:1234','127.0.0.1:1234/','localhost:65536','localhost:0','http://127.0.0.256:1234','[::2]:1234','192.168.2.7:1080'){
    if(Get-ProxyListener $bad){throw 'not a local proxy'}
}
if((Get-ProxyListener 'https://[::1]:321').port -ne 321 -or (Get-ProxyListener 'localhost:4321').addresses.Length -ne 2){throw 'local proxy'}
$tcp=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
try{
    $tcp.Start()
    $listener=Get-ProxyListener ('127.0.0.1:'+$tcp.LocalEndpoint.Port)
    if(!(Test-DragonSubscriptionListener $listener)){throw 'listen'}
}finally{$tcp.Stop()}
$exe=Join-Path $env:WINDIR 'System32\cmd.exe'
$hash=Get-ProxyProgramHash $exe
if($hash -notmatch '^[a-f0-9]{64}$'){throw 'bad hash'}
foreach($bad in 'server.exe','\\example.org\shared\client.exe','C:\tool.cmd','file://remote.exe','C:\tool.exe -flag'){
    $blocked=$false
    try{Get-ProxyProgramHash $bad}catch{$blocked=$true}
    if(!$blocked){throw 'unsafe path'}
}
if(Test-ApprovedProxyProgram @{path=$exe;sha256=('A'*64)}){throw 'changed executable'}
if(!(Test-ApprovedProxyProgram @{path=$exe;sha256=$hash})){throw 'trusted executable'}
Write-Output 'proxy-launcher-ok'
`;
  const result=spawnSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
    {cwd:projectRoot,windowsHide:true,encoding:'utf8',timeout:20000});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/proxy-launcher-ok/);
});

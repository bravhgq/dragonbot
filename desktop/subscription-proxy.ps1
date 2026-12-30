# This draft belongs to the installation, independent of the selected companion.
$script:proxyJob=$null
$script:proxyDirty=$false
$script:proxySync=$false
$script:proxyServices=@{
    subscription=$uiProxySubscription;api=$uiProxyApi;deepseek=$uiProxyDeepSeek;custom=$uiProxyCustom
}

# 程序路径和指纹只由本机选取，不从可拷贝的代理地址配置或模型回复读取。
$script:proxyProgram=$null
$script:proxyProgramDirty=$false
$script:proxyProgramProblem=''
$script:proxyStrictEdited=$false
function Get-ProxyListener([string]$address){
    if($address.Trim() -notmatch '^(?:https?://)?(localhost|127(?:\.[0-9]{1,3}){3}|\[::1\]):([0-9]{1,5})$'){return}
    $node=$Matches[1];$port=[int]$Matches[2]
    if($port -lt 1 -or $port -gt 65535){return}
    if($node -eq 'localhost'){$addresses=@([Net.IPAddress]::Loopback,[Net.IPAddress]::IPv6Loopback)}
    else{
        try{$ip=[Net.IPAddress]::Parse($node.Trim('[',']'))}catch{return}
        if(![Net.IPAddress]::IsLoopback($ip)){return}
        $addresses=@($ip)
    }
    return @{addresses=$addresses;port=$port}
}
function Test-DragonSubscriptionListener($listener){
    foreach($ip in $listener.addresses){
        $tcp=$null
        try{
            $tcp=[Net.Sockets.TcpClient]::new($ip.AddressFamily)
            if($tcp.ConnectAsync($ip,[int]$listener.port).Wait(250) -and $tcp.Connected){return $true}
        }catch{}finally{if($tcp){$tcp.Dispose()}}
    }
    return $false
}
function Get-ProxyProgramHash([string]$path){
    if($path -notmatch '^[A-Za-z]:\\[^:*?"/<>|]+\.exe$' -or [IO.Path]::GetFullPath($path) -cne $path){throw 'path'}
    $drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
    if($drive.DriveType -ne 'Fixed'){throw 'drive'}
    $file=[IO.FileInfo]::new($path)
    if(!$file.Exists){throw 'missing'}
    if($file.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'link'}
    for($entry=$file.Directory;$entry;$entry=$entry.Parent){
        if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'link'}
    }
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash
}
function Test-ApprovedProxyProgram($program){
    return (Get-ProxyProgramHash $program.path) -eq $program.sha256
}
function Start-DragonLoginProxy {
    try{
        $appFile=Join-Path $dir 'subscription-proxy-app.dpapi'
        if([IO.File]::Exists($appFile)){
            $program=Read-Login $appFile
            if($program.version -ne 1){throw 'format'}
            if($program.path){
                if($program.path -isnot [string] -or $program.sha256 -notmatch '^[0-9a-f]{64}$'){throw 'format'}
                $script:proxyProgram=$program
            }
        }
    }catch{$script:proxyProgramProblem='无法读取代理程序，请重新选择或取消联动。';return}
    try{
        $proxyFile=Join-Path $dir 'subscription-proxy.json'
        if(![IO.File]::Exists($proxyFile)){return}
        $cfg=[IO.File]::ReadAllText($proxyFile)|ConvertFrom-Json
        if($cfg.mode -cne 'manual' -or ($cfg.services -and $true -notin $cfg.services.psobject.properties.Value)){return}
        $listener=Get-ProxyListener $cfg.address
        if(!$listener){return}
        if(!$script:proxyProgram -and !($Background -and $cfg.strictSubscription -eq $true -and (!$cfg.services -or $cfg.services.subscription))){return}
        if(Test-DragonSubscriptionListener $listener){return}
        if($script:proxyProgram){
            $exe=$script:proxyProgram.path
            if(!(Test-ApprovedProxyProgram $script:proxyProgram)){
                $script:proxyProgramProblem='代理程序已变更，未启动。确认更新来源后请重新选择。'
                return
            }
            $processName=[WildcardPattern]::Escape([IO.Path]::GetFileNameWithoutExtension($exe))
            $running=Get-Process -Name $processName -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $exe}
            if(!$running){
                Start-Process -FilePath $exe -WorkingDirectory ([IO.Path]::GetDirectoryName($exe)) -WindowStyle Hidden -ErrorAction Stop
            }
        }
        $until=[datetime]::UtcNow.AddSeconds(12)
        do{
            Start-Sleep -Milliseconds 300
            if(Test-DragonSubscriptionListener $listener){return}
        }while([datetime]::UtcNow -lt $until)
        $script:proxyProgramProblem='代理端口暂未就绪，请确认程序已启动并核对端口。'
    }catch{
        # 启动失败时保留原设置，订阅是否可连接仍由严格代理策略控制。
        $script:proxyProgramProblem='代理程序无法启动，请核对程序和端口后重新选择。'
    }
}
function Update-ProxyLauncher {
    $local=$uiProxyManual.IsChecked -and (Get-ProxyListener $uiProxyAddress.Text)
    $selected=[bool]$script:proxyProgram
    $uiProxyLauncher.Visibility=if($uiProxyManual.IsChecked -or $selected -or $script:proxyProgramProblem){'Visible'}else{'Collapsed'}
    $uiProxyChooseProgram.IsEnabled=$local
    $uiProxyClearProgram.IsEnabled=$selected -or $script:proxyProgramProblem
    $uiProxyProgramName.Text=if($selected){[IO.Path]::GetFileName($script:proxyProgram.path)}else{'可选 · 未选择代理程序'}
    $uiProxyProgramName.ToolTip=if($selected){$script:proxyProgram.path}else{$null}
    $uiProxyProgramHint.Text=if($script:proxyProgramProblem){$script:proxyProgramProblem}
        elseif(!$local){'仅手动填写本机回环地址后可联动，例如 127.0.0.1:7890。其他模式不启动程序。'}
        else{'保存后，下次打开 DragonBot 时若本机代理端口未就绪，会启动所选程序。请仅选择信任的程序，更新后需重新选择。'}
}
function Select-ProxyProgram {
    $dialog=[Microsoft.Win32.OpenFileDialog]::new()
    $dialog.Title='选择信任的本机代理程序'
    $dialog.Filter='Windows 应用程序 (*.exe)|*.exe'
    $dialog.CheckFileExists=$true
    if(!$dialog.ShowDialog($window)){return}
    try{
        $hash=Get-ProxyProgramHash $dialog.FileName
        $script:proxyProgram=@{version=1;path=$dialog.FileName;sha256=$hash}
        $script:proxyProgramProblem=''
        $script:proxyProgramDirty=$true
        Edit-SubscriptionProxy
    }catch{Set-ProxyStatus '请选择本机固定磁盘上的 .exe 程序，不支持网络路径或链接。' $true}
}

function Set-ProxyStatus([string]$message,[bool]$problem=$false){
    $script:proxyTestShown=$script:proxyJob.action -eq 'proxyTest'
    $uiProxyStatus.Text=$message
    $uiProxyStatus.Foreground=if($problem){'#AA4051'}else{'#6553B5'}
}
function Update-ProxyNotice {
    # WPF may update SelectedValue only after SelectionChanged has fired.
    $target=$uiProxyTarget.SelectedItem.Tag
    if($target -notin 'subscription','api'){return}
    $prefix=if($uiProxyOff.IsChecked -or !$script:proxyServices[$target].IsChecked){'本次在应用内直连。'}else{''}
    if($target -eq 'subscription' -and $uiProxyStrict.IsChecked){
        $prefix=if($prefix){'订阅必须走代理，当前设置会阻止连接。'}else{'订阅只走代理。'}
    }
    if($target -eq 'api'){
        $uiProxyNotice.Text=$prefix+'仅检测 HTTPS 连接，不发送密钥、不调用模型，也不会保存设置。'
        $uiProxyTest.ToolTip='使用当前设置检查 OpenAI API 是否可达，不发送密钥。'
    }else{
        $uiProxyNotice.Text=$prefix+'检测会发送固定短句，消耗少量订阅额度。'
        $uiProxyTest.ToolTip='使用当前设置向 Codex 发送「请只回复 OK」'
    }
}
function Test-ProxyAddress([string]$address){
    # Never send credentials to the helper or render them from a malformed reply.
    if($address.Length -gt 300 -or $address -notmatch '^(?:https?://)?(?:\[[a-f0-9:.]+\]|[a-z0-9.-]+):([0-9]{1,5})$'){return $false}
    $port=[int]$Matches[1]
    return $port -ge 1 -and $port -le 65535
}
function Edit-SubscriptionProxy {
    $uiProxyField.Visibility=if($uiProxyManual.IsChecked){'Visible'}else{'Collapsed'}
    $uiProxyScope.IsEnabled=!$uiProxyOff.IsChecked
    $uiProxyScopeNotice.Text=if($uiProxyStrict.IsChecked){'订阅只走代理。若代理不可用，订阅连接将停止。其他未勾选的服务直连。'}else{'未勾选的服务将直连。'}
    Update-ProxyLauncher
    Update-ProxyNotice
    if($script:proxySync){return}
    $script:proxyDirty=$true
    if($script:proxyJob){
        $script:proxyJob.edited=$true
        Set-ProxyStatus '设置已修改，上一项操作结束后即可保存。'
    }else{Set-ProxyStatus '设置已修改，尚未保存。'}
}
function Read-SubscriptionProxy {
    if(!$script:proxyDirty){Start-SubscriptionProxy 'proxyRead'}
}
function Start-SubscriptionProxy([string]$action){
    if($script:proxyJob -or $script:quitting){return}
    $request=@{action=$action}
    if($action -ne 'proxyRead'){
        $mode=if($uiProxyManual.IsChecked){'manual'}elseif($uiProxyOff.IsChecked){'off'}else{'auto'}
        $address=if($mode -eq 'manual'){$uiProxyAddress.Text.Trim()}else{''}
        if($mode -eq 'manual' -and !(Test-ProxyAddress $address)){
            Set-ProxyStatus '请填写带端口的 HTTP(S) 代理地址，不含账号和密码。' $true
            return
        }
        $services=@{}
        foreach($key in $script:proxyServices.Keys){$services[$key]=[bool]$script:proxyServices[$key].IsChecked}
        $request.proxy=@{mode=$mode;address=$address;services=$services}
        # 初次读取被编辑打断时，只有用户明确改过此开关才传递关闭指令。
        if($uiProxyStrict.IsChecked -or $script:proxyStrictEdited){
            $request.proxy.strictSubscription=[bool]$uiProxyStrict.IsChecked
        }
        if($uiProxyStrict.IsChecked){
            if(($action -eq 'proxySave' -or [string]$uiProxyTarget.SelectedItem.Tag -eq 'subscription') -and ($mode -eq 'off' -or !$services.subscription)){
                Set-ProxyStatus '本机订阅只走代理，请勾选订阅并选择手动或自动代理。' $true
                return
            }
        }
        if($action -eq 'proxyTest'){
            $request.target=[string]$uiProxyTarget.SelectedItem.Tag
            if($request.target -notin 'subscription','api'){Set-ProxyStatus '请先选择检测目标。' $true;return}
        }
    }
    try{
        $job=Start-CompanionHelper $request
    }catch{
        if($_.Exception.Message -eq 'runtime'){Set-ProxyStatus '未找到 Node.js，请先安装基础环境。' $true}
        else{Set-ProxyStatus '无法启动代理设置工具，请检查安装文件。' $true}
        return
    }
    $script:proxyJob=$job
    $job.action=$action
    if($action -eq 'proxyTest'){
        $job.target=$request.target
        $job.until=[datetime]::UtcNow.AddSeconds(55)
        $uiProxyTarget.IsEnabled=$false
    }
    $uiProxySave.IsEnabled=$false
    $uiProxyTest.IsEnabled=$false
    $label=switch($action){
        'proxyRead' {'正在读取代理设置…'}
        'proxySave' {'正在保存代理设置…'}
        'proxyTest' {"正在检测 $($uiProxyTarget.SelectedItem.Content) 连接…"}
    }
    Set-ProxyStatus $label
}
function Stop-SubscriptionProxy {
    $job=$script:proxyJob
    $script:proxyJob=$null
    if(!$job){return}
    try{if(!$job.process.HasExited){$job.process.Kill()}}catch{}
    $job.process.Dispose()
    $uiProxyTarget.IsEnabled=$true
    $uiProxySave.IsEnabled=$true
    $uiProxyTest.IsEnabled=$true
}
function Complete-SubscriptionProxy {
    $job=$script:proxyJob
    if(!$job -or (!$job.task.IsCompleted -and [datetime]::UtcNow -lt $job.until)){return}
    try{
        # Editing during a read, save or test invalidates its result, even if
        # the user has since switched back to the same mode.
        if($job.edited){
            if($script:proxyDirty){Set-ProxyStatus '设置已修改，尚未保存。'}
            else{Set-ProxyStatus '检测目标已更改，请重新检测。'}
            return
        }
        if(!$job.task.IsCompleted){Set-ProxyStatus '操作超时，请稍后重试。' $true;return}
        $result=$job.task.Result|ConvertFrom-Json
        $route=switch($result.source){
            'system' {'系统代理'}
            'env' {'环境变量代理'}
            'manual' {'手动代理'}
            'direct' {if($job.action -eq 'proxyTest'){'应用直连'}else{'未检测到应用代理，沿用系统网络'}}
            'off' {if($job.action -eq 'proxyTest'){'应用直连'}else{'代理已关闭，所有服务在应用内直连'}}
            'unsupported' {'未能识别系统代理，可手动填写 HTTP(S) 地址'}
        }
        if($result.ok -isnot [bool] -or !$result.ok){
            $errorText=switch($result.reason){
                'invalid' {'请检查代理地址和端口，不支持账号和密码。'}
                'storage' {'无法读写代理设置，请检查数据目录权限。'}
                'missing' {'未找到 Codex，请先安装并登录。'}
                'login' {'请用 ChatGPT 账号登录 Codex 后重试。'}
                'quota' {'当前订阅额度不足，请稍后重试。'}
                'access' {'OpenAI API 拒绝访问，请检查当前网络出口和服务可用性。'}
                'limit' {'OpenAI API 当前限流，请稍后再试。'}
                'service' {'OpenAI API 暂时无法正常响应，请稍后再试。'}
                'proxy' {'订阅必须走代理，请检查本机代理软件和代理地址。'}
                'connection' {'连接失败，请检查网络和代理设置。'}
                'timeout' {'连接超时，请检查网络和代理设置。'}
                'unsupported' {'Codex 不支持这项请求，请检查版本与订阅权限。'}
                'model' {'检测模型不可用，请检查订阅的模型权限。'}
                'format' {'未收到有效的 Codex 回复，请稍后重试。'}
                default {'无法读取代理设置或检测结果，请检查安装文件。'}
            }
            if($route -and $result.reason -in 'connection','timeout'){$errorText="$route · $errorText"}
            Set-ProxyStatus $errorText $true
            return
        }
        if(!$route){throw 'format'}
        if($job.action -eq 'proxyTest'){
            $message=if($job.target -eq 'api'){"OpenAI API 网络可达 · 未验证密钥 · $route"}else{"Codex 订阅连接成功 · $route"}
            if($result.ms -is [long] -or $result.ms -is [int]){$message+=" · $($result.ms) 毫秒"}
            if($script:proxyDirty){$message+=' · 尚未保存'}
            Set-ProxyStatus $message
            return
        }
        $mode=$result.proxy.mode
        if($mode -notin 'auto','manual','off'){throw 'format'}
        $address=if($mode -eq 'manual'){[string]$result.proxy.address}else{''}
        if($mode -eq 'manual' -and !(Test-ProxyAddress $address)){throw 'format'}
        $strict=[bool]$result.proxy.strictSubscription
        if($strict -and ($mode -eq 'off' -or $result.proxy.services.subscription -eq $false)){
            $route='已关闭订阅代理，订阅连接将被阻止'
        }elseif($strict -and $result.source -eq 'direct'){
            $route='未检测到代理，订阅连接将被阻止'
        }
        $services=$result.proxy.services
        if(!$result.proxy.PSObject.Properties['services']){
            $services=@{subscription=$true;api=$true;deepseek=$false;custom=$false}
        }
        foreach($key in $script:proxyServices.Keys){if($services.$key -isnot [bool]){throw 'format'}}
        if($job.action -eq 'proxySave' -and $script:proxyProgramDirty){
            try{
                $record=if($script:proxyProgram){$script:proxyProgram}else{@{version=1}}
                Save-Login $record (Join-Path $dir 'subscription-proxy-app.dpapi')
                $script:proxyProgramDirty=$false
            }catch{
                Set-ProxyStatus '代理地址已保存。程序联动保存失败，仍沿用之前的程序设置。' $true
                return
            }
        }
        $script:proxySync=$true
        $uiProxyStrict.IsChecked=$strict
        $script:proxyStrictEdited=$false
        $uiProxyAddress.Text=$address
        foreach($key in $script:proxyServices.Keys){$script:proxyServices[$key].IsChecked=$services.$key}
        $button=switch($mode){'manual' {$uiProxyManual} 'off' {$uiProxyOff} 'auto' {$uiProxyAuto}}
        $button.IsChecked=$true
        Edit-SubscriptionProxy
        $script:proxyDirty=$false
        if(!$strict -and $mode -ne 'off' -and $true -notin $script:proxyServices.Values.IsChecked){$route='未勾选服务，全部在应用内直连'}
        if($job.action -eq 'proxySave'){$route="已保存 · $route"}
        Set-ProxyStatus $route ($result.source -eq 'unsupported')
    }catch{
        Set-ProxyStatus '未收到有效结果，请检查安装文件后重试。' $true
    }finally{
        $script:proxySync=$false
        Stop-SubscriptionProxy
    }
}
$uiProxyStrict.Add_Checked({if(!$script:proxySync){$script:proxyStrictEdited=$true};Edit-SubscriptionProxy})
$uiProxyStrict.Add_Unchecked({if(!$script:proxySync){$script:proxyStrictEdited=$true};Edit-SubscriptionProxy})
$uiProxyChooseProgram.Add_Click({Select-ProxyProgram})
$uiProxyClearProgram.Add_Click({
    $script:proxyProgram=$null
    $script:proxyProgramProblem=''
    $script:proxyProgramDirty=$true
    Edit-SubscriptionProxy
})
foreach($button in $uiProxyAuto,$uiProxyManual,$uiProxyOff){$button.Add_Checked({Edit-SubscriptionProxy})}
foreach($box in $script:proxyServices.Values){
    $box.Add_Checked({Edit-SubscriptionProxy})
    $box.Add_Unchecked({Edit-SubscriptionProxy})
}
$uiProxyTarget.Add_SelectionChanged({
    Update-ProxyNotice
    # The test target is transient. Changing it never edits the saved scope.
    if($script:proxyJob.action -eq 'proxyTest'){$script:proxyJob.edited=$true}
    elseif($script:proxyTestShown){
        if($script:proxyDirty){Set-ProxyStatus '设置已修改，尚未保存。'}
        else{Set-ProxyStatus ''}
    }
})
Update-ProxyNotice
$uiProxyAddress.Add_TextChanged({Edit-SubscriptionProxy})
$uiProxySave.Add_Click({Start-SubscriptionProxy 'proxySave'})
$uiProxyTest.Add_Click({Start-SubscriptionProxy 'proxyTest'})

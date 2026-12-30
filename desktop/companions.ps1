# Per-user settings and process isolation. Only this desktop process can
# select a profile, accept a QR binding, or start a new QQ connection.
$script:bookFile=Join-Path $dir 'companions.dpapi'
$script:primaryArt=$uiArt.Source
$script:slots=@{}
$script:activeId='astra'
$script:bookFault=$false
$script:profileDirty=$false
$script:replaying=$false
$script:profilePanel=''

function New-CompanionRecord([string]$id,[string]$name){
    return [pscustomobject]@{
        id=$id;name=$name;personality='';voiceStyle='';enabled=$true;avatar=''
        preset='';greeting='';promptVersion=1
        model='gpt-6.3-astra';protocol='openai';endpoint='';window=0
        chatSource='api';callSource='api';auxSource='';localAsr=$false
        apiVoiceModel='gpt-live-1.2';apiAuxModel='';apiChatEffort='';apiVoiceEffort='';apiCallEffort=''
        subscriptionChatModel='';subscriptionVoiceModel='@live';subscriptionCallModel='';subscriptionWindow=0
        subscriptionChatEffort='low';subscriptionVoiceEffort='low';subscriptionCallEffort='low'
        deepseekChatModel='deepseek-flash';deepseekVoiceModel='deepseek-flash';deepseekAuxModel='deepseek-flash'
        deepseekChatEffort='none';deepseekVoiceEffort='none';deepseekAuxEffort='none';deepseekWindow=0
        customProtocol='responses';customModel='';customVoiceModel='';customAuxModel='';customWindow=0
        openaiKey='';customKey='';useEnv=(!$script:isPortable);deepseekKey='';useDeepLocal=(!$script:isPortable);enableDeepSearch=$false
    }
}
function New-WhaleCompanionRecord {
    $entry=New-CompanionRecord ([Guid]::NewGuid().ToString('N')) '大肥鱼'
    $entry.preset='whale'
    foreach($file in (Get-CompanionPromptFiles $entry).Values){[void](Read-CompanionPrompt $file)}
    $entry.avatar='whale'
    $entry.chatSource='deepseek'
    $entry.callSource='deepseek'
    $entry.auxSource='deepseek'
    $entry.localAsr=$true
    return $entry
}
function Update-WhaleDefaultText($entry){
    # Old books embedded the shipped text. Migrate exact copies only if the
    # corresponding file is usable, without writing the book on startup.
    $files=Get-CompanionPromptFiles $entry
    $old=@{
        personality=@('28ace0abf2cfc6b3a3f9912f5c63429e50e67515005694f8af9578ec42863519',
                      'bed081df104e66638a799309a3c7e4d084ac337a8fe13a6c1b91261ae261293b')
        voiceStyle=@('237ddfb2eea2d7bb9c8510b1c4f9ae550deca74270fcee61efb8fb8957ac1d56',
                     '9470b9bbce3410b081c52f00234241e8bb61022a5e2f451dfa576caee928cb43')
    }
    $sha=[Security.Cryptography.SHA256]::Create()
    try{
        foreach($field in $old.Keys){
            $text=([string]$entry.$field).Trim().Replace("`r`n","`n")
            $hash=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-','')
            if($hash -notin $old[$field]){continue}
            try{[void](Read-CompanionPrompt $files[$field])}catch{continue}
            $entry.$field=''
        }
    }finally{$sha.Dispose()}
}
function Get-CompanionPromptFiles($entry,[string]$name=$entry.name){
    if($entry.id -ceq 'astra'){
        if($name -ceq 'Astra'){return @{personality='人格设定.md';voiceStyle='语音人格.md'}}
    }elseif($entry.preset -ceq 'whale'){
        return @{personality='大肥鱼.md';voiceStyle='大肥鱼语音.md'}
    }
}
function Read-CompanionPrompt([string]$file){
    # Match the worker's promptFile() without making a copy just to preview it.
    $path=Join-Path $localRoot ('prompts\'+$file)
    if(![IO.File]::Exists($path)){$path=Join-Path $repo ('prompts\'+$file)}
    $text=[IO.File]::ReadAllText($path).Trim()
    if(!$text){throw 'empty prompt'}
    if($file -in '语音人格.md','大肥鱼语音.md'){
        if($text.Contains([char]0) -or $text.Contains([char]0xFFFD)){throw 'invalid voice prompt'}
        if($text.Length -gt 3200){$text=$text.Substring(0,3200)}
    }
    return $text
}
function Get-DefaultCompanionGreeting($entry,[string]$name=$entry.name){
    if($entry.preset -eq 'whale'){return '我饿了~要吃白饭~'}
    if($entry.id -ceq 'astra' -and $name -ceq 'Astra'){return '靠窗的位置，给你留着呢。'}
    return '我在呢，想聊就叫我。'
}
function Get-CompanionGreeting($entry){
    $text=([string]$entry.greeting).Trim()
    if($text){return $text}
    return Get-DefaultCompanionGreeting $entry
}
function Get-CompanionHome([string]$id){
    if($id -ceq 'astra'){return $dir}
    if($id -cnotmatch '^[a-f0-9]{32}$'){throw 'Invalid profile'}
    return (Join-Path $dir "companions\$id")
}
function Get-Companion([string]$id=$script:activeId){
    return ($script:book | Where-Object {$_.id -ceq $id}|Select-Object -First 1)
}
function Get-CompanionLoginPath([string]$id){
    return Join-Path (Get-CompanionHome $id) 'qq.dpapi'
}
function Read-CompanionBook {
    $script:book=@(New-CompanionRecord 'astra' 'Astra')
    if(![IO.File]::Exists($script:bookFile)){
        # Older single-companion installs have no book. Leave their roster alone.
        foreach($marker in 'qq.dpapi','memory-key.dpapi','companions'){
            if(Test-Path -LiteralPath (Join-Path $dir $marker)){return}
        }
        try{
            # Persist the generated ID before a worker can create a memory vault.
            Save-CompanionBook ($script:book + (New-WhaleCompanionRecord))
        }catch{
            # Keep Astra usable. The preset can still be added in the editor.
            Write-Warning '大肥鱼预设未保存，请检查安装文件和数据目录权限，在伙伴管理中重新添加。'
        }
        return
    }
    try{
        $stored=Read-Login $script:bookFile
        if($stored.version -ne 1 -or $stored.profiles[0].id -cne 'astra'){throw 'book'}
        $ids=@{}
        foreach($entry in $stored.profiles){
            [void](Get-CompanionHome $entry.id)
            if($ids.ContainsKey($entry.id) -or !$entry.name -or $entry.protocol -notin @('openai','responses','chat')){throw 'record'}
            $oldVoice=!$entry.PSObject.Properties['subscriptionVoiceModel']
            $oldPrompts=!$entry.PSObject.Properties['promptVersion']
            $oldWhale=!$entry.PSObject.Properties['preset'] -and $entry.name -ceq '大肥鱼' -and $entry.avatar -ceq 'whale'
            foreach($prop in $script:book[0].PSObject.Properties){
                if(!$entry.PSObject.Properties[$prop.Name]){$entry|Add-Member -NotePropertyName $prop.Name -NotePropertyValue $prop.Value}
            }
            if($oldWhale){$entry.preset='whale'}
            if($oldPrompts -and $entry.id -cne 'astra' -and $entry.preset -ceq 'whale'){Update-WhaleDefaultText $entry}
            foreach($source in 'chatSource','callSource'){
                if($entry.$source -cnotin @('api','subscription','deepseek','custom')){throw 'source'}
            }
            # Older versions stored the compatible endpoint in the OpenAI slot.
            # Do not switch its existing, separately selected call connection.
            if($entry.protocol -in @('chat','responses')){
                $entry.customProtocol=$entry.protocol;$entry.customModel=$entry.model;$entry.customWindow=$entry.window
                if($entry.chatSource -eq 'api'){$entry.chatSource='custom'}
                $entry.protocol='openai';$entry.model='gpt-6.3-astra';$entry.window=0
            }
            if($entry.auxSource -cnotin @('','api','subscription','deepseek','custom')){throw 'auxSource'}
            if($entry.localAsr -isnot [bool]){throw 'localAsr'}
            if($entry.enableDeepSearch -isnot [bool]){throw 'enableDeepSearch'}
            if($oldVoice -and $entry.localAsr -and $entry.callSource -eq 'subscription'){
                $entry.subscriptionVoiceModel=if($entry.subscriptionChatModel){$entry.subscriptionChatModel}else{'@default'}
                $entry.subscriptionVoiceEffort=$entry.subscriptionChatEffort
            }
            $ids[$entry.id]=$true
        }
        $script:book=@($stored.profiles)
        $script:bookFault=$false
    }catch{$script:bookFault=$true}
}
function Save-CompanionBook($profiles){
    if($script:bookFault){throw 'book locked'}
    Save-Login @{version=1;profiles=@($profiles)} $script:bookFile
    $script:book=@($profiles)
}
function Get-OpenAIKeyFor($entry){
    if($entry.openaiKey){return $entry.openaiKey}
    if($entry.useEnv){return [Environment]::GetEnvironmentVariable('OPENAI_API_KEY','User')}
    return ''
}
function Get-LocalDeepSeekKey {
    $file=Join-Path $dir 'deepseek.dpapi'
    if([IO.File]::Exists($file)){
        try{
            $saved=Read-Login $file
            if($saved.version -eq 1 -and $saved.key){return [string]$saved.key}
        }catch{}
        return ''
    }
    return [string][Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY','User')
}
function Get-DeepSeekKeyFor($entry){
    if($entry.deepseekKey){return [string]$entry.deepseekKey}
    if($entry.useDeepLocal){return Get-LocalDeepSeekKey}
    return ''
}
function Get-AuxSource($entry){
    if($entry.auxSource){return $entry.auxSource}
    if($entry.callSource -eq 'api'){return $entry.chatSource}
    return $entry.callSource
}
function Get-CompanionPublicSettings($entry){
    # Send only the selected route and public options. No provider's saved
    # password, inactive endpoint or other companion crosses this boundary.
    $profile=@{}
    if($entry.id -cne 'astra' -and $entry.preset -ceq 'whale'){$profile.promptPreset='whale'}
    foreach($key in 'id','name','personality','voiceStyle','avatar','chatSource','callSource','localAsr',
        'subscriptionChatModel','subscriptionCallModel','subscriptionWindow',
        'subscriptionChatEffort','subscriptionCallEffort','apiChatEffort','apiCallEffort'){
        $profile[$key]=$entry.$key
    }
    $aux=Get-AuxSource $entry
    if($entry.auxSource){$profile.auxSource=$aux}
    if($entry.callSource -eq 'custom' -or $aux -eq 'custom'){
        $profile.customProtocol=$entry.customProtocol;$profile.customEndpoint=$entry.endpoint
    }
    $profile.model=$entry.model;$profile.protocol='openai';$profile.window=$entry.window
    switch($entry.chatSource){
        'custom' {
            $profile.protocol=$entry.customProtocol;$profile.endpoint=$entry.endpoint
            $profile.model=$entry.customModel;$profile.window=$entry.customWindow
        }
        'deepseek' {
            $profile.protocol='deepseek';$profile.model=$entry.deepseekChatModel
            $profile.window=$entry.deepseekWindow;$profile.apiChatEffort=$entry.deepseekChatEffort
        }
    }
    switch($entry.callSource){
        'api' {
            if($entry.localAsr){$profile.voiceModel=$entry.apiVoiceModel;$profile.voiceEffort=$entry.apiVoiceEffort}
        }
        'subscription' {
            if($entry.localAsr){
                $profile.voiceModel=if($entry.subscriptionVoiceModel -eq '@default'){''}else{$entry.subscriptionVoiceModel}
                $profile.voiceEffort=$entry.subscriptionVoiceEffort
            }
        }
        'deepseek' {
            $profile.voiceModel=$entry.deepseekVoiceModel;$profile.voiceEffort=$entry.deepseekVoiceEffort
        }
        'custom' {
            $profile.voiceModel=if($entry.customVoiceModel){$entry.customVoiceModel}else{$entry.customModel}
        }
    }
    switch($aux){
        'api' {$profile.auxModel=$entry.apiAuxModel}
        'deepseek' {
            $profile.auxModel=$entry.deepseekAuxModel;$profile.apiCallEffort=$entry.deepseekAuxEffort
        }
        'custom' {
            $profile.auxModel=if($entry.customAuxModel){$entry.customAuxModel}else{$entry.customModel}
        }
    }
    return $profile
}
function ConvertTo-BridgeLine($record){
    return [regex]::Replace(($record|ConvertTo-Json -Depth 8 -Compress),'[^\x00-\x7F]',{param($m) '\u{0:x4}' -f [int][char]$m.Value})
}
function Test-ReservedBinding([string]$id,[string]$appId){
    if(!$appId){return $true}
    foreach($other in $script:book){
        if($other.id -ceq $id){continue}
        $live=$script:slots[$other.id]
        if($live.appId -and $live.appId -ceq $appId){return $true}
        $file=Get-CompanionLoginPath $other.id
        if([IO.File]::Exists($file)){
            try{if((Read-Login $file).appId -ceq $appId){return $true}}catch{throw 'bad vault'}
        }
    }
    return $false
}
function Test-CompanionBusy($slot){
    return ($slot -and ($slot.phase -in $script:working -or $slot.live.phase -in @('opening','ready','connecting','active') -or
        $slot.bili.phase -in @('qr','checking','opening','scanned') -or $slot.phase -eq 'binding'))
}
function Test-PeerBusy {
    foreach($slot in $script:slots.Values){
        if($slot.id -ne $script:activeId -and (Test-CompanionBusy $slot)){return $true}
    }
    return $false
}
function Stop-CompanionWorker([string]$id){
    $slot=$script:slots[$id]
    if(!$slot){return}
    $script:slots.Remove($id)
    $proc=$slot.worker
    if($proc){
        try{$proc.StandardInput.Close();if(!$proc.WaitForExit(1600)){$proc.Kill()}}catch{}
        $proc.Dispose()
    }
    if($id -eq $script:activeId){$script:worker=$null}
}
function Set-CompanionPhase($slot,[string]$phase){
    $slot.phase=$phase
    $slot.last=@{type=$phase}
    if($slot.id -ceq $script:activeId){Receive-State $slot.last}
}
function Start-CompanionWorker($entry,[bool]$fresh=$false,[bool]$allowScan=$false){
    $id=$entry.id
    if($script:slots.ContainsKey($id)){throw 'worker exists'}
    $slot=@{id=$id;phase='loading';last=@{type='loading'}}
    $script:slots[$id]=$slot
    if($script:bookFault){Set-CompanionPhase $slot 'invalidProfile';return}
    if(!$entry.enabled){Set-CompanionPhase $slot 'paused';return}
    try{
        $folder=Get-CompanionHome $id
        [void][IO.Directory]::CreateDirectory($folder)
        $sources=@($entry.chatSource,$entry.callSource,(Get-AuxSource $entry))
        $token=if('api' -in $sources){Get-OpenAIKeyFor $entry}else{''}
        # 搜索授权属于当前伙伴。未勾选使用本机密钥时，不借用其他凭据。
        $deepSearch=$entry.enableDeepSearch -eq $true
        $deep=if($deepSearch -or 'deepseek' -in $sources){Get-DeepSeekKeyFor $entry}else{''}
        if((!$token -and $entry.chatSource -eq 'api' -and $entry.callSource -eq 'api') -or
           (!$deep -and 'deepseek' -in $sources)){Set-CompanionPhase $slot 'noKey';return}
        $file=Get-CompanionLoginPath $id
        $account=$null
        if(!$fresh){
            try{
                $account=Read-Login $file
                if($account -and (Test-ReservedBinding $id $account.appId)){
                    Set-CompanionPhase $slot 'duplicateBot';return
                }
            }catch{Set-CompanionPhase $slot 'badVault';return}
        }
        # A QQ scan is always explicit. The private profile and its memory
        # key also exist for people who only ever use the call centre.
        if($account -and !$account.userOpenid){$account=$null}
        $slot.scanning=(!$account -and $allowScan)
        try{$memoryKey=Get-MemoryKey $folder}catch{Set-CompanionPhase $slot 'memoryError';return}
        $exe=Find-Runtime
        if(!$exe){Set-CompanionPhase $slot 'noNode';return}
        foreach($package in 'qrcode-terminal','ws','undici','https-proxy-agent'){
            if(![IO.File]::Exists((Join-Path $repo "node_modules\$package\package.json"))){Set-CompanionPhase $slot 'noDeps';return}
        }
        $legacy=$entry.id -ceq 'astra'
        $config=@{
            login=$account;memoryKey=$memoryKey;confirmBinding=$true;scan=$slot.scanning
            testOnce=($legacy -and $script:testOnce);liveOnce=($legacy -and $script:liveOnce)
            profile=(Get-CompanionPublicSettings $entry);openaiKey=[string]$token
            customKey=$(if('custom' -in $sources){[string]$entry.customKey}else{''})
            deepseekKey=[string]$deep;enableDeepSearch=[bool]($deepSearch -and $deep)
        }
        try{
            $usage=Read-Login (Join-Path $folder 'voice-usage.dpapi')
            if($usage.changes){$config.voiceChanges=$usage.changes}
        }catch{}
        $slot.worker=New-BridgeProcess $exe
        $slot.appId=$account.appId
        if($id -ceq $script:activeId){$script:worker=$slot.worker}
        if($legacy){$script:testOnce=$false;$script:liveOnce=$false}
        $slot.worker.StandardInput.WriteLine((ConvertTo-BridgeLine $config))
        $slot.worker.StandardInput.Flush()
        $slot.read=$slot.worker.StandardOutput.ReadLineAsync()
    }catch{
        Stop-CompanionWorker $id
        $slot=@{id=$id};$script:slots[$id]=$slot
        Set-CompanionPhase $slot 'failed'
    }
}
function Show-BotChoices($apps){
    $uiBindBot.Items.Clear()
    $hasChoice=$false
    foreach($appId in $apps){
        $choice=[Windows.Controls.ComboBoxItem]::new()
        $choice.Tag=[string]$appId
        $choice.Content="AppID  $appId"
        try{$reserved=Test-ReservedBinding $script:activeId $appId}catch{$reserved=$true}
        if($reserved){
            $choice.Content+='  ·  已占用'
            $choice.IsEnabled=$false
        }else{$hasChoice=$true}
        [void]$uiBindBot.Items.Add($choice)
    }
    $uiBindConfirm.IsEnabled=$false
    $hint=if($hasChoice){'QQ 返回了多个机器人。请核对 AppID，选定要绑定的机器人。'}else{'这些机器人已有伙伴在用，请用其他机器人重新扫码。'}
    Set-Display '选择 QQ 机器人' $hint
    if(!$hasChoice){$uiRepair.Visibility='Visible'}
}
$uiBindBot.Add_SelectionChanged({
    $uiBindConfirm.IsEnabled=$script:state -eq 'chooseBot' -and $uiBindBot.SelectedItem -and $uiBindBot.SelectedItem.IsEnabled
})
$uiBindConfirm.Add_Click({
    if($script:state -ne 'chooseBot' -or !$uiBindConfirm.IsEnabled){return}
    $uiBindConfirm.IsEnabled=$false
    try{
        $script:worker.StandardInput.WriteLine((ConvertTo-BridgeLine @{type='selectBot';appId=[string]$uiBindBot.SelectedItem.Tag}))
        $script:worker.StandardInput.Flush()
    }catch{Show-Feedback '选择失败，请重新扫码。' $true}
})
function Accept-CompanionBinding($slot,$login){
    $accepted=$false
    try{
        if(!$login.appId -or !$login.appSecret){throw 'bad binding'}
        if(Test-ReservedBinding $slot.id $login.appId){
            Set-CompanionPhase $slot 'duplicateBot'
        }else{
            # A PIN challenge may still be pending. Don't replace the
            # previous login until we know which private user paired.
            if($login.userOpenid){
                Save-Login $login (Get-CompanionLoginPath $slot.id)
                $slot.scanning=$false
            }
            $slot.appId=$login.appId
            $slot.phase='binding'
            $accepted=$true
        }
    }catch{Set-CompanionPhase $slot 'badVault'}
    $slot.worker.StandardInput.WriteLine((@{type='confirmBinding';accepted=$accepted}|ConvertTo-Json -Compress))
    $slot.worker.StandardInput.Flush()
}
# Keep the four IDs for the removal notice, including while a companion is
# paused. Running workers publish the authoritative choices after each edit.
function Save-VoiceUsage($slot,$report){
    if($null -eq $report.ttsJa -or $null -eq $report.ttsZh){return}
    $ids=@{}
    foreach($key in 'ttsZh','ttsJa','qqTtsZh','qqTtsJa'){$ids[$key]=[string]$report.$key}
    $signature=$ids.ttsZh+'|'+$ids.ttsJa+'|'+$ids.qqTtsZh+'|'+$ids.qqTtsJa
    if($signature -ceq $slot.voiceSignature){return}
    try{
        $file=Join-Path (Get-CompanionHome $slot.id) 'voice-usage.dpapi'
        Save-Login $ids $file
        $slot.voiceSignature=$signature
    }catch{$slot.voiceSignature=''}
}
function Get-FirstVoice($voices,[string]$language,[string]$exclude=''){
    foreach($clip in $voices){
        if($clip.id -and $clip.id -cne $exclude -and (!$clip.language -or $clip.language -eq $language)){return $clip}
    }
}
function Save-PausedVoiceChanges($entry,$item){
    # Never open another companion's memory vault. A paused worker will apply
    # only matching replacements at startup, even if a voice was restored.
    $file=Join-Path (Get-CompanionHome $entry.id) 'voice-usage.dpapi'
    $report=Read-Login $file
    if(!$report){return}
    $changes=@{}
    $updated=$false
    $remaining=$item.voices | Where-Object { $_.id -ceq $item.removed } | Select-Object -First 1
    foreach($key in 'ttsZh','ttsJa','qqTtsZh','qqTtsJa'){
        if($report.changes.$key){$changes[$key]=$report.changes.$key}
        if($report.$key -cne $item.removed){continue}
        $lang=if($key -like '*Ja'){'ja'}else{'zh'}
        if($remaining -and (!$remaining.language -or $remaining.language -eq $lang)){continue}
        $from=if($changes[$key]){$changes[$key].from}else{$report.$key}
        $next=Get-FirstVoice $item.voices $lang
        $report.$key=[string]$next.id
        $changes[$key]=@{from=$from;to=$report.$key}
        $updated=$true
    }
    if($updated){
        $report|Add-Member -MemberType NoteProperty -Name changes -Value $changes -Force
        Save-Login $report $file
    }
}
function Get-VoiceUsageNotice([string]$voiceId,[bool]$confirm=$false,[string]$retainedLanguage=''){
    $used=@()
    $unknown=$false
    $talking=$false
    $zh=$false
    $ja=$false
    foreach($entry in $script:book){
        $slot=$script:slots[$entry.id]
        $report=$slot.report
        if($null -eq $report.ttsJa){
            $homeDir=Get-CompanionHome $entry.id
            try{
                $report=Read-Login (Join-Path $homeDir 'voice-usage.dpapi')
                if(!$report -and [IO.File]::Exists((Join-Path $homeDir 'memory-key.dpapi'))){$unknown=$true}
            }catch{$unknown=$true;continue}
        }
        $targets=@()
        if($retainedLanguage -ne 'zh' -and $report.ttsZh -ceq $voiceId){$targets+='中文通话';$zh=$true}
        if($retainedLanguage -ne 'ja' -and $report.ttsJa -ceq $voiceId){$targets+='日语通话';$ja=$true}
        if($targets.Count -and $slot.live.phase -in @('connecting','active')){$talking=$true}
        if($retainedLanguage -ne 'zh' -and $report.qqTtsZh -ceq $voiceId){$targets+='QQ 中文';$zh=$true}
        if($retainedLanguage -ne 'ja' -and $report.qqTtsJa -ceq $voiceId){$targets+='QQ 日语';$ja=$true}
        if($targets.Count){$used+="「$($entry.name)」"+'（'+($targets -join '、')+'）'}
    }
    $lines=@()
    if($used.Count){
        $lines+=($used -join '、')+'正在使用这条声线。'
        if($confirm){
            $voices=$script:slots[$script:activeId].menu.voices
            $replacements=[ordered]@{}
            if($zh){$replacements['中文']=Get-FirstVoice $voices 'zh' $voiceId}
            if($ja){$replacements['日语']=Get-FirstVoice $voices 'ja' $voiceId}
            if($zh -and $ja -and $replacements['中文'].id -ceq $replacements['日语'].id){
                $replacements=[ordered]@{'中文和日语'=$replacements['中文']}
            }
            foreach($label in $replacements.Keys){
                $next=$replacements[$label]
                if($next){$lines+=$label+'改用「'+$next.name+'」。'}
                else{$lines+=$label+'暂无其他声线，相关 QQ 回复暂用文字。'}
            }
            if($talking){$lines+='已接通的电话沿用当前声音。'}
        }
    }
    if($unknown){$lines+='部分伙伴的选择暂时无法核对。'}
    return ($lines -join [Environment]::NewLine)
}
function Receive-CompanionEvent($slot,$item){
    $selected=$slot.id -ceq $script:activeId
    $type=$item.type
    # Cache only the display state necessary to reattach the panel. A memory
    # result, a credential or a one-time studio URL is never replayed.
    switch($type){
        'binding' {Accept-CompanionBinding $slot $item.login;return}
        'vault' {
            try{
                if(!$slot.appId -or $slot.appId -cne $item.login.appId -or !$item.login.userOpenid){throw 'identity'}
                Save-Login $item.login (Get-CompanionLoginPath $slot.id)
                $slot.scanning=$false
            }catch{if($selected){Show-Feedback '无法保存当前伙伴的 QQ 绑定。' $true}}
            return
        }
        'nativeMenu' {
            $slot.nativeMenu=$item
            if($selected){Set-NativeMenu $item}
            return
        }
        'nativeResult' {if($selected){Receive-NativeResult $item};return}
        'nativeProgress' {if($selected){Receive-NativeProgress $item};return}
        'auditionResult' {if($selected){Receive-Audition $item};return}
        'importResult' {if($selected){Receive-FileImport $item};return}
        'voiceMenu' {
            if($slot.menu){
                $slot.menu.voices=$item.voices
                $slot.menu.hiddenVoices=$item.hiddenVoices
                $slot.menu.voiceRevision=$item.voiceRevision
                if($selected){Set-CallChoices $slot.menu}
            }
            if($item.changed){
                # Each worker reloads the same files with its own revision.
                # A reload notification must never broadcast another reload.
                $reload=ConvertTo-BridgeLine @{type='refreshVoices';removed=$item.removed}
                if($item.removed){
                    foreach($entry in $script:book){
                        if($entry.id -ceq $slot.id -or $script:slots[$entry.id].report){continue}
                        try{Save-PausedVoiceChanges $entry $item}catch{Show-Feedback '部分暂停中的伙伴未能同步声线，请在启动后检查。' $true}
                    }
                }
                foreach($peer in $script:slots.Values){
                    if($peer.id -ceq $slot.id -or !$peer.worker){continue}
                    try{
                        $peer.worker.StandardInput.WriteLine($reload)
                        $peer.worker.StandardInput.Flush()
                    }catch{}
                }
            }
            return
        }
        'memoryResult' {if($selected){Receive-State $item};return}
        'avatarStudio' {if($selected){Receive-State $item};return}
        'preferenceError' {if($selected){Receive-State $item};return}
        'desktopDeclined' {
            if($item.wake){Receive-PetCall $slot $item;return}
            if($selected){Receive-State $item};return
        }
        'callMenu' {$slot.menu=$item}
        'rvcMenu' {if($slot.menu){$slot.menu.rvc=$item.rvc}}
        'liveStatus' {
            $slot.live=$item
            if($item.wake){Receive-PetCall $slot $item}
            if($item.desktop -and $item.localUrl){
                if($selected){Receive-State $item}
                $item.localUrl=$null
                return
            }
            if($item.phase -in @('opening','idle')){$slot.delivery=$null}
        }
        'liveDelivery' {$slot.delivery=$item}
        'qqSpeech' {$slot.speech=$item}
        'biliState' {$slot.bili=$item}
        'phoneTunnel' {
            if($item.result -in @('ready','saved','cleared') -or $item.mode -eq 'unavailable'){$slot.phone=$item}
        }
        'sources' {$slot.sources=$item}
        'preferences' {$slot.report=$item}
        default {
            if($null -ne $item.calls){$slot.report=$item}
            $slot.phase=$type
            $slot.last=$item
            if($type -in $script:needsConnection){$slot.sources=$null;$slot.report=$null}
        }
    }
    if($null -ne $item.ttsJa -and $null -ne $item.ttsZh){Save-VoiceUsage $slot $item}
    if($selected){Receive-State $item}
    else{Write-State $script:state}
    if($script:tab -eq 'Companions'){Update-CompanionList}
}
function Read-CompanionWorkers {
    foreach($slot in @($script:slots.Values)){
        try{
            for($i=0;$i -lt 12 -and $slot.read -and $slot.read.IsCompleted;$i++){
                $line=$slot.read.Result
                if($null -eq $line){
                    $slot.read=$null
                    if($slot.phase -notin @('noKey','badLogin','blocked','failed','badScan','duplicateBot','badVault','invalidProfile')){
                        Receive-CompanionEvent $slot @{type='disconnected'}
                    }
                    break
                }
                $slot.read=$slot.worker.StandardOutput.ReadLineAsync()
                Receive-CompanionEvent $slot ($line|ConvertFrom-Json)
                $line=$null
            }
        }catch{
            Stop-CompanionWorker $slot.id
            $failed=@{id=$slot.id};$script:slots[$slot.id]=$failed
            Set-CompanionPhase $failed 'failed'
        }
    }
}

function Set-ActiveCompanion([string]$id){
    $entry=Get-Companion $id
    if(!$entry){throw 'missing profile'}
    $script:activeId=$id
    $script:subscriptionCall=$entry.callSource -eq 'subscription'
    $script:localAsrCall=$entry.localAsr
    $script:localAsrLabel=switch($entry.callSource){'deepseek'{'DeepSeek'}'api'{'OpenAI API'}'custom'{'兼容接口'}default{'订阅'}}
    $script:vault=Get-CompanionLoginPath $id
    $uiArt.Source=if($id -eq 'astra' -and $entry.name -ceq 'Astra'){$script:primaryArt}else{$null}
    $uiWordmark.Text=$entry.name
    $uiWordmark.ToolTip=$entry.name
    $sub=$entry.chatSource -eq 'subscription'
    $uiChatModelName.Text=if($sub -and $entry.subscriptionChatModel){$entry.subscriptionChatModel}
        elseif($sub){'ChatGPT 订阅'}elseif($entry.chatSource -eq 'deepseek'){$entry.deepseekChatModel}
        elseif($entry.chatSource -eq 'custom'){$entry.customModel}
        elseif($entry.model -eq 'gpt-6.3-astra'){'GPT-6.3 Astra'}else{$entry.model}
    $uiChatModelName.ToolTip=if($sub -and $entry.subscriptionChatModel){'ChatGPT 订阅 · '+$entry.subscriptionChatModel}else{$uiChatModelName.Text}
    $uiCompanionHubLabel.Text=if($script:book.Count -gt 1){"伙伴管理 · $($script:book.Count)"}else{'伙伴管理'}
    $uiMemoryReplyLabelText.Text=$entry.name
    $window.Title='DragonBot · '+$entry.name
    if($script:petReady){Sync-PetControls}
}
function Select-InitialCompanion([string]$preferred=''){
    # A one-time return to the open companion must not change the next launch.
    if($preferred){
        $match=Get-Companion $preferred
        if($match.enabled){Set-ActiveCompanion $match.id;return}
    }
    $enabled=@($script:book|Where-Object {$_.enabled})
    $chosen=$enabled|Where-Object {
        $sources=@($_.chatSource,$_.callSource,(Get-AuxSource $_))
        ('deepseek' -notin $sources -or (Get-DeepSeekKeyFor $_)) -and
          ($_.chatSource -ne 'api' -or $_.callSource -ne 'api' -or (Get-OpenAIKeyFor $_))
    }|Select-Object -First 1
    if(!$chosen){$chosen=if($enabled.Count){$enabled[0]}else{$script:book[0]}}
    Set-ActiveCompanion $chosen.id
}
function Show-CompanionPanel([string]$id,[bool]$restart=$false){
    if($script:nativeRequest -or $script:pendingUpdate -or $script:phoneAction -or $script:pendingDesktop -or $script:memoryFlight -or $script:importPanel){
        Show-Feedback '正在处理上一项操作，请稍后切换。' $true
        return
    }
    Show-View 'Home'
    if($script:tab -ne 'Home'){return}
    Set-ActiveCompanion $id
    $slot=$script:slots[$id]
    if($restart -or !$slot){
        Invoke-Start $false
        return
    }
    # Reattach to the running process. A switch never disconnects other bots
    # or opens an old call link again.
    $script:replaying=$true
    try{
        Initialize-BridgeDisplay
        $script:worker=$slot.worker
        if($slot.menu){Receive-State $slot.menu}
        if($slot.nativeMenu){Set-NativeMenu $slot.nativeMenu}
        if($slot.phone){Receive-State $slot.phone}
        if($slot.report){
            $snapshot=$slot.report.psobject.Copy()
            $snapshot.type=if($slot.phase -in $script:needsConnection){'online'}else{$slot.phase}
            Receive-State $snapshot
        }
        if(!$slot.report -or $slot.phase -in $script:needsConnection){
            if($slot.last -and $slot.last.type -ne 'loading'){Receive-State $slot.last}
        }
        foreach($part in @($slot.bili,$slot.sources,$slot.speech,$slot.live,$slot.delivery)){
            if($part){Receive-State $part}
        }
        Write-State $script:state
    }finally{$script:replaying=$false}
}
function Get-CompanionStatus($entry){
    $slot=$script:slots[$entry.id]
    $label=if(!$entry.enabled){'已暂停'}
        elseif($slot.live.phase -eq 'active'){'通话中'}
        elseif($slot.live.phase -in @('opening','ready','connecting')){'通话邀请'}
        elseif($slot.phase -in @('qr','pair','refresh','binding','chooseBot')){'绑定中'}
        elseif($slot.phase -eq 'noKey'){'待配密钥'}
        elseif($slot.phase -in @('loading','connecting','retry')){'连接中'}
        elseif(!$slot -or $slot.phase -in $script:needsConnection){'未连接'}
        elseif($slot.phase -in $script:working){'回复中'}
        elseif($slot.report.qqState -eq 'unbound'){'已就绪'}
        elseif($slot.report.qqState -eq 'paused'){'QQ 已暂停'}
        elseif($slot.phase -eq 'local'){'QQ 离线'}
        else{'QQ 在线'}
    $color=if($label -in @('通话中','回复中','已就绪','QQ 在线','通话邀请')){'#18AC83'}elseif($label -in @('已暂停','QQ 已暂停')){'#999BB5'}else{'#CA9133'}
    if($entry.id -eq $script:activeId){$label+=' · 当前'}
    return [pscustomobject]@{Id=$entry.id;Title=$entry.name;Status=$label;Color=$color}
}
function Update-CompanionList {
    $before=$script:profileSync
    $script:profileSync=$true
    try{
        $rows=@(foreach($entry in $script:book){Get-CompanionStatus $entry})
        $same=$rows.Count -eq $uiCompanionList.Items.Count
        $index=-1
        for($i=0;$i -lt $rows.Count;$i++){
            $row=$rows[$i]
            if($row.id -eq $script:profilePanel){$index=$i}
            if($same){
                $existing=$uiCompanionList.Items[$i]
                if($row.Status -ne $existing.Status -or $row.Title -cne $existing.Title -or $row.Id -cne $existing.Id){$same=$false}
            }
        }
        if(!$same){
            $uiCompanionList.Items.Clear()
            foreach($row in $rows){[void]$uiCompanionList.Items.Add($row)}
        }
        $uiCompanionList.SelectedIndex=$index
        $uiCompanionWhale.Visibility=if($script:bookFault -or '大肥鱼' -in $script:book.name){'Collapsed'}else{'Visible'}
        $uiCompanionCount.Text="我的伙伴 · $($rows.Count)"
    }finally{$script:profileSync=$before}
}

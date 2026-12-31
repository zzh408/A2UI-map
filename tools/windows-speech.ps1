# Windows PowerShell 5.1. Static program, with base64 data on stdin/stdout.
# Only supplied audio is read. No default microphone, files or network.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Speech
$r = [System.Speech.Recognition.SpeechRecognitionEngine]::new([cultureinfo]::GetCultureInfo('zh-CN'))
$r.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
# A compositional vocabulary alongside general dictation. No semantic tags,
# mapping to intents or substitutions. The remote model receives recognized text.
$b=[System.Speech.Recognition.GrammarBuilder]::new()
$b.Culture=$r.RecognizerInfo.Culture
foreach($group in @(
  '请你|麻烦|帮我|给我',
  '看看|请显示|显示|只看|查找|只显示|展示|只保留|列出|我想看|我想去|打开|推荐',
  '市中心|地图上|附近|周边',
  '全部|的|所有|所有的|全部的|有哪些|哪些',
  '适合步行参观的|适合步行的|可以参观的|值得去的',
  '景点|博物馆|公园|景区|美术馆|餐厅|餐馆|车站|街道|酒店|书店|咖啡店')){
$c=[System.Speech.Recognition.Choices]::new([string[]]($group.Split('|')))
$part=[System.Speech.Recognition.GrammarBuilder]::new($c)
$part.Culture=$b.Culture
if($group.StartsWith('景点')){$b.Append($part)}else{$b.Append($part,0,1)}
}
$r.LoadGrammar([System.Speech.Recognition.Grammar]::new($b))
$s = $null
try {
  $s = [System.Speech.Synthesis.SpeechSynthesizer]::new()
  $voice = $s.GetInstalledVoices() | Where-Object {$_.VoiceInfo.Culture.Name -eq 'zh-CN' -and $_.Enabled} | Select-Object -First 1
  $s.SelectVoice($voice.VoiceInfo.Name)
  $fmt = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(24000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
} catch { $s = $null }
[Console]::WriteLine('ready')
while ($null -ne ($line = [Console]::ReadLine())) {
  $m = $null
  try {
    $bytes = [Convert]::FromBase64String($line.Substring(1))
    if ($line[0] -eq 'A') {
      $m = [io.memorystream]::new($bytes, $false)
      $r.SetInputToWaveStream($m)
      try { $ans = $r.Recognize() } finally { $r.SetInputToNull() }
      if (!$ans -or !$ans.Text -or $ans.Confidence -lt .22) {
        [Console]::WriteLine('unknown')
        continue
      }
      $outputBytes = [Text.Encoding]::UTF8.GetBytes($ans.Text)
    } elseif ($line[0] -eq 'S') {
      $m = [io.memorystream]::new()
      $s.SetOutputToAudioStream($m, $fmt)
      try { $s.Speak([Text.Encoding]::UTF8.GetString($bytes)) } finally { $s.SetOutputToNull() }
      $outputBytes = $m.ToArray()
    } else { throw 'format' }
    [Console]::WriteLine('ok ' + [Convert]::ToBase64String($outputBytes))
  } catch { [Console]::WriteLine('error') }
  finally { if ($m) { $m.Dispose() } }
}
$r.Dispose()
if ($s) { $s.Dispose() }

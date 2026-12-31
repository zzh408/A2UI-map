import { execFileSync } from 'node:child_process';
export const cases = [
  ['只看博物馆', 'museum'],
  ['显示市中心全部景点', 'all'],
];
export async function speechRoute(url) {
  const cloud = process.argv.includes('--cloud');
  return (await fetch(url + 'api/status', { headers: cloud ? { 'X-A2UI-Speech': 'cloud' } : {} })).json();
}
export async function selectSpeech(page, info) {
  if (info.speech) {
    const toggle = page.locator('.speech-mode');
    await toggle.waitFor();
    if ((await toggle.getAttribute('data-speech')) !== info.speech) {
      await toggle.click();
      await page.locator('[data-speech="' + info.speech + '"]').waitFor();
      await page.getByRole('button', { name: '关闭提示' }).click();
    }
  }
}
export function synthesize(index) {
  // The command contains only a fixed phrase chosen above. Use the Windows
  // offline Mandarin voice in memory, without creating any audio files.
  const script = `
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Speech
    $sp = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $zh = $sp.GetInstalledVoices() | Where-Object {$_.VoiceInfo.Culture.Name -eq 'zh-CN' -and $_.Enabled} | Select-Object -First 1
    if(-not $zh){throw 'No local zh-CN voice installed'}
    $sp.SelectVoice($zh.VoiceInfo.Name)
    $buffer = New-Object System.IO.MemoryStream
    $sp.SetOutputToWaveStream($buffer)
    $sp.Speak('${cases[index][0]}')
    $sp.SetOutputToNull()
    $sp.Dispose()
    [Console]::Write([Convert]::ToBase64String($buffer.ToArray()))
  `;
  const data = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    encoding: 'ascii',
    timeout: 15000,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!data.startsWith('UklGR')) throw Error('Windows 未生成可用的 WAV 测试音频。');
  return data;
}

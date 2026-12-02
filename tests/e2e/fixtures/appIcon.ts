import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { TestInfo } from '@playwright/test'
import type { NovaHarness } from './nova'

const exec = promisify(execFile)

export async function assertWindowsNovaIcon(nova: NovaHarness, testInfo: TestInfo): Promise<void> {
  const hwnd = await nova.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE().toString()
  )
  const probe = String.raw`
Add-Type -AssemblyName System.Drawing
$signature = '[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);'
Add-Type -Name WindowIconProbe -Namespace NovaE2E -MemberDefinition $signature
function Test-Icon([int]$kind, [string]$actualPath, [string]$expectedPath) {
  $handle = [NovaE2E.WindowIconProbe]::SendMessage([IntPtr]::Parse($env:NOVA_ICON_HWND), 0x7F, [IntPtr]::new($kind), [IntPtr]::Zero)
  if ($handle -eq [IntPtr]::Zero) { throw "Windows 未返回窗口图标句柄: $kind" }
  $icon = [System.Drawing.Icon]::FromHandle($handle)
  $actual = $icon.ToBitmap()
  $expectedIcon = New-Object System.Drawing.Icon($env:NOVA_ICON_EXPECTED, $actual.Width, $actual.Height)
  $expected = $expectedIcon.ToBitmap()
  $different = 0
  for ($y = 0; $y -lt $actual.Height; $y++) {
    for ($x = 0; $x -lt $actual.Width; $x++) {
      if ($actual.GetPixel($x, $y).ToArgb() -ne $expected.GetPixel($x, $y).ToArgb()) { $different++ }
    }
  }
  $width = $actual.Width; $height = $actual.Height
  $actual.Save($actualPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $expected.Save($expectedPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $actual.Dispose(); $expected.Dispose(); $icon.Dispose(); $expectedIcon.Dispose()
  return [PSCustomObject]@{ kind = $kind; differentPixels = $different; width = $width; height = $height }
}
$small = Test-Icon 2 $env:NOVA_ICON_SMALL $env:NOVA_ICON_SMALL_EXPECTED
$big = Test-Icon 1 $env:NOVA_ICON_BIG $env:NOVA_ICON_BIG_EXPECTED
@($small, $big) | ConvertTo-Json -Compress
if ($small.differentPixels -ne 0 -or $big.differentPixels -ne 0) { exit 1 }
`
  await exec('powershell.exe', ['-NoProfile', '-Command', probe], {
    env: {
      ...process.env,
      NOVA_ICON_HWND: hwnd,
      NOVA_ICON_EXPECTED: path.resolve(__dirname, '../../build/icon.ico'),
      NOVA_ICON_SMALL: testInfo.outputPath('taskbar-icon-actual.png'),
      NOVA_ICON_SMALL_EXPECTED: testInfo.outputPath('taskbar-icon-expected.png'),
      NOVA_ICON_BIG: testInfo.outputPath('window-icon-actual.png'),
      NOVA_ICON_BIG_EXPECTED: testInfo.outputPath('window-icon-expected.png')
    }
  })
}

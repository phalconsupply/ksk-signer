# Cài KSK Signer Host cho người dùng hiện tại (không cần quyền admin):
#   - chép ksk-signer-host.exe vào %LOCALAPPDATA%\KskSigner
#   - đăng ký native messaging host "vn.ksk_signer.host" cho Chrome, Edge, Cốc Cốc, Chromium
# Chạy: bấm đúp "Cai dat.bat", hoặc
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-ExtensionId <id>]
param(
  [string]$ExtensionId = "janpfpdmkjjdmkinjmjdekglbfklhdaf"
)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$HostName = "vn.ksk_signer.host"

if ($ExtensionId -notmatch '^[a-p]{32}$') { throw "Extension ID không hợp lệ: $ExtensionId" }

# .NET Framework 4.8 (release >= 528040) có sẵn trên Windows 10 1903 trở lên và Windows 11.
$release = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full" -ErrorAction SilentlyContinue).Release
if (-not $release -or $release -lt 528040) {
  throw "Máy chưa có .NET Framework 4.8. Tải tại https://dotnet.microsoft.com/download/dotnet-framework/net48 rồi chạy lại."
}

# Tìm exe: cạnh script (gói cài đặt) hoặc trong bin\ (máy phát triển).
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Source = @((Join-Path $Here "ksk-signer-host.exe"), (Join-Path $Here "build\ksk-signer-host.exe"), (Join-Path $Here "bin\ksk-signer-host.exe")) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $Source) { throw "Không tìm thấy ksk-signer-host.exe cạnh install.ps1." }

$InstallDir = Join-Path $env:LOCALAPPDATA "KskSigner"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$Exe = Join-Path $InstallDir "ksk-signer-host.exe"
# Dừng host cũ đang chạy (nếu có) để ghi đè được.
Get-Process -Name "ksk-signer-host" -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force -ErrorAction SilentlyContinue
Copy-Item -Path $Source -Destination $Exe -Force
Unblock-File -Path $Exe -ErrorAction SilentlyContinue

$ManifestPath = Join-Path $InstallDir "$HostName.json"
$Manifest = [ordered]@{
  name            = $HostName
  description     = "KSK Signer - ky so phieu kham suc khoe bang USB Token"
  path            = $Exe
  type            = "stdio"
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
[IO.File]::WriteAllText($ManifestPath, ($Manifest | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))

$Browsers = [ordered]@{
  "Chrome"   = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
  "Edge"     = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
  "Cốc Cốc"  = "HKCU:\Software\CocCoc\Browser\NativeMessagingHosts\$HostName"
  "Chromium" = "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName"
}
foreach ($b in $Browsers.GetEnumerator()) {
  New-Item -Path $b.Value -Force | Out-Null
  Set-ItemProperty -Path $b.Value -Name "(default)" -Value $ManifestPath
}

# Tự kiểm tra: gửi lệnh "hello" theo giao thức native messaging.
$psi = New-Object Diagnostics.ProcessStartInfo $Exe
$psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.CreateNoWindow = $true
$p = [Diagnostics.Process]::Start($psi)
$body = [Text.Encoding]::UTF8.GetBytes('{"id":1,"cmd":"hello"}')
$p.StandardInput.BaseStream.Write([BitConverter]::GetBytes($body.Length), 0, 4)
$p.StandardInput.BaseStream.Write($body, 0, $body.Length)
$p.StandardInput.BaseStream.Flush()
$len = New-Object byte[] 4
[void]$p.StandardOutput.BaseStream.Read($len, 0, 4)
$resp = New-Object byte[] ([BitConverter]::ToInt32($len, 0))
[void]$p.StandardOutput.BaseStream.Read($resp, 0, $resp.Length)
$p.StandardInput.Close(); $p.WaitForExit(3000) | Out-Null
$hello = [Text.Encoding]::UTF8.GetString($resp)

Write-Host ""
Write-Host "Đã cài KSK Signer Host vào: $InstallDir"
Write-Host "Trình duyệt: $($Browsers.Keys -join ', ')"
Write-Host "Extension được phép: $ExtensionId"
Write-Host "Tự kiểm tra: $hello"
Write-Host ""
Write-Host "Hãy ĐÓNG HẲN trình duyệt rồi mở lại, sau đó bấm 'Kiểm tra lại' trong bảng ký số."

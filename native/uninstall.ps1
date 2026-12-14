# Gỡ KSK Signer Host của người dùng hiện tại.
$HostName = "vn.ksk_signer.host"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
foreach ($key in @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
  "HKCU:\Software\CocCoc\Browser\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName"
)) {
  if (Test-Path $key) { Remove-Item -Path $key -Force; Write-Host "Đã gỡ $key" }
}
$InstallDir = Join-Path $env:LOCALAPPDATA "KskSigner"
Get-Process -Name "ksk-signer-host" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
if (Test-Path $InstallDir) { Remove-Item -Path $InstallDir -Recurse -Force; Write-Host "Đã xoá $InstallDir" }

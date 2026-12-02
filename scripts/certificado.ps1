# Genera el certificado autofirmado para HTTPS local.
#
# Uso (sin permisos de administrador):
#   .\scripts\certificado.ps1
#   .\scripts\certificado.ps1 -IpExtra 192.168.1.50
#
# Crea certs/pantalla-tv.pfx y certs/passphrase.txt.
# Volvé a ejecutarlo si cambia la IP de la PC.

param(
    [string]$IpExtra = '',
    [int]$Years = 5
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$certs = Join-Path $root 'certs'
New-Item -ItemType Directory -Force -Path $certs | Out-Null

$ips = @('127.0.0.1')
Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    ForEach-Object { $ips += $_.IPAddress }
if ($IpExtra) { $ips += $IpExtra }
$ips = $ips | Select-Object -Unique

$san = ($ips | ForEach-Object { "IPAddress=$_" }) -join '&'
$extension = "2.5.29.17={text}$san&DNS=localhost&DNS=pantalla-tv"

$cert = New-SelfSignedCertificate `
    -Subject 'CN=Pantalla TV' `
    -CertStoreLocation 'Cert:\CurrentUser\My' `
    -NotAfter (Get-Date).AddYears($Years) `
    -KeyAlgorithm RSA `
    -KeyLength 2048 `
    -HashAlgorithm SHA256 `
    -TextExtension @($extension)

$passphrase = 'pantalla-tv-local'
$secure = ConvertTo-SecureString -String $passphrase -Force -AsPlainText
$pfx = Join-Path $certs 'pantalla-tv.pfx'

Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $secure | Out-Null
Set-Content -Path (Join-Path $certs 'passphrase.txt') -Value $passphrase -NoNewline -Encoding ASCII
Remove-Item ("Cert:\CurrentUser\My\" + $cert.Thumbprint) -Force

Write-Host "Certificado creado: $pfx" -ForegroundColor Green
Write-Host "IPs incluidas: $($ips -join ', ')"
Write-Host "Reinicia el servidor para que tome HTTPS."

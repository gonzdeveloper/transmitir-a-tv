# Abre el puerto del servidor en el firewall de Windows.
#
# Uso normal (PowerShell como Administrador):
#   .\firewall.ps1
#   .\firewall.ps1 -Port 8091
#   .\firewall.ps1 -Remove
#
# Sin permisos de administrador el script no puede crear la regla.

param(
    [int]$Port = 8099,
    [switch]$Remove
)

$ruleName = "Pantalla TV (TCP $Port)"

$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host ""
    Write-Host "Hace falta una consola elevada." -ForegroundColor Yellow
    Write-Host "Cerrá esta ventana, abrí PowerShell con clic derecho > Ejecutar como administrador y repetí el comando."
    Write-Host ""
    exit 1
}

if ($Remove) {
    Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
    Write-Host "Regla eliminada: $ruleName" -ForegroundColor Green
    exit 0
}

Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue

New-NetFirewallRule `
    -DisplayName $ruleName `
    -Direction Inbound `
    -Protocol TCP `
    -LocalPort $Port `
    -Action Allow `
    -Profile Private, Domain `
    -Description "Permite que la tele de la red local abra el stream de Pantalla TV." | Out-Null

Write-Host "Regla creada: $ruleName (perfiles Private y Domain)" -ForegroundColor Green
Write-Host "Si tu red esta marcada como 'Publica' la regla no aplica: cambiala a 'Privada' en Configuracion > Red."

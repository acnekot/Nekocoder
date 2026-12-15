# Publishes win-gui-driver.exe as a NativeAOT executable for Windows x64.
# Requires the .NET 10 SDK plus MSVC build tools (Desktop C++ workload) on the build machine.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$outDir = Join-Path $PSScriptRoot 'publish\win-x64'
dotnet publish -c Release -r win-x64 -p:PublishAot=true -o $outDir
if ($LASTEXITCODE -ne 0) {
    Write-Error "NativeAOT publish failed (exit code $LASTEXITCODE). MSVC build tools are required for PublishAot."
    exit $LASTEXITCODE
}

Write-Host "Published $outDir\win-gui-driver.exe"

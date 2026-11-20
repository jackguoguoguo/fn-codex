param(
    [string]$Go = 'go',
    [string]$Fnpack = 'fnpack'
)

$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    $env:GOOS = 'linux'
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    New-Item -ItemType Directory -Force 'fn-codex-ui/app/server', 'dist' | Out-Null
    & $Go build -trimpath -ldflags '-s -w' -o 'fn-codex-ui/app/server/workbench' .
    if ($LASTEXITCODE -ne 0) { throw 'Go build failed' }

    Push-Location 'fn-codex-ui'
    try {
        & $Fnpack build --nosign
        if ($LASTEXITCODE -ne 0) { throw 'fnpack build failed' }
        $package = Get-Item -LiteralPath 'fn-codex-ui.fpk'
        $version = (Select-String -Path manifest -Pattern '^version\s*=\s*(\S+)').Matches[0].Groups[1].Value
        $output = Join-Path $PSScriptRoot "dist/fn-codex-ui-$version-x86_64.fpk"
        Move-Item -LiteralPath $package.FullName -Destination $output -Force
        Get-Item -LiteralPath $output
    } finally {
        Pop-Location
    }
} finally {
    Pop-Location
}

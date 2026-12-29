# chisle — PowerShell shim. Delegates to the Node installer via npx.
#
#   irm https://raw.githubusercontent.com/JayPokale/Chisle/main/install.ps1 | iex
#
# Or, from a local clone:  ./install.ps1 [flags]
# Flags forward to bin/install.js (see: npx chisle --help).

$ErrorActionPreference = 'Stop'
$Repo = 'JayPokale/Chisle'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error 'chisle: Node.js >=18 is required. Install from https://nodejs.org and re-run.'
  exit 1
}

# Empty when piped to iex: there is no script file, so no clone to look in.
if ($PSScriptRoot -and (Test-Path -LiteralPath "$PSScriptRoot/bin/install.js")) {
  & node "$PSScriptRoot/bin/install.js" @args
  exit $LASTEXITCODE
}

if (-not (Get-Command npx -ErrorAction SilentlyContinue)) {
  Write-Error 'chisle: npx not found (ships with npm). Install Node.js >=18 from https://nodejs.org.'
  exit 1
}

# npm's npx.ps1 evaluates this line again in its own scope, where @args is empty:
# --dry-run would be dropped and a full install would run.
$forward = $args
& npx -y "github:$Repo" -- @forward
# Under iex, exit would close the user's window.
if ($PSScriptRoot) { exit $LASTEXITCODE }

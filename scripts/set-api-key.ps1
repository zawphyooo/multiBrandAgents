# Update the API key MBA reads on Windows (default: user environment variable ANTHROPIC_API_KEY).
# Usage: powershell -ExecutionPolicy Bypass -File scripts\set-api-key.ps1 [-Name VARIABLE_NAME]
# The key is typed hidden and stored only in your user environment (not in MBA files).
param([string]$Name = 'ANTHROPIC_API_KEY')
if ($Name -notmatch '^[A-Za-z_][A-Za-z0-9_]{0,63}$') { Write-Error "Invalid variable name: $Name"; exit 1 }
$secure = Read-Host -AsSecureString "New value for $Name (input hidden, empty = remove)"
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
if ([string]::IsNullOrEmpty($key)) {
  [Environment]::SetEnvironmentVariable($Name, $null, 'User')
  Write-Host "Removed $Name from your user environment. Restart MBA (start.cmd) to apply."
} else {
  [Environment]::SetEnvironmentVariable($Name, $key, 'User')
  Write-Host "Saved $Name ($($key.Length) characters) in your user environment. Close this window and start MBA again (start.cmd) to use it."
}
Remove-Variable key

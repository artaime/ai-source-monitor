param([ValidateSet('start','stop','restart','status')][string]$Action = 'status')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Push-Location -LiteralPath $PSScriptRoot
try {
    $entry = Join-Path $PSScriptRoot 'server.ts'
    $port = node --env-file-if-exists=.env -p 'Number(process.env.PORT || 4617)'
    if ($LASTEXITCODE -ne 0 -or $port -notmatch '^\d+$' -or [int]$port -notin 1..65535) { throw 'Invalid PORT' }
    $url = "http://127.0.0.1:$port"
    $listener = Get-NetTCPConnection -State Listen | Where-Object {
        $_.LocalPort -eq $port -and $_.LocalAddress -in '127.0.0.1','0.0.0.0','::'
    }
    if ($listener) {
        if (@($listener).Count -ne 1) { throw "Multiple listeners on $port" }
        $owner = Get-Process -Id $listener.OwningProcess
        $command = ([string](Get-CimInstance Win32_Process -Filter "ProcessId=$($owner.Id)").CommandLine).TrimEnd()
        $absolute = $command -and $command.EndsWith(' --env-file-if-exists=.env "' + $entry + '"')
        # Older launches used a relative entry point. Verify the built page too.
        $relative = $command -and $command.EndsWith(' --env-file-if-exists=.env server.ts')
        if ($owner.ProcessName -ne 'node' -or !($absolute -or $relative)) {
            throw "Port $port belongs to another process. No changes made."
        }
        if (!$absolute) {
            $page = Invoke-WebRequest "$url/" -UseBasicParsing -TimeoutSec 4
            if ($page.Content.Trim() -cne [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'dist/index.html')).Trim()) {
                throw '无法验证正在运行的AI信源监测平台版本。'
            }
        }
        if ($Action -in 'start','status') { "AI信源监测平台运行中 ($($owner.Id)) $url"; return }
        Stop-Process -InputObject $owner
        if (!$owner.WaitForExit(5000)) { throw 'Stop timed out' }
        'AI信源监测平台已停止'
        if ($Action -eq 'stop') { return }
    } elseif ($Action -in 'status','stop') { 'AI信源监测平台未运行'; return }

    if (!(Test-Path dist/index.html)) { throw 'Run npm run build first.' }
    $child = Start-Process -FilePath (Get-Command node.exe).Source -WorkingDirectory $PSScriptRoot -ArgumentList @(
        '--env-file-if-exists=.env', ('"' + $entry + '"')
    ) -WindowStyle Hidden -PassThru
    for ($i=0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 500
        if ($child.HasExited) { throw 'Startup failed. Run npm start to see the error.' }
        try { $null = Invoke-RestMethod "$url/auth/me" -TimeoutSec 2 } catch { continue }
        if (Get-NetTCPConnection -State Listen -LocalPort $port -OwningProcess $child.Id -ErrorAction SilentlyContinue) {
            "AI信源监测平台已启动 ($($child.Id)) $url"
            return
        }
    }
    throw 'Startup not confirmed. Check service.ps1 status.'
} finally { Pop-Location }

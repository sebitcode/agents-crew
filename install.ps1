# Agents Crew installer shim for Windows PowerShell 5.1 and PowerShell 7.
# It only finds Node.js, gets the repository and runs scripts/install.mjs.
#   irm https://raw.githubusercontent.com/sebitcode/agents-crew/main/install.ps1 | iex
# With options:
#   & ([scriptblock]::Create((irm <url>))) --only claude
# For automation: irm <url> | iex; exit $LASTEXITCODE
# AGENTS_CREW_REF picks a branch or tag (default: main).
#
# Everything stays inside one script block, so `irm | iex` leaks nothing into your session
# and never calls exit there.

& {
    # First argument: the path of this file, empty when piped. The rest go to the installer.
    $self = [string]$args[0]
    $forward = @()
    for ($i = 1; $i -lt $args.Count; $i++) {
        # PowerShell turns "claude,codex" into an array: join it again.
        $forward += (@($args[$i]) -join ',')
    }

    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    # Empty under `irm | iex` and in a script block, also when those run inside a script.
    $fromFile = [bool]$self
    $code = 1
    $temp = $null

    try {
        $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        $help = 'Node.js 18 or newer is required. Get it from https://nodejs.org/ or run: winget install OpenJS.NodeJS.LTS'
        if (-not $node) { throw $help }
        $ErrorActionPreference = 'Continue'
        $version = [string](& $node.Source -p 'process.versions.node')
        $ErrorActionPreference = 'Stop'
        if ([int]($version.Split('.')[0]) -lt 18) { throw "$help (found $version)" }

        $script = $null
        if ($fromFile) {
            # Use the neighbour only in a clone of this plugin, never a stranger's scripts/install.mjs.
            $root = Split-Path -Parent $self
            $local = Join-Path $root 'scripts\install.mjs'
            $manifest = Join-Path $root '.claude-plugin\plugin.json'
            if ((Test-Path -LiteralPath $local) -and (Test-Path -LiteralPath $manifest)) {
                try {
                    if ((Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).name -ceq 'agents-crew') { $script = $local }
                } catch {
                    # Unreadable manifest: not our clone, download.
                }
            }
        }

        if (-not $script) {
            $ref = $env:AGENTS_CREW_REF
            if (-not $ref) { $ref = 'main' }
            if (($ref -cnotmatch '^[A-Za-z0-9._/-]+\z') -or $ref.Contains('..')) { throw "invalid AGENTS_CREW_REF: $ref" }

            $tar = $null
            if ($env:SystemRoot) {
                $system = Join-Path $env:SystemRoot 'System32\tar.exe'
                if (Test-Path -LiteralPath $system) { $tar = $system }
            }
            if (-not $tar) {
                $found = Get-Command tar -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($found) { $tar = $found.Source }
            }
            if (-not $tar) { throw 'tar is required (included in Windows 10 1803 and newer).' }

            $temp = Join-Path ([IO.Path]::GetTempPath()) ('agents-crew-' + [Guid]::NewGuid().ToString('N'))
            New-Item -ItemType Directory -Path $temp | Out-Null
            $source = Join-Path $temp 'source'
            New-Item -ItemType Directory -Path $source | Out-Null
            $archive = Join-Path $temp 'source.tar.gz'
            $url = "https://codeload.github.com/sebitcode/agents-crew/tar.gz/$ref"

            $protocol = [Net.ServicePointManager]::SecurityProtocol
            try {
                # Windows PowerShell 5.1 may not offer TLS 1.2 by default. 0 means "let the system choose".
                if ([int]$protocol -ne 0) {
                    [Net.ServicePointManager]::SecurityProtocol = $protocol -bor [Net.SecurityProtocolType]::Tls12
                }
                Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing
            } finally {
                [Net.ServicePointManager]::SecurityProtocol = $protocol
            }

            $ErrorActionPreference = 'Continue'
            & $tar -xzf $archive -C $source --strip-components=1
            $ErrorActionPreference = 'Stop'
            if ($LASTEXITCODE -ne 0) { throw 'could not extract the download.' }
            $script = Join-Path (Join-Path $source 'scripts') 'install.mjs'
            if (-not (Test-Path -LiteralPath $script)) { throw "ref $ref has no scripts/install.mjs." }
        }

        # Windows PowerShell 5.1 can turn native stderr into terminating errors under 'Stop'.
        $ErrorActionPreference = 'Continue'
        & $node.Source $script @forward
        $code = $LASTEXITCODE
    } catch {
        Write-Host "agents-crew: $($_.Exception.Message)" -ForegroundColor Red
        $code = 1
    } finally {
        if ($temp) { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    if ($fromFile) { exit $code }
    $global:LASTEXITCODE = $code
} "$PSCommandPath" @args

param(
    [ValidateSet('start','stop','restart','status','logs','update','uninstall','backup','help')]
    [string]$Command = 'help',
    [string]$BackupDirectory
)
$ErrorActionPreference = 'Stop'
function Resolve-PhysicalDirectory([string]$Path, [int]$Depth = 0) {
    if ($Depth -gt 64) { throw 'Directory link depth exceeded.' }
    $dir = Get-Item -LiteralPath $Path -Force
    if (!$dir.PSIsContainer) { throw "Directory required: $Path" }
    if ($dir.LinkType -and $dir.Target) {
        $target = @($dir.Target)[0]
        if (![IO.Path]::IsPathRooted($target)) { $target = Join-Path $dir.Parent.FullName $target }
        return Resolve-PhysicalDirectory $target ($Depth + 1)
    }
    if (!$dir.Parent) { return $dir.FullName }
    return Join-Path (Resolve-PhysicalDirectory $dir.Parent.FullName $Depth) $dir.Name
}
Push-Location -LiteralPath $PSScriptRoot
try {
    switch ($Command) {
        { $_ -in 'start','update' } {
            $config = docker compose config --format json | ConvertFrom-Json
            if ($LASTEXITCODE -ne 0) { throw 'Invalid Compose configuration.' }
            $mount = $config.services.filmgallery.volumes | Where-Object { $_.type -eq 'bind' -and $_.target -eq '/srv/filmgallery' }
            $src = Resolve-PhysicalDirectory $mount.source
            $project = Resolve-PhysicalDirectory $PSScriptRoot
            $sep = [IO.Path]::DirectorySeparatorChar
            if (("$src$sep").StartsWith("$project$sep", [StringComparison]::OrdinalIgnoreCase)) { throw 'The library must be outside the deployment directory.' }
            docker compose up -d
        }
        'stop'      { docker compose stop }
        'restart'   { docker compose restart }
        'uninstall' { docker compose down }
        'status'    { docker compose ps -a }
        'logs'      { docker compose logs -f --tail=100 }
        'backup' {
            if (!(Test-Path -LiteralPath $BackupDirectory -PathType Container)) { throw 'Existing backup directory required.' }
            $id = docker compose ps -aq filmgallery
            if ($LASTEXITCODE -ne 0 -or !$id) { throw 'Stop the existing container before backing up.' }
            $info = docker inspect $id | ConvertFrom-Json
            if ($LASTEXITCODE -ne 0 -or $info.State.Status -ne 'exited') { throw 'Stop FilmGallery before backing up.' }
            $mount = @($info.Mounts | Where-Object { $_.Type -eq 'bind' -and $_.Destination -eq '/srv/filmgallery' })
            if ($mount.Count -ne 1) { throw 'Expected exactly one library bind mount.' }
            $config = docker compose config --format json | ConvertFrom-Json
            if ($LASTEXITCODE -ne 0) { throw 'Invalid Compose configuration.' }
            $configured = @($config.services.filmgallery.volumes | Where-Object { $_.type -eq 'bind' -and $_.target -eq '/srv/filmgallery' })
            if ($configured.Count -ne 1) { throw 'Expected exactly one configured library bind mount.' }
            $src = Resolve-PhysicalDirectory $configured[0].source
            # Docker Desktop may report its VM-side mount path rather than the
            # Windows source. If so, bind the stopped container to the exact
            # current Compose service configuration using its immutable labels.
            $nativeMatch = $false
            if (Test-Path -LiteralPath $mount[0].Source -PathType Container) {
                $inspected = Resolve-PhysicalDirectory $mount[0].Source
                $nativeMatch = [string]::Equals($src, $inspected, [StringComparison]::OrdinalIgnoreCase)
                if (!$nativeMatch) { throw 'Container library bind differs from the configured library.' }
            } else {
                $hashOutput = @(docker compose config --hash filmgallery)
                if ($LASTEXITCODE -ne 0 -or $hashOutput.Count -ne 1 -or $hashOutput[0] -notmatch '^filmgallery\s+([a-fA-F0-9]+)$') {
                    throw 'Unable to verify the Compose service configuration.'
                }
                $expectedHash = $Matches[1]
                $labels = $info.Config.Labels
                if ($labels.'com.docker.compose.service' -ne 'filmgallery' -or
                    $labels.'com.docker.compose.project' -ne $config.name -or
                    $labels.'com.docker.compose.config-hash' -ne $expectedHash) {
                    throw 'The stopped container does not match the current Compose configuration.'
                }
            }
            $dest = Resolve-PhysicalDirectory $BackupDirectory
            $sep = [IO.Path]::DirectorySeparatorChar
            if (("$dest$sep").StartsWith("$src$sep", [StringComparison]::OrdinalIgnoreCase)) {
                throw 'Use a backup directory outside the library.'
            }
            $out = Join-Path $dest ("filmgallery-" + [Guid]::NewGuid() + ".tar")
            $partial = "$out.partial"
            $checksum = "$out.sha256"
            $checksumPartial = "$checksum.partial"
            $archiveMoved = $false
            $partialCreated = $false
            $checksumCreated = $false
            $complete = $false
            try {
                $file = [IO.File]::Open($partial, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
                $file.Close()
                $partialCreated = $true
                $archiveName = [IO.Path]::GetFileName($partial)
                # Root in the helper can read a library owned by the service UID;
                # Docker Desktop maps the backup bind back to the current host ACL.
                docker run --rm --network none --user 0 --volumes-from "${id}:ro" --volume "${dest}:/backup" --entrypoint /bin/sh $info.Image -c 'test -s /srv/filmgallery/film.db && test -d /srv/filmgallery/uploads && exec flock --shared --nonblock /srv/filmgallery/.filmgallery.lock tar -C /srv/filmgallery -cf "/backup/$1" .' sh $archiveName
                if ($LASTEXITCODE -ne 0) { throw 'Archive creation failed.' }
                tar -tf $partial | Out-Null
                if ($LASTEXITCODE -ne 0) { throw 'Archive validation failed.' }
                $sha256 = [Security.Cryptography.SHA256]::Create()
                try {
                    $archiveStream = [IO.File]::OpenRead($partial)
                    try {
                        $hash = [BitConverter]::ToString($sha256.ComputeHash($archiveStream)).Replace('-', '').ToLowerInvariant()
                    } finally { $archiveStream.Dispose() }
                } finally { $sha256.Dispose() }
                $file = [IO.File]::Open($checksumPartial, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
                $checksumCreated = $true
                try {
                    $bytes = [Text.Encoding]::ASCII.GetBytes("$hash  $([IO.Path]::GetFileName($out))`n")
                    $file.Write($bytes, 0, $bytes.Length)
                } finally { $file.Close() }
                # File.Move fails rather than replacing a previous backup.
                [IO.File]::Move($partial, $out)
                $archiveMoved = $true
                [IO.File]::Move($checksumPartial, $checksum)
                $complete = $true
                Write-Output $out
            } finally {
                if ($partialCreated -and (Test-Path -LiteralPath $partial)) { Remove-Item -LiteralPath $partial -Force }
                if ($checksumCreated -and (Test-Path -LiteralPath $checksumPartial)) { Remove-Item -LiteralPath $checksumPartial -Force }
                if ($archiveMoved -and !$complete -and (Test-Path -LiteralPath $out)) { Remove-Item -LiteralPath $out -Force }
            }
        }
        'help' { Write-Output 'Usage: deploy.ps1 start|stop|restart|status|logs|update|uninstall|backup BACKUP_DIR'; return }
    }
    if ($LASTEXITCODE -ne 0) { throw "Deployment command failed ($LASTEXITCODE)." }
} finally { Pop-Location }

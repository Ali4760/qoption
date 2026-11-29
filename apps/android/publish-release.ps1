$ErrorActionPreference = 'Stop'
$appRoot = $PSScriptRoot
$gradle = Get-Content (Join-Path $appRoot 'app\build.gradle') -Raw
if ($gradle -notmatch '\bversionCode\s+(\d+)') { throw 'Could not read versionCode from app/build.gradle.' }
$versionCode = $Matches[1]
if ($gradle -notmatch "\bversionName\s+['""]([^'""]+)['""]") { throw 'Could not read versionName from app/build.gradle.' }
$versionName = $Matches[1]

$ghCmd = Get-Command gh -ErrorAction SilentlyContinue
$gh = if ($ghCmd) { $ghCmd.Source } else { Join-Path $env:LOCALAPPDATA 'Programs\GitHub CLI\bin\gh.exe' }
if (!(Test-Path $gh)) { throw 'GitHub CLI (gh) is not installed.' }

$ErrorActionPreference = 'Continue'
& $gh auth status 2>&1 | Out-Null
$authExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($authExit -ne 0) {
    throw 'GitHub CLI is not signed in. Run "gh auth login" once in PowerShell, then re-run this script.'
}

& (Join-Path $appRoot 'build-release.ps1')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$apk = Join-Path $appRoot 'output\Qoption.apk'
if (!(Test-Path $apk)) { throw "Built APK not found at $apk" }

$tag = "android-v$versionName"
$title = "Qoption Android v$versionName (build $versionCode)"
$notes = "Signed Android release build $versionCode (v$versionName)."

$ErrorActionPreference = 'Continue'
& $gh release view $tag --repo Ali4760/qoption 2>&1 | Out-Null
$releaseExists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = 'Stop'
if ($releaseExists) {
    & $gh release upload $tag $apk --repo Ali4760/qoption --clobber
    if ($LASTEXITCODE -ne 0) { throw "Failed to upload APK to existing release $tag." }
    & $gh release edit $tag --repo Ali4760/qoption --title $title --notes $notes --latest
} else {
    & $gh release create $tag $apk --repo Ali4760/qoption --title $title --notes $notes --latest
}
if ($LASTEXITCODE -ne 0) { throw "Failed to publish GitHub release $tag." }

Write-Host "Published $tag with $apk as the latest GitHub release."

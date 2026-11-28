$ErrorActionPreference = 'Stop'
$appRoot = $PSScriptRoot
$signing = Join-Path $appRoot '.local'
$store = Join-Path $signing 'qoption-release.p12'
$passwordFile = Join-Path $signing 'qoption-release.password'
$output = Join-Path $appRoot 'output'
$googleServices = Join-Path $appRoot 'app\google-services.json'
if (!(Test-Path $googleServices)) {
    throw 'Missing apps/android/app/google-services.json. Download it from Firebase Console (or copy google-services.json.example).'
}
$sdk = $env:ANDROID_HOME
if (!$sdk) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
if (!(Test-Path (Join-Path $sdk 'platforms\android-36'))) {
    throw 'Android SDK Platform 36 is required. Set ANDROID_HOME to your Android SDK directory.'
}
$tools = Get-ChildItem (Join-Path $sdk 'build-tools') -Directory |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$tools) { throw 'Install Android SDK Build Tools before building Qoption.' }

if ((Test-Path $store) -ne (Test-Path $passwordFile)) {
    throw 'Restore both original signing files from the same Qoption release before building again.'
}

$oldAndroidHome = $env:ANDROID_HOME
$oldStore = $env:QOPTION_ANDROID_KEYSTORE
$oldPassword = $env:QOPTION_ANDROID_STORE_PASSWORD
try {
    $env:ANDROID_HOME = $sdk
    $env:QOPTION_ANDROID_KEYSTORE = $store
    if (!(Test-Path $store)) {
        New-Item -ItemType Directory -Path $signing -Force | Out-Null
        $secret = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
        $env:QOPTION_ANDROID_STORE_PASSWORD = $secret
        keytool -genkeypair -storetype PKCS12 -keystore $store -storepass:env QOPTION_ANDROID_STORE_PASSWORD -alias qoption -keyalg RSA -keysize 4096 -validity 10000 -dname 'CN=Qoption,O=Qoption'
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the Qoption release signing key.' }
        ConvertTo-SecureString $secret -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -LiteralPath $passwordFile
    } else {
        $protected = Get-Content -LiteralPath $passwordFile | ConvertTo-SecureString
        $env:QOPTION_ANDROID_STORE_PASSWORD = [System.Net.NetworkCredential]::new('', $protected).Password
    }

    & (Join-Path $appRoot 'gradlew.bat') -p $appRoot --no-daemon :app:assembleRelease :app:lintRelease
    if ($LASTEXITCODE -ne 0) { throw 'The Android build or lint check failed.' }
    $apk = Join-Path $appRoot 'app\build\outputs\apk\release\app-release.apk'
    & (Join-Path $tools.FullName 'apksigner.bat') verify --verbose $apk
    if ($LASTEXITCODE -ne 0) { throw 'The release APK signature did not verify.' }
    New-Item -ItemType Directory -Path $output -Force | Out-Null
    Copy-Item -LiteralPath $apk -Destination (Join-Path $output 'Qoption.apk')
} finally {
    $env:ANDROID_HOME = $oldAndroidHome
    $env:QOPTION_ANDROID_KEYSTORE = $oldStore
    $env:QOPTION_ANDROID_STORE_PASSWORD = $oldPassword
}

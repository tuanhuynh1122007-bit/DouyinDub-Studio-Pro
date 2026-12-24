@echo off
chcp 65001 >nul
setlocal
set "ROOT=%~dp0"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"

if exist "%LOCALAPPDATA%\Android\jdk21\bin\java.exe" (
    set "JAVA_HOME=%LOCALAPPDATA%\Android\jdk21"
)
if exist "%LOCALAPPDATA%\Android\Sdk" (
    set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
    set "ANDROID_SDK_ROOT=%LOCALAPPDATA%\Android\Sdk"
)

echo ==================================================
echo   DouyinDub Studio Pro - Dong goi Android .APK
echo ==================================================

cd /d "%ROOT%frontend"
echo [1/3] Bien dich giao dien ^& bo xu ly doc lap...
call npm run build
if errorlevel 1 exit /b 1

echo [2/3] Dong bo sang du an Android Capacitor...
call npx cap sync android
if errorlevel 1 exit /b 1

echo [3/3] Bien dich Native Java/MLKit va ky so DouyinDub-Studio-Pro.apk...
cd /d "%ROOT%frontend\android"
call .\gradlew.bat assembleRelease --no-daemon
if errorlevel 1 exit /b 1

if not exist "%ROOT%release" mkdir "%ROOT%release"
copy /Y "%ROOT%frontend\android\app\build\outputs\apk\release\app-release.apk" "%ROOT%release\DouyinDub-Studio-Pro.apk" >nul
copy /Y "%ROOT%frontend\android\app\build\outputs\apk\release\app-release.apk" "%USERPROFILE%\Downloads\DouyinDub-Studio-Pro.apk" >nul

echo.
echo [THANH CONG] Da xuat file APK tai:
echo   1. %ROOT%release\DouyinDub-Studio-Pro.apk
echo   2. %USERPROFILE%\Downloads\DouyinDub-Studio-Pro.apk
endlocal

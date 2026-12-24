@echo off
chcp 65001 >nul
setlocal
set "ROOT=%~dp0"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"

echo ==================================================
echo   DouyinDub Studio Pro (PC Local) - Dang khoi dong...
echo ==================================================

if not exist "%ROOT%backend\.venv\Scripts\python.exe" (
    echo [LOI] Khong tim thay backend\.venv\Scripts\python.exe
    pause
    exit /b 1
)

echo [1/3] Khoi dong Backend FastAPI (127.0.0.1:8000)...
start "DouyinDub Backend" /D "%ROOT%backend" cmd /k "set PYTHONUTF8=1&& set PYTHONIOENCODING=utf-8&& .venv\Scripts\python.exe -m uvicorn main:app --host 127.0.0.1 --port 8000"

echo [2/3] Khoi dong Frontend Vite (127.0.0.1:5173)...
start "DouyinDub Frontend" /D "%ROOT%frontend" cmd /k "npm run dev"

echo [3/3] Cho 3 giay va mo trinh duyet...
timeout /t 3 /nobreak >nul
start "" "http://127.0.0.1:5173"

echo.
echo Hoan tat! Studio PC dang chay doc lap tai http://127.0.0.1:5173
endlocal

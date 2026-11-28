@echo off
chcp 936 >nul
cd /d "%~dp0"

set "PYEXE=python"
where python >nul 2>nul
if errorlevel 1 set "PYEXE=C:\Users\15648\.workbuddy\binaries\python\versions\3.13.12\python.exe"

start "demo-server" /min cmd /c "%PYEXE% -m http.server 8765 --bind 127.0.0.1"
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:8765/mock-inventory.html"
exit

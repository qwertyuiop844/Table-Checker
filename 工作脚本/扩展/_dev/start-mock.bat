@echo off
cd /d "%~dp0"
echo.
echo   Mock gongdan page:  http://127.0.0.1:8765/mock-gongdan.html
echo.
echo   Keep this window open while you test.
echo   Close it (or press Ctrl+C) to stop the server.
echo.
python -m http.server 8765 --bind 127.0.0.1

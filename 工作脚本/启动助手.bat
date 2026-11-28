@echo off
rem ============================================================
rem  Launcher for the work-order checking assistant.
rem  Kept ASCII-only on purpose: cmd.exe reads .bat in the local
rem  code page (GBK on Chinese Windows), so Chinese comments here
rem  would be garbled and break parsing.
rem ============================================================
setlocal enabledelayedexpansion
set "HERE=%~dp0"

for %%P in (
  "D:\python.exe"
  "%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
  "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
  "%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
  "C:\Python313\python.exe"
  "C:\Python312\python.exe"
  "C:\Program Files\Python313\python.exe"
  "C:\Program Files\Python312\python.exe"
) do (
  if exist %%P (
    %%P -c "import tkinter" >nul 2>&1
    if !errorlevel!==0 (
      set "PYW=%%~dpPpythonw.exe"
      if exist "!PYW!" (
        start "" "!PYW!" "%HERE%run.py"
      ) else (
        start "" %%P "%HERE%run.py"
      )
      exit /b 0
    )
  )
)

echo.
echo  No Python with tkinter was found, so the GUI cannot start.
echo  Install Python 3.11+ from python.org (keep "tcl/tk" checked),
echo  then add its path to the list inside this .bat file.
echo.
pause
exit /b 1

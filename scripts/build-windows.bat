@echo off
setlocal
cd /d "%~dp0\.."

where cargo >nul 2>nul
if errorlevel 1 (
  echo Rust was not found on PATH. Install it from https://rustup.rs/ and reopen this terminal.
  exit /b 1
)

where cl.exe >nul 2>nul
if errorlevel 1 (
  set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
  if not exist "%VSWHERE%" (
    echo Visual Studio Build Tools with Desktop development with C++ are required.
    exit /b 1
  )
  for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSROOT=%%i"
  if not defined VSROOT (
    echo Visual Studio C++ build tools were not found.
    exit /b 1
  )
  call "%VSROOT%\VC\Auxiliary\Build\vcvars64.bat" >nul
  if errorlevel 1 exit /b 1
)

call npm run build
exit /b %errorlevel%

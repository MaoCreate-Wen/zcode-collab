@echo off
setlocal
set "ROOT=%~dp0.."
if not exist "%USERPROFILE%\.zcode-collab" mkdir "%USERPROFILE%\.zcode-collab"
cd /d "%ROOT%"
node "%ROOT%\gateway\zcode-bridge.mjs" >> "%USERPROFILE%\.zcode-collab\gateway.log" 2>&1

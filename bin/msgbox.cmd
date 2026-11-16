@echo off
setlocal
node "%~dp0msgbox.mjs" %*
exit /b %ERRORLEVEL%

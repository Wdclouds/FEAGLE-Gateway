@echo off
cd /d "%~dp0..\.."
call feagle.cmd stop %*
pause

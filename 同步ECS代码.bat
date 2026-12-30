@echo off
REM [NOTE] 仅原阿里云 ECS 同步使用；Windows 本机特供版部署不需要此脚本，详见 docs/windows-local.md
call "%~dp0scripts\sync-ecs.bat" %*

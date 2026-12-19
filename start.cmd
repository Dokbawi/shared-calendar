@echo off
cd /d "%~dp0"
node server/access/main.mjs
if errorlevel 1 pause

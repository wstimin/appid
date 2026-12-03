@echo off
cd /d "%~dp0"
node setup.mjs
node --env-file=.env launcher.mjs
pause

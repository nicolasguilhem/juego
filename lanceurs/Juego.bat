@echo off
cd /d "%~dp0.."
where node >nul 2>nul || (echo Node.js 24 ou plus recent est necessaire ^(voir docs\installation.md^) & pause & exit /b 1)
if not exist node_modules call npm install
call npm start
echo Juego s'est arrete.
pause

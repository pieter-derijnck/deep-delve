@echo off
title Deep Delve
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get the LTS version from https://nodejs.org & pause & exit /b)
if not exist node_modules (echo Installing, one moment... & call npm install)
start "" http://localhost:8000
node server.js
pause

@echo off
cd /d "%~dp0\..\.."
node tools\local-pdf-agent\agent.mjs --config tools\local-pdf-agent\config.json

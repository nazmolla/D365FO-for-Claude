@echo off
rem F&O Studio CLI: fno-studio status | config | project | help
if "%~1"=="" (
    node "%~dp0..\launcher\launcher.js" help
) else (
    node "%~dp0..\launcher\launcher.js" %*
)

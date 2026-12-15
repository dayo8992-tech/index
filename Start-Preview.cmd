@echo off
setlocal
cd /d "%~dp0"
echo YOLO26n Fire and Smoke - local preview
echo Open http://127.0.0.1:8000 in Chrome or Edge after the server starts.
echo Press Ctrl+C to stop the server.
echo.
where py >nul 2>nul
if not errorlevel 1 (
  py -3 -m http.server 8000 --bind 127.0.0.1
  goto end
)
where python >nul 2>nul
if not errorlevel 1 (
  python -m http.server 8000 --bind 127.0.0.1
  goto end
)
echo Python was not found. Install Python 3 or use GitHub Pages.
:end
pause

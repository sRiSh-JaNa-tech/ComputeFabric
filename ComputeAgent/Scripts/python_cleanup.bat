@echo off
setlocal EnableDelayedExpansion

echo ==================================================
echo   DEEP MSI DATABASE SURGERY SCRIPT
echo   Target: Python 3.11 and 3.14 Junk Entries
echo ==================================================
echo.
echo THIS IS A CRITICAL OPERATION. 
echo It will remove 19 components from the Windows Installer database.
echo MUST BE RUN AS ADMINISTRATOR.
echo.
pause

set "SID=S-1-5-21-1456572761-2634841948-2892064925-1001"

:: List of Packed GUIDs for Python 3.11 and 3.14
set "GUIDS=08E356D12B90BA045903D71FE236F2A8 196CDFA95E0451B438F5A925A44C76C2 3EB19F9AB3B14BC41A96911ED37DB0AE 68A2CA7599CEC9E4F99F51AD8AD8F1EA 71D529DCC02CB144AA2EF45A7BC879F8 9E63B5246AE44B74883C7E89AB091388 B210470B58B99404AB105AA8C8C82263 C987830C5BCD3D24C815B39CDD2BB609 DBA30EEC9F5D4014FB5A2570118B7DF1 F07CEC9269D9B2746B1AEA5787739658 126091D8A19B466458602CD1EE6F96A0 1FADA27C46FC43C44958E26EB30FAEB8 22B5E0C6D59941D4492DF955C64F18E2 7DE4BA91CC5079449953FA2809395BEC 9413B76EEEEF32642AB4C990A6907D98 D67A9622C073C2645BBA6557A8BA7B65 D71AD96AABD375A49BFAE79D96E6E36F F934148E01F985B4AB57B7A61765A582 F9F1B0C7E7FEFCC4FB31482B9BCE2027"

for %%G in (%GUIDS%) do (
    echo [CLEANING] Component %%G...
    
    :: 1. Delete from UserData (The main culprit for Downgrade errors)
    reg delete "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Installer\UserData\!SID!\Products\%%G" /f >nul 2>&1
    if !errorlevel! equ 0 (echo   + Removed from UserData) else (echo   - Failed/Missing in UserData)
    
    :: 2. Delete from HKCR Installer (Product registration)
    reg delete "HKCR\Installer\Products\%%G" /f >nul 2>&1
    if !errorlevel! equ 0 (echo   + Removed from HKCR) else (echo   - Failed/Missing in HKCR)
    
    :: 3. Delete from HKCU Installer (Per-user registration)
    reg delete "HKCU\Software\Microsoft\Installer\Products\%%G" /f >nul 2>&1
    if !errorlevel! equ 0 (echo   + Removed from HKCU) else (echo   - Failed/Missing in HKCU)
    
    echo.
)

echo.
echo ==================================================
echo   PURGE COMPLETE!
echo   Your Windows Installer now thinks Python is GONE.
echo ==================================================
echo.
echo Final instructions:
echo 1. Run pyinstaller.bat again.
echo 2. If it still fails, let the Antigravity agent know.
echo.
pause

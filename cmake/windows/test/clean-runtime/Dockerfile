# escape=`
FROM mcr.microsoft.com/windows/servercore:ltsc2025
ENV SIMPLEX_RUNTIME_TEST_IMAGE=1
USER ContainerAdministrator
COPY input/ C:/simplex-input/
RUN powershell.exe -NoLogo -NoProfile -NonInteractive -File C:\simplex-input\prerequisites.ps1
USER ContainerUser
CMD ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-File", "C:\\simplex-input\\verify.ps1", "-IsolatedContainer"]

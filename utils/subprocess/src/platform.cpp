#include "subprocess/platform.hpp"

#include "executable/location.hpp"
#ifdef _WIN32
#include "windows/command_line.hpp"
#include <wincrypt.h>
#endif

namespace subprocess {

ShellInvocation platform_shell()
{
#ifdef _WIN32
    std::wstring system(MAX_PATH, L'\0');
    auto length = GetSystemDirectoryW(system.data(), static_cast<UINT>(system.size()));
    if (length >= system.size()) {
        system.resize(length);
        length = GetSystemDirectoryW(system.data(), static_cast<UINT>(system.size()));
    }
    if (!length || length >= system.size()) win::fail("locate system Windows PowerShell");
    system.resize(length);
    const auto path = (std::filesystem::path(system) / L"WindowsPowerShell/v1.0/powershell.exe").u8string();
    return {std::string(path.begin(), path.end()),
            {"-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command"}};
#else
    for (const auto* candidate : {"/bin/bash", "/usr/bin/bash"}) {
        std::error_code ignored;
        if (std::filesystem::is_regular_file(candidate, ignored)) {
            return {candidate, {"-c"}};
        }
    }
    return {"/bin/sh", {"-c"}};
#endif
}

std::vector<std::string> ShellInvocation::arguments_for(const std::string& command) const {
    auto args = argument_prefix;
#ifdef _WIN32
    // Windows PowerShell 5.1 can serialize stderr as CLIXML even with an
    // explicit text format when invoked via -EncodedCommand. Use -Command
    // and carry the user's source as data, in its own top-level pipeline.
    // The console host formats each record as it arrives. The runspace
    // records the pipeline's final $? even after return. Mirror failure with
    // a silent Write-Error after cleanup so powershell.exe gives an explicit
    // exit already requested on the shared host precedence.
    constexpr std::string_view prefix = "$source=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('";
    constexpr std::string_view tail = R"PS('))
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$runspace=[RunspaceFactory]::CreateRunspace($Host)
$runspace.ApartmentState=[Threading.Thread]::CurrentThread.GetApartmentState()
$runspace.Open()
$runspace.SessionStateProxy.SetVariable('OutputEncoding',[Console]::OutputEncoding)
$runspace.SessionStateProxy.SetVariable('ProgressPreference','SilentlyContinue')
$pipeline=[PowerShell]::Create()
$pipeline.Runspace=$runspace
$null=$pipeline.AddScript($source,$false)
$pipeline.Commands.Commands[0].MergeMyResults('Error','Output')
$null=$pipeline.AddCommand('Out-Default')
$settings=[System.Management.Automation.PSInvocationSettings]::new()
$settings.Host=$Host
$settings.AddToHistory=$true
$lines=[System.Management.Automation.PSDataCollection[psobject]]::new()
$requested=[Threading.AutoResetEvent]::new($false)
try {
    # Windows PowerShell 5.1 raises IdleEvent when its input enumerator needs
    # another object. Only signal from that thread; never execute a script
    # delegate there or block it while it owns the collection lock.
    $idle=$lines.GetType().GetEvent('IdleEvent','Instance,NonPublic')
    if ($null -eq $idle) { throw 'This Windows PowerShell engine does not expose its input-demand notification.' }
    $expr=[Linq.Expressions.Expression]
    $set=$expr::Call($expr::Constant($requested),[Threading.EventWaitHandle].GetMethod('Set'))
    $body=$expr::Block([Linq.Expressions.Expression[]]@($set,$expr::Empty()))
    $parameters=[Linq.Expressions.ParameterExpression[]]@($expr::Parameter([object]),$expr::Parameter([EventArgs]))
    $notify=$expr::Lambda($idle.EventHandlerType,$body,$parameters).Compile()
    $null=$idle.GetAddMethod($true).Invoke($lines,@($notify))
    $readLine=[Delegate]::CreateDelegate([Func[string]],[Console].GetMethod('ReadLine'))
    $invocation=$pipeline.BeginInvoke($lines,$settings,$null,$null)
    $done=$invocation.AsyncWaitHandle
    while ([Threading.WaitHandle]::WaitAny(@($done,$requested)) -eq 1) {
        # Release the consumed line before waiting for another.
        if ($lines.Count) { $lines[$lines.Count-1]=$null }
        $read=[Threading.Tasks.Task]::Run($readLine)
        if ([Threading.WaitHandle]::WaitAny(@($done,([IAsyncResult]$read).AsyncWaitHandle)) -eq 0) { break }
        $line=$read.GetAwaiter().GetResult()
        $read.Dispose()
        if ($null -eq $line) { break }
        $lines.Add($line)
    }
    $lines.Complete()
    $null=$pipeline.EndInvoke($invocation)
    $succeeded=$runspace.CreatePipeline('$global:?').Invoke()[0]
} catch {
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
    $succeeded=$false
} finally {
    $pipeline.Dispose()
    $lines.Dispose()
    $requested.Dispose()
    $runspace.Dispose()
}
if (-not $succeeded) { Write-Error 'PowerShell command failed' -ErrorAction Ignore }
)PS";
    args.emplace_back(std::string(prefix) + std::string(tail));
    const auto script = win::wide(command);
    const auto fixed = win::command_line(win::wide(executable), args).size() + 1;
    const auto encoded_size = ((script.size() * sizeof(wchar_t) + 2) / 3) * 4;
    // Inserting Base64 between the two single quotes adds exactly one UTF-16
    // code unit per character and cannot change CRT escaping.
    if (fixed > win::command_line_limit || encoded_size > win::command_line_limit - fixed)
        throw std::length_error("PowerShell script too long: encoded command line exceeds 32767 UTF-16 code units including NUL");
    const auto bytes = reinterpret_cast<const BYTE*>(script.data());
    const DWORD size = static_cast<DWORD>(script.size() * sizeof(wchar_t));
    constexpr DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
    DWORD count{};
    if (!CryptBinaryToStringA(bytes, size, flags, nullptr, &count)) win::fail("size PowerShell argument");
    std::string encoded(count, '\0');
    if (!CryptBinaryToStringA(bytes, size, flags, encoded.data(), &count)) win::fail("encode PowerShell argument");
    encoded.resize(count);
    args.back().insert(prefix.size(), encoded);
#else
    args.push_back(command);
#endif
    return args;
}

std::filesystem::path executable_location(std::error_code& error)
{
    return executable::location(error);
}

std::filesystem::path executable_location()
{
    std::error_code error;
    auto result = executable_location(error);
    if (error) {
        throw std::filesystem::filesystem_error("locating running executable", error);
    }
    return result;
}

} // namespace subprocess

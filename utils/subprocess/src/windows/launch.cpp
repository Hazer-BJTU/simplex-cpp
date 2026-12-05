#include "launch.hpp"
#include "conpty.hpp"
#include "command_line.hpp"
#include <bcrypt.h>
#include <array>
#include <format>
#include <map>
#include <type_traits>
#include <vector>

namespace subprocess::win {
namespace {
namespace fs = std::filesystem;

struct IgnoreCase {
    bool operator()(const std::wstring& a, const std::wstring& b) const {
        return CompareStringOrdinal(a.c_str(), -1, b.c_str(), -1, TRUE) == CSTR_LESS_THAN;
    }
};
using Environment = std::map<std::wstring, std::wstring, IgnoreCase>;

Environment parent_environment() {
    const auto block = GetEnvironmentStringsW();
    if (!block) fail("read parent environment");
    std::unique_ptr<wchar_t, decltype(&FreeEnvironmentStringsW)> owner(block, FreeEnvironmentStringsW);
    Environment env;
    for (auto p = block; *p;) {
        std::wstring_view entry(p);
        // Drive-current-directory entries start with '=' (e.g. =C:=C:\work).
        const auto eq = entry.find(L'=', 1);
        if (eq != entry.npos)
            env.emplace(std::wstring(entry.substr(0, eq)), std::wstring(entry.substr(eq + 1)));
        p += entry.size() + 1;
    }
    return env;
}

fs::path resolve(const fs::path& requested, std::wstring_view search) {
    if (requested.empty()) throw std::invalid_argument("empty executable name");
    auto candidate = [](const fs::path& path) -> fs::path {
        std::error_code ec;
        if (fs::is_regular_file(path, ec)) return fs::absolute(path);
        return {};
    };
    if (requested.has_parent_path() || requested.has_root_name()) {
        if (auto found = candidate(requested); !found.empty()) return found;
    } else {
        auto filename = requested;
        if (!filename.has_extension()) filename += L".exe";
        while (!search.empty()) {
            auto end = search.find(L';');
            if (search.front() == L'"') {
                const auto close = search.find(L'"', 1);
                if (close != search.npos) end = search.find(L';', close + 1);
            }
            auto dir = search.substr(0, end);
            if (dir.size() >= 2 && dir.front() == L'"' && dir.back() == L'"')
                dir = dir.substr(1, dir.size() - 2);
            if (!dir.empty()) {
                if (auto found = candidate(fs::path(dir) / filename); !found.empty()) return found;
            }
            if (end == search.npos) break;
            search.remove_prefix(end + 1);
        }
    }
    fail("executable not found", ERROR_FILE_NOT_FOUND);
}

// Only the parent endpoint is overlapped. CRT and Win32 children can use
// ordinary blocking ReadFile/WriteFile on the three inherited handles.
template<class Pipe>
Handle pipe_end(Pipe& parent, bool child_reads, bool inherit) {
    std::array<unsigned long long, 2> nonce{};
    if (BCryptGenRandom(nullptr, reinterpret_cast<PUCHAR>(nonce.data()), sizeof(nonce),
                        BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0)
        throw std::runtime_error("generate local pipe name");
    const auto name = std::format(LR"(\\.\pipe\simplex-{:016x}{:016x})", nonce[0], nonce[1]);
    const DWORD access = child_reads ? PIPE_ACCESS_OUTBOUND : PIPE_ACCESS_INBOUND;
    auto server = CreateNamedPipeW(name.c_str(), access | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS, 1, 8192, 8192, 0, nullptr);
    if (server == INVALID_HANDLE_VALUE) fail("create child pipe");
    Handle local(server);
    SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr, inherit};
    auto client = CreateFileW(name.c_str(), child_reads ? GENERIC_READ : GENERIC_WRITE, 0,
                              &inheritable, OPEN_EXISTING, 0, nullptr);
    if (client == INVALID_HANDLE_VALUE) fail("open child pipe");
    Handle remote(client);
    parent.assign(local.get());
    local.release();
    return remote;
}

Launched spawn(const fs::path& executable, std::wstring& command, const std::wstring& directory,
               std::wstring& environment, HPCON console, std::array<HANDLE, 3> handles = {}) {
    SIZE_T size{};
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    if (!size) fail("size process attribute list");
    std::vector<unsigned char> storage(size);
    auto attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    if (!InitializeProcThreadAttributeList(attributes, 1, 0, &size)) fail("initialize process attribute list");
    std::unique_ptr<std::remove_pointer_t<LPPROC_THREAD_ATTRIBUTE_LIST>,
                    decltype(&DeleteProcThreadAttributeList)> owner(attributes, DeleteProcThreadAttributeList);
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    // Null standard handles ask ConPTY to supply all three. Without this flag
    // Windows can duplicate a redirected host stream into the terminal child.
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.lpAttributeList = attributes;
    DWORD flags = CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT;
    if (console) {
        if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                console, sizeof(console), nullptr, nullptr)) fail("attach pseudoconsole");
    } else {
        if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                handles.data(), handles.size() * sizeof(HANDLE), nullptr, nullptr)) fail("set inherited handle list");
        startup.StartupInfo.hStdInput = handles[0];
        startup.StartupInfo.hStdOutput = handles[1];
        startup.StartupInfo.hStdError = handles[2];
        flags |= CREATE_NO_WINDOW;
    }
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, !console, flags,
            environment.data(), directory.empty() ? nullptr : directory.c_str(),
            &startup.StartupInfo, &process)) fail("CreateProcessW");
    Handle thread(process.hThread);
    Launched child{Handle(process.hProcess), process.dwProcessId};
    if (console) {
        const HRESULT hr = conpty().release(console);
        if (FAILED(hr)) {
            if (TerminateProcess(child.process.get(), 1)) WaitForSingleObject(child.process.get(), INFINITE);
            check_console(hr, "ReleasePseudoConsole");
        }
    }
    return child;
}
} // namespace

Handle child_input(boost::asio::writable_pipe& host, bool inheritable) {
    return pipe_end(host, true, inheritable);
}
Handle child_output(boost::asio::readable_pipe& host, bool inheritable) {
    return pipe_end(host, false, inheritable);
}

Launched launch(const process::LaunchSpec& spec, std::variant<Pipes, HPCON> attachment) {
    using Stage = ProcessException::Stage;
    auto stage = Stage::Environment;
    try {
        auto parent = parent_environment();
        Environment env = spec.inherit_environment ? parent : Environment{};
        if (spec.environment) {
            for (const auto& item : *spec.environment) {
                const auto entry = wide(item);
                const auto eq = entry.find(L'=');
                if (eq == 0 || eq == entry.npos) throw std::invalid_argument("expected environment KEY=VALUE");
                env[entry.substr(0, eq)] = entry.substr(eq + 1);
            }
        }
        std::wstring block;
        for (const auto& [key, value] : env) {
            block += key + L"=" + value;
            block += L'\0';
        }
        block += L'\0'; // plus std::wstring's terminator, including for an empty environment
        stage = Stage::ResolveExecutable;
        const auto& search = env.contains(L"PATH") ? env : parent;
        const auto path = search.find(L"PATH");
        const auto executable = resolve(wide(spec.executable), path == search.end() ? L"" : path->second);
        stage = Stage::Spawn;
        const auto extension = executable.extension().wstring();
        if (!_wcsicmp(extension.c_str(), L".cmd") || !_wcsicmp(extension.c_str(), L".bat"))
            throw std::invalid_argument("a batch file requires an explicit command interpreter");
        std::wstring command = command_line(executable, spec.arguments);
        if (command.size() >= command_line_limit)
            throw std::length_error("Windows process command line exceeds 32767 UTF-16 code units including NUL");
        std::wstring directory;
        if (spec.working_directory) {
            directory = wide(*spec.working_directory);
            if (directory.empty() || !fs::is_directory(directory))
                throw ApiError("invalid working directory: " + *spec.working_directory,
                               {ERROR_DIRECTORY, boost::system::system_category()});
            directory = fs::absolute(directory).native();
        }
        if (const auto* console = std::get_if<HPCON>(&attachment))
            return spawn(executable, command, directory, block, *console);
        auto [input, output, error] = std::get<Pipes>(attachment);
        if (input.is_open() || output.is_open() || error.is_open())
            throw std::invalid_argument("launch requires three unopened pipes");
        boost::asio::writable_pipe prepared_input(input.get_executor());
        boost::asio::readable_pipe prepared_output(output.get_executor()), prepared_error(error.get_executor());
        auto in = child_input(prepared_input, true);
        auto out = child_output(prepared_output, true);
        auto err = child_output(prepared_error, true);
        auto child = spawn(executable, command, directory, block, nullptr, {in.get(), out.get(), err.get()});
        input = std::move(prepared_input);
        output = std::move(prepared_output);
        error = std::move(prepared_error);
        return child;
    } catch (const ApiError& e) {
        throw ProcessException(stage, e.operation, e.code, spec.executable, spec.description);
    } catch (const boost::system::system_error& e) {
        throw ProcessException(stage, "prepare child I/O", e.code(), spec.executable, spec.description);
    } catch (const std::system_error& e) {
        throw ProcessException(stage, "inspect child launch path", boost::system::error_code(e.code()), spec.executable, spec.description);
    } catch (const std::exception& e) {
        throw ProcessException(stage, e.what(), {}, spec.executable, spec.description);
    }
}
} // namespace subprocess::win

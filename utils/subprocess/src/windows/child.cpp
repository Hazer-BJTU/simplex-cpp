#include "launch.hpp"
#include "../attachment.hpp"
#include <boost/asio/windows/object_handle.hpp>
#include <boost/asio/redirect_error.hpp>
#include <boost/asio/use_awaitable.hpp>

namespace subprocess {
namespace asio = boost::asio;
using boost::system::error_code;

struct Child::Impl {
    explicit Impl(asio::any_io_executor executor) : handle(executor) {}
    asio::windows::object_handle handle;
    DWORD pid{};
    DWORD status{};
};

Child::Child(const process::LaunchSpec& spec, asio::any_io_executor executor,
             const IoAttachment& attachment) : _impl(std::make_unique<Impl>(executor)) {
    if (!attachment._impl)
        throw ProcessException(ProcessException::Stage::Spawn, "empty Windows I/O attachment",
                               {}, spec.executable, spec.description);
    const auto& io = *attachment._impl;
    auto console = io.terminal ? io.terminal->launch_console() : nullptr;
    struct LaunchGuard {
        Terminal* terminal;
        bool success = false;
        ~LaunchGuard() { if (terminal) terminal->finish_launch(success); }
    } guard{io.terminal};
    auto child = console ? win::launch(spec, console)
                         : win::launch(spec, win::Pipes{*io.input, *io.output, *io.error});
    error_code ec;
    _impl->handle.assign(child.process.get(), ec);
    if (ec) {
        if (TerminateProcess(child.process.get(), 1)) WaitForSingleObject(child.process.get(), INFINITE);
        throw ProcessException(ProcessException::Stage::Spawn, "attach child process handle",
                               ec, spec.executable, spec.description);
    }
    child.process.release();
    _impl->pid = child.pid;
    guard.success = true;
}

Child::~Child() { emergency_cleanup(); }
process::ProcessId Child::id() const noexcept { return _impl->pid; }
int Child::exit_code() const { return static_cast<int>(_impl->status); }

bool Child::running(error_code& ec) {
    ec.clear();
    const auto h = _impl->handle.native_handle();
    switch (WaitForSingleObject(h, 0)) {
    case WAIT_TIMEOUT: return true;
    case WAIT_OBJECT_0:
        if (GetExitCodeProcess(h, &_impl->status)) return false;
        break;
    }
    ec.assign(GetLastError(), boost::system::system_category());
    return false;
}

asio::awaitable<int> Child::wait(error_code& ec) {
    co_await _impl->handle.async_wait(asio::redirect_error(asio::use_awaitable, ec));
    if (!ec && !GetExitCodeProcess(_impl->handle.native_handle(), &_impl->status))
        ec.assign(GetLastError(), boost::system::system_category());
    co_return exit_code();
}

void Child::terminate(error_code& ec) {
    if (!running(ec)) return;
    const auto h = _impl->handle.native_handle();
    if (!TerminateProcess(h, 1)) {
        const DWORD failure = GetLastError();
        // A child already tearing down can refuse termination before its
        // process object becomes signalled. Observe that exit on the same
        // owned handle; keep a real access failure bounded and reportable.
        if (failure != ERROR_ACCESS_DENIED || WaitForSingleObject(h, 1000) != WAIT_OBJECT_0) {
            ec.assign(failure, boost::system::system_category());
            return;
        }
    }
    if (WaitForSingleObject(h, INFINITE) != WAIT_OBJECT_0 || !GetExitCodeProcess(h, &_impl->status))
        ec.assign(GetLastError(), boost::system::system_category());
}

void Child::request_exit(error_code& ec) {
    // Windows has no general graceful signal addressed to this child alone.
    // Terminal control keys are input to its console, not a direct-child signal.
    if (running(ec)) ec = boost::system::errc::make_error_code(boost::system::errc::operation_not_supported);
}

error_code Child::emergency_cleanup() noexcept {
    error_code ec;
    terminate(ec);
    return ec;
}
} // namespace subprocess

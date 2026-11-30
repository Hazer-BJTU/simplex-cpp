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
    if (!attachment._impl || attachment._impl->terminal)
        throw ProcessException(ProcessException::Stage::Spawn, "expected a Windows pipe attachment",
                               {}, spec.executable, spec.description);
    auto child = win::launch(spec, *attachment._impl->input, *attachment._impl->output, *attachment._impl->error);
    error_code ec;
    _impl->handle.assign(child.process.get(), ec);
    if (ec) {
        if (TerminateProcess(child.process.get(), 1)) WaitForSingleObject(child.process.get(), INFINITE);
        throw ProcessException(ProcessException::Stage::Spawn, "attach child process handle",
                               ec, spec.executable, spec.description);
    }
    child.process.release();
    _impl->pid = child.pid;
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
    // A pipe-backed console program has no general graceful signal. EOF and
    // hard termination are independent operations controlled by the caller.
    if (running(ec)) ec = boost::system::errc::make_error_code(boost::system::errc::operation_not_supported);
}

error_code Child::emergency_cleanup() noexcept {
    error_code ec;
    terminate(ec);
    return ec;
}
} // namespace subprocess

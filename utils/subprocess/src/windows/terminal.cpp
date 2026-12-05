#include "conpty.hpp"
#include "launch.hpp"
#include "../attachment.hpp"
#include <boost/asio/redirect_error.hpp>
#include <boost/asio/use_awaitable.hpp>
#include <utility>

namespace subprocess {
namespace asio = boost::asio;
using boost::system::error_code;

struct Terminal::Impl {
    const win::ConPtyApi& api = win::conpty();
    asio::writable_pipe input;
    asio::readable_pipe output;
    HPCON console{};
    bool prepared = false;
    bool launched = false;
    bool input_cancelled = false;

    explicit Impl(asio::any_io_executor executor) : input(executor), output(executor) {
        auto reader = win::child_input(input, false);
        auto writer = win::child_output(output, false);
        win::check_console(api.create({80, 24}, reader.get(), writer.get(), 0, &console), "CreatePseudoConsole");
        // ConPTY owns duplicates. Keeping the output writer here would mask EOF.
    }
};

Terminal::Terminal(asio::any_io_executor executor) : _impl(std::make_unique<Impl>(executor)) {}
Terminal::~Terminal() {
    error_code ignored;
    close(ignored);
}

IoAttachment Terminal::attachment() {
    if (_impl->prepared || !_impl->console) throw std::logic_error("terminal attachment already consumed");
    auto attachment = std::make_unique<IoAttachment::Impl>();
    attachment->terminal = this;
    _impl->prepared = true;
    return IoAttachment(std::move(attachment));
}

void* Terminal::launch_console() const {
    if (_impl->launched || !_impl->console) throw std::logic_error("terminal launch already attempted");
    return _impl->console;
}

void Terminal::finish_launch(bool success) noexcept {
    _impl->launched = success;
    if (!success) {
        error_code ignored;
        close(ignored);
    }
}
bool Terminal::launched() const noexcept { return _impl->launched; }

asio::awaitable<std::size_t> Terminal::read(asio::mutable_buffer buffer, error_code& error) {
    auto count = co_await _impl->output.async_read_some(buffer, asio::redirect_error(asio::use_awaitable, error));
    if (error == asio::error::broken_pipe) error = asio::error::eof;
    co_return count;
}
asio::awaitable<std::size_t> Terminal::write(std::string_view bytes, error_code& error) {
    error.clear();
    std::size_t written = 0;
    while (written < bytes.size() && !error) {
        // Cancellation can arrive after a partial write completes but before
        // its completion handler runs. Never arm the next write in that case.
        if (_impl->input_cancelled) {
            error = asio::error::operation_aborted;
            break;
        }
        written += co_await _impl->input.async_write_some(asio::buffer(bytes.substr(written)),
            asio::redirect_error(asio::use_awaitable, error));
        if (error == error_code(ERROR_NO_DATA, boost::system::system_category())
            || error == error_code(ERROR_PIPE_NOT_CONNECTED, boost::system::system_category()))
            error = asio::error::eof;
    }
    co_return written;
}

std::optional<std::string> Terminal::eof_request() { return std::nullopt; }

void Terminal::resize(unsigned columns, unsigned rows) {
    if (!columns || columns > SHRT_MAX || !rows || rows > SHRT_MAX)
        throw std::invalid_argument("Windows terminal dimensions must be in [1, 32767]");
    if (!_impl->console) throw std::logic_error("cannot resize a closed terminal");
    win::check_console(_impl->api.resize(_impl->console, {static_cast<SHORT>(columns), static_cast<SHORT>(rows)}),
                       "ResizePseudoConsole");
}

void Terminal::cancel_input(error_code& error) noexcept {
    error.clear();
    _impl->input_cancelled = true;
    // Closing ConPTY's input can disconnect its clients. Cancel pending writes
    // only, so descendants can still finish and their final screen updates drain.
    if (_impl->input.is_open()) _impl->input.cancel(error);
}

void Terminal::close(error_code& error) noexcept {
    error.clear();
    _impl->input_cancelled = true;
    if (_impl->output.is_open()) _impl->output.close(error);
    error_code other;
    if (_impl->input.is_open()) _impl->input.close(other);
    if (!error) error = other;
    if (_impl->console) _impl->api.close(std::exchange(_impl->console, nullptr));
}
} // namespace subprocess

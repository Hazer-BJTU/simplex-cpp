#pragma once

#include "subprocess/export.hpp"

#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <boost/asio/any_io_executor.hpp>
#include <boost/asio/awaitable.hpp>
#include <boost/asio/buffer.hpp>
#include "subprocess/child.hpp"

namespace subprocess {

/** Native pseudoterminal, serialized by its host executor. Linux uses a PTY
 * master/slave pair and Windows uses ConPTY. Construction reports unavailable
 * capabilities. Callers must close and join outstanding operations before destruction.
 */
class SIMPLEX_SUBPROCESS_API Terminal {
public:
    /// Allocate an 80-column, 24-row terminal with private native endpoints.
    /// Allocation/configuration is synchronous and leaves host terminal state alone.
    explicit Terminal(boost::asio::any_io_executor executor);
    ~Terminal();
    Terminal(const Terminal&) = delete;
    Terminal& operator=(const Terminal&) = delete;

    /// Borrow once for Child construction. Launch consumes or releases the
    /// native launch resources on success and failure.
    IoAttachment attachment();
    /// True only after Child's launch succeeded; allocation alone is not launch.
    [[nodiscard]] bool launched() const noexcept;
    /// Read raw merged bytes. Linux EIO becomes EOF only after successful launch
    /// and a confirmed slave hangup; device/live-slave errors remain failures.
    boost::asio::awaitable<std::size_t>
    read(boost::asio::mutable_buffer buffer, boost::system::error_code& error);
    /// Write the complete input or return a partial byte count with error.
    /// Keep the borrowed string alive until completion and serialize writes.
    boost::asio::awaitable<std::size_t>
    write(std::string_view bytes, boost::system::error_code& error);
    /// Returns nullopt on Windows. On Linux, read the current canonical/EOF settings.
    /// Two EOF characters flush an unterminated line then request an empty read. This is neither
    /// a physical half-close nor a promise that a program consumes/exits on EOF.
    /// A concurrent child termios change can still invalidate these semantics.
    [[nodiscard]] std::optional<std::string> eof_request();
    /// Resize in character cells (Linux 1..65535; Windows 1..32767).
    void resize(unsigned columns, unsigned rows);
    /// Cancels writes only; the independently owned read side remains open.
    void cancel_input(boost::system::error_code& error) noexcept;
    /// Close the transport and terminal, preserving the first error. This may
    /// disconnect clients that remain attached.
    void close(boost::system::error_code& error) noexcept;

private:
    struct Impl;
    std::unique_ptr<Impl> _impl;
    friend class Child;
    /// Record the launch outcome and release native resources on failure.
    void finish_launch(bool success) noexcept;
#ifdef _WIN32
    void* launch_console() const;
#else
    int launch_descriptor() const;
#endif
};

} // namespace subprocess

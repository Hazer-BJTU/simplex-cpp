#pragma once

#include <chrono>
#include <cstddef>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <utility>

#include <boost/asio.hpp>
#include <boost/asio/ssl.hpp>
#include <boost/beast/core.hpp>
#include <openssl/err.h>
#include <openssl/ssl.h>
#ifdef _WIN32
#include "endpoint/windows_trust.hpp"
#endif

namespace endpoint {

/**
 * @brief TLS client stream built on Beast's timeout-aware TCP stream.
 *
 * The lowest layer can be accessed with `boost::beast::get_lowest_layer()`
 * when callers need to change a deadline or close the socket.
 *
 * Ownership of a live connection is always exclusive: `create_https_connection_stream`
 * returns a `std::unique_ptr<https_stream>`, and the underlying `ssl::stream` is
 * non-copyable. A connection therefore has a single owner at any time and may only
 * be handed off by moving it. This guarantees a stream is never shared across
 * threads — any future pooling or transfer logic must preserve this move-only
 * discipline and never expose shared access to one connection.
 */
using https_stream = boost::asio::ssl::stream<boost::beast::tcp_stream>;
using ssl_context = boost::asio::ssl::context;

/**
 * @brief Plain-HTTP client stream: Beast's timeout-aware TCP stream without a
 *        TLS layer on top.
 *
 * Everything the module's HTTP machinery does through
 * `boost::beast::get_lowest_layer()` — deadlines, cancellation, teardown —
 * applies to this flavour unchanged, because `get_lowest_layer` returns the
 * tcp_stream itself. The same exclusive-ownership discipline as `https_stream`
 * applies: `create_http_connection_stream` returns a `std::unique_ptr`, and a
 * connection is moved, never shared across threads.
 */
using http_stream = boost::beast::tcp_stream;

/**
 * @brief Return the process-wide TLS client context.
 *
 * The context loads the operating system's default trust store and requires
 * peer-certificate verification. Initialization is thread-safe. The returned
 * object is owned by the process and must not be destroyed by the caller.
 *
 * @throws std::exception if the default or explicitly selected trust store
 *         cannot be configured.
 */
inline ssl_context& get_global_ssl_context() {
    static std::once_flag initialize_ssl_context_flag;
    static std::unique_ptr<ssl_context> global_ssl_context;
    std::call_once(initialize_ssl_context_flag, []() -> void {
        // tls_client negotiates the best protocol supported by both peers
        // (including TLS 1.3), rather than artificially pinning TLS 1.2.
        global_ssl_context =
            std::make_unique<ssl_context>(boost::asio::ssl::context::tls_client);
#ifdef _WIN32
        detail::configure_windows_trust(global_ssl_context->native_handle());
#else
        global_ssl_context->set_default_verify_paths();
#endif
        global_ssl_context->set_verify_mode(boost::asio::ssl::verify_peer);
    });
    return *global_ssl_context;
}

/// Borrow a caller's TLS context, or select the verified default when a TLS stream is opened.
class TlsContextRef {
public:
    TlsContextRef() = default;
    TlsContextRef(ssl_context& context) noexcept : context_(&context) {}
    ssl_context& get() const { return context_ ? *context_ : get_global_ssl_context(); }
private:
    ssl_context* context_ = nullptr;
};

/// Deadline applied independently to the TCP connect and TLS handshake.
inline constexpr std::size_t DEFAULT_TIMEOUT_SEC = 30;
/// Deadline for writing one complete request (headers + body). Deliberately
/// longer than the connect/handshake deadline so a large request body — a
/// multi-MB conversation context over a slow uplink — is not prematurely
/// treated as unreachable.
inline constexpr std::size_t DEFAULT_WRITE_TIMEOUT_SEC = 60;
/// Default read deadline for a bounded (non-SSE) HTTP response — deliberately
/// far above DEFAULT_TIMEOUT_SEC: a model backend may compute for minutes
/// before its first response byte. Per-call configurable on http_request,
/// where 0 disables the deadline.
inline constexpr std::size_t DEFAULT_HTTP_READ_TIMEOUT_SEC = 300;
/// Standard service port used by HTTPS.
inline constexpr std::string_view DEFAULT_HTTPS_PORT = "443";
/// Standard service port used by plain HTTP.
inline constexpr std::string_view DEFAULT_HTTP_PORT = "80";

/**
 * @brief Resolve a host and complete the TCP connection on a stream's lowest
 *        layer with the standard connect deadline.
 *
 * The shared prefix of the connection factories below — the unified
 * `create_connection_stream` and its flavour-specific wrappers: it applies to
 * any stream whose lowest layer is a timeout-aware `boost::beast::tcp_stream`,
 * which is what both `https_stream` and `http_stream` are built on
 * (`get_lowest_layer` returns the tcp_stream itself for a bare `http_stream`).
 *
 * ## Coroutine arguments are copied into the frame, on purpose
 *
 * Every coroutine in this file takes its strings BY VALUE. A coroutine's
 * parameters are copied into its frame when it is CALLED — before the first
 * suspension — whereas a `const std::string&` or a `std::string_view` only
 * borrows the caller's object. These awaitables are lazy: the body does not run
 * until the caller awaits it (or hands it to `co_spawn`), and by then the
 * caller's full-expression has ended, so a borrowed string can already be gone.
 * The shape that made this concrete is
 *
 *     auto op = create_connection_stream(ex, "host", std::to_string(port));
 *
 * where the temporary port string dies at the semicolon while the resolution
 * that reads it happens later. ASAN reports the borrowed version as
 * stack-use-after-scope; `a_transient_service_name_reaches_the_port_below` in
 * endpoint/test/test_http_stream.cpp pins the by-value behaviour without a
 * sanitizer, and endpoint/test/test_https_stream.cpp does the same for the TLS
 * flavour. Copying two short strings per connection is the entire cost.
 *
 * `ssl_context&` is the one argument deliberately still a reference: a context
 * owns OpenSSL state and is not copyable, so callers must keep it alive for the
 * duration of the awaitable — which the default, get_global_ssl_context(),
 * does by construction.
 *
 * @param executor Executor on which DNS and socket operations run.
 * @param stream   Stream whose lowest layer receives the connection.
 * @param host     DNS name used for resolution.
 * @param port     Numeric port or service name.
 * @throws boost::system::system_error on DNS, TCP, or timeout failure.
 */
template<typename Stream>
boost::asio::awaitable<void> connect_tcp(
    boost::asio::any_io_executor executor,
    Stream& stream,
    std::string host,
    std::string port)
{
    auto resolver = boost::asio::ip::tcp::resolver{ executor };
    const auto endpoints = co_await resolver.async_resolve(host, port, boost::asio::use_awaitable);

    boost::beast::get_lowest_layer(stream).expires_after(std::chrono::seconds(DEFAULT_TIMEOUT_SEC));
    co_await boost::beast::get_lowest_layer(stream).async_connect(endpoints, boost::asio::use_awaitable);
}

/**
 * @brief Whether a connection-stream flavour carries a TLS layer.
 *
 * Detected the same way `shutdown_stream` specialises teardown: a stream that
 * can perform an SSL client handshake — `https_stream` — is TLS-flavoured; a
 * bare `http_stream` has no such operation and is not. `if constexpr` on this
 * trait is what lets one factory body serve both flavours.
 */
template<typename Stream>
inline constexpr bool is_tls_stream_v =
    requires(Stream& stream) {
        stream.async_handshake(
            boost::asio::ssl::stream_base::client, boost::asio::use_awaitable);
    };

/**
 * @brief The flavour's standard service port: 443 for TLS, 80 for plain.
 */
template<typename Stream>
inline constexpr std::string_view default_connection_port_v =
    is_tls_stream_v<Stream> ? DEFAULT_HTTPS_PORT : DEFAULT_HTTP_PORT;

/**
 * @brief The flavour-specific connection factory — the shared public
 *        primitive every transport in the tree builds on.
 *
 * One implementation behind every connection factory: the deprecated
 * per-flavour factories below (create_connection_stream<Stream>,
 * create_https_connection_stream, create_http_connection_stream), the
 * runtime-flavour create_connection_stream(executor, resolved) in
 * model_request.hpp (which selects the flavour per the resolved scheme and
 * returns a connection_stream), and intercom's connect_websocket (which wraps
 * the same connected stream in a websocket::stream). Public so sibling
 * modules can reuse the exact TCP/TLS establish logic without depending on a
 * detail namespace.
 */
template<typename Stream>
struct connect_stream_flavour {
    /**
     * Resolve a host and establish a connection of the flavour @p Stream:
     * https_stream runs SNI before the handshake, certificate verification
     * against @p host, then the handshake; http_stream is plain TCP only.
     *
     * @param executor Executor on which DNS and socket operations run.
     * @param host     DNS name used for resolution, SNI, and certificate
     *                 verification (the latter two TLS flavour only).
     * @param port     Numeric port or service name.
     * @param context  TLS client context; TLS flavour only. Held by reference:
     *                 see "Coroutine arguments are copied into the frame" on
     *                 connect_tcp — the caller must keep the context alive for
     *                 the duration of the awaitable.
     * @return A connected stream, with the TLS client handshake completed
     *         for https_stream.
     * @throws boost::system::system_error on SNI, DNS, TCP, timeout,
     *         certificate, or TLS-handshake failure, as applicable.
     */
    static boost::asio::awaitable<std::unique_ptr<Stream>> connect(
        boost::asio::any_io_executor executor,
        std::string host,
        std::string port,
        TlsContextRef context = {})
    {
        std::unique_ptr<Stream> stream;
        if constexpr (is_tls_stream_v<Stream>) {
            stream = std::make_unique<Stream>(executor, context.get());

            // SNI lets a server select the correct certificate on shared
            // endpoints.
            if (!SSL_set_tlsext_host_name(
                    stream->native_handle(), host.c_str())) {
                throw boost::beast::system_error(
                    static_cast<int>(::ERR_get_error()),
                    boost::asio::error::get_ssl_category());
            }
            // SNI alone is not authentication: verify the certificate's
            // SAN/CN too.
            stream->set_verify_callback(
                boost::asio::ssl::host_name_verification(host));
        } else {
            stream = std::make_unique<Stream>(executor);
        }

        co_await connect_tcp(executor, *stream, host, port);

        if constexpr (is_tls_stream_v<Stream>) {
            boost::beast::get_lowest_layer(*stream).expires_after(
                std::chrono::seconds(DEFAULT_TIMEOUT_SEC));
            co_await stream->async_handshake(
                boost::asio::ssl::stream_base::client);
        }

        co_return stream;
    }
};

/**
 * @brief Resolve a host and establish a connection of either stream flavour.
 *
 * @deprecated The compile-time flavour choice is superseded by the
 *             runtime-flavour facade: create_connection_stream(executor,
 *             resolved, context) in model_request.hpp returns a
 *             connection_stream holding whichever flavour the endpoint's
 *             scheme selects. Do not build new call sites on this template —
 *             it survives for the flavour-pinning test suites and is
 *             otherwise frozen.
 *
 * Original contract, still honoured by the wrapper: instantiate with
 * https_stream for the full TLS path — SNI before the handshake, certificate
 * verification against @p host, then the handshake — or http_stream for plain
 * TCP only. The returned std::unique_ptr grants exclusive, move-only
 * ownership; the connect deadline stays armed until the caller sets its own.
 *
 * @tparam Stream  https_stream, http_stream, or another stream whose lowest
 *                 layer is a timeout-aware boost::beast::tcp_stream.
 * @param executor Executor on which DNS and socket operations run.
 * @param host     DNS name used for resolution, SNI, and certificate
 *                 verification (the latter two TLS flavour only).
 * @param port     Numeric port or service name; defaults to the flavour's
 *                 standard port.
 * @param context  TLS client context; TLS flavour only.
 * @return A connected stream, with the TLS client handshake completed for
 *         https_stream.
 * @throws boost::system::system_error on SNI, DNS, TCP, timeout, certificate,
 *         or TLS-handshake failure, as applicable to the flavour.
 */
template<typename Stream>
[[deprecated(
    "runtime flavour choice: use create_connection_stream(executor, resolved, "
    "context) returning endpoint::connection_stream")]]
boost::asio::awaitable<std::unique_ptr<Stream>>
create_connection_stream(
    boost::asio::any_io_executor executor,
    std::string host,
    std::string port = std::string(default_connection_port_v<Stream>),
    TlsContextRef context = {})
{
    co_return co_await connect_stream_flavour<Stream>::connect(
        executor, host, port, context);
}

/**
 * @brief Connect on the calling coroutine's executor, either flavour.
 *
 * @deprecated Same replacement as the executor-taking overload above.
 *
 * Convenience overload for callers already inside an Asio coroutine; same
 * parameters, in the same order, as the executor-taking overload.
 */
template<typename Stream>
[[deprecated(
    "runtime flavour choice: use create_connection_stream(resolved, context) "
    "returning endpoint::connection_stream")]]
boost::asio::awaitable<std::unique_ptr<Stream>>
create_connection_stream(
    std::string host,
    std::string port = std::string(default_connection_port_v<Stream>),
    TlsContextRef context = {})
{
    auto executor = co_await boost::asio::this_coro::executor;
    co_return co_await connect_stream_flavour<Stream>::connect(
        executor, host, port, context);
}

/**
 * @brief Resolve a host, establish TCP, and complete a verified TLS handshake.
 *
 * @deprecated Superseded by create_connection_stream(executor, resolved,
 *             context) (model_request.hpp), which performs the same verified
 *             TLS exchange for an endpoint whose scheme is TLS and returns a
 *             flavour-agnostic connection_stream. Pass a custom context
 *             through that factory's third parameter.
 *
 * The TLS flavour of the connection factories — SNI, verification against
 * @p host, the handshake ordering, and the exclusive move-only ownership of
 * the returned std::unique_ptr are documented on connect_stream_flavour.
 * This overload accepts an explicit context, primarily for applications with
 * a private CA or a custom trust policy. The context must outlive the stream.
 *
 * @param executor Executor on which DNS and socket operations run.
 * @param context Configured TLS client context.
 * @param host DNS name used for resolution, SNI, and certificate verification.
 * @param port Numeric port or service name.
 * @return A connected stream with a completed TLS client handshake.
 * @throws boost::system::system_error on SNI, DNS, TCP, timeout, certificate,
 *         or TLS-handshake failure.
 */
[[deprecated(
    "use create_connection_stream(executor, resolved, context) returning "
    "endpoint::connection_stream")]]
inline boost::asio::awaitable<std::unique_ptr<https_stream>>
create_https_connection_stream(
    boost::asio::any_io_executor executor,
    ssl_context& context,
    std::string host,
    std::string port = std::string(DEFAULT_HTTPS_PORT)
) {
    co_return co_await connect_stream_flavour<https_stream>::connect(
        executor, host, port, context);
}

/**
 * @brief Connect using the verified process-wide TLS context.
 *
 * @deprecated Same replacement as the context overload above.
 *
 * This is the normal entry point for public HTTPS services. See the context
 * overload for parameter and error details.
 */
[[deprecated(
    "use create_connection_stream(resolved) returning "
    "endpoint::connection_stream")]]
inline boost::asio::awaitable<std::unique_ptr<https_stream>>
create_https_connection_stream(
    boost::asio::any_io_executor executor,
    std::string host,
    std::string port = std::string(DEFAULT_HTTPS_PORT)
) {
    co_return co_await connect_stream_flavour<https_stream>::connect(
        executor, host, port, get_global_ssl_context());
}

/**
 * @brief Connect on the calling coroutine's executor with an explicit context.
 *
 * @deprecated Same replacement as the context overload above.
 *
 * This convenience overload must be called from an Asio coroutine. It obtains
 * that coroutine's executor with `boost::asio::this_coro::executor` and then
 * delegates to the executor-taking overload.
 */
[[deprecated(
    "use create_connection_stream(resolved, context) returning "
    "endpoint::connection_stream")]]
inline boost::asio::awaitable<std::unique_ptr<https_stream>>
create_https_connection_stream(
    ssl_context& context,
    std::string host,
    std::string port = std::string(DEFAULT_HTTPS_PORT)
) {
    auto executor = co_await boost::asio::this_coro::executor;
    co_return co_await connect_stream_flavour<https_stream>::connect(
        executor, host, port, context);
}

/**
 * @brief Connect on the calling coroutine's executor using the global context.
 *
 * @deprecated Same replacement as the context overload above.
 *
 * This is the shortest form for callers already executing inside an Asio
 * coroutine.
 */
[[deprecated(
    "use create_connection_stream(resolved) returning "
    "endpoint::connection_stream")]]
inline boost::asio::awaitable<std::unique_ptr<https_stream>>
create_https_connection_stream(
    std::string host,
    std::string port = std::string(DEFAULT_HTTPS_PORT)
) {
    auto executor = co_await boost::asio::this_coro::executor;
    co_return co_await connect_stream_flavour<https_stream>::connect(
        executor, host, port, get_global_ssl_context());
}

/**
 * @brief Resolve a host and establish a plain TCP connection (no TLS).
 *
 * @deprecated Superseded by create_connection_stream(executor, resolved,
 *             context) (model_request.hpp), which selects the plain flavour
 *             for an http:// endpoint and returns a flavour-agnostic
 *             connection_stream.
 *
 * The plain flavour of the connection factories — for `http://` endpoints
 * such as local model backends. Ownership and deadline discipline are
 * documented on connect_stream_flavour; in particular the connect deadline
 * stays armed until the caller (e.g. sse_request) sets its own.
 *
 * @param executor Executor on which DNS and socket operations run.
 * @param host     DNS name used for resolution.
 * @param port     Numeric port or service name.
 * @return A connected plain stream.
 * @throws boost::system::system_error on DNS, TCP, or timeout failure.
 */
[[deprecated(
    "use create_connection_stream(executor, resolved) returning "
    "endpoint::connection_stream")]]
inline boost::asio::awaitable<std::unique_ptr<http_stream>>
create_http_connection_stream(
    boost::asio::any_io_executor executor,
    std::string host,
    std::string port = std::string(DEFAULT_HTTP_PORT)
) {
    co_return co_await connect_stream_flavour<http_stream>::connect(
        executor, host, port);
}

/**
 * @brief Connect on the calling coroutine's executor.
 *
 * @deprecated Same replacement as the executor-taking overload above.
 *
 * Convenience overload for callers already inside an Asio coroutine; see the
 * executor-taking overload for details.
 */
[[deprecated(
    "use create_connection_stream(resolved) returning "
    "endpoint::connection_stream")]]
inline boost::asio::awaitable<std::unique_ptr<http_stream>>
create_http_connection_stream(
    std::string host,
    std::string port = std::string(DEFAULT_HTTP_PORT)
) {
    auto executor = co_await boost::asio::this_coro::executor;
    co_return co_await connect_stream_flavour<http_stream>::connect(
        executor, host, port);
}

/**
 * @brief Tear a connection stream down at the end of an exchange.
 *
 * Works for both stream flavours by asking the stream itself which teardown it
 * supports: a TLS-flavoured stream — one exposing `async_shutdown`, i.e.
 * `https_stream` — receives a best-effort `close_notify` (a peer may drop the
 * connection before answering it, so shutdown errors are captured and
 * ignored); a plain stream has no shutdown handshake, so the socket is merely
 * half-closed — the peer sees a FIN instead of a reset. Both branches finish
 * with the lowest-layer close, which is best-effort and never throws.
 *
 * @tparam Stream A stream whose lowest layer is a timeout-aware
 *                `boost::beast::tcp_stream` (both endpoint stream aliases
 *                qualify).
 */
template<typename Stream>
boost::asio::awaitable<void> shutdown_stream(Stream& stream) {
    boost::system::error_code ec;
    if constexpr (requires(Stream& s) { s.async_shutdown(boost::asio::use_awaitable); }) {
        co_await stream.async_shutdown(
            boost::asio::redirect_error(boost::asio::use_awaitable, ec));
    } else {
        boost::beast::get_lowest_layer(stream).socket().shutdown(
            boost::asio::ip::tcp::socket::shutdown_both, ec);
    }
    boost::beast::get_lowest_layer(stream).close();
    co_return;
}

} // namespace endpoint

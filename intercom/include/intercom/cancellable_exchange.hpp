#pragma once
#include "intercom/export.hpp"

#include <chrono>
#include <cstddef>
#include <stop_token>
#include <string>
#include "intercom/websocket_stream.hpp"

namespace intercom {
/**
 * One text request/reply with an overall deadline and explicit cancellation.
 *
 * No retries. The deadline covers DNS, TCP/TLS, upgrade, write, read and close.
 * This is a reply-validity deadline, not a hard bound on completion latency:
 * an already-running system DNS backend may finish only after getaddrinfo
 * returns. Timeout/stop invalidates any late result, but cleanup joins that
 * backend before returning (and can therefore delay worker shutdown).
 * Stop/deadline notifications are posted to the operation's private strand;
 * transport abortion and cancellation-slot emission never race socket access.
 * Completion joins the exchange and its timer before returning. Cancellation
 * throws operation_aborted; expiry throws timed_out. A binary reply is fatal.
 * Keep the TLS context alive until completion. Inherited Asio cancellation is
 * shielded: use stop to request shutdown without abandoning cleanup.
 * max_reply_bytes defaults to Beast's 16 MiB assembled-message limit.
 * The verified default TLS context is selected when opening a WSS connection.
 */
SIMPLEX_INTERCOM_EXCHANGE_API boost::asio::awaitable<std::string> cancellable_exchange(
    boost::asio::any_io_executor executor,
    endpoint::ResolvedEndpoint endpoint,
    std::string request,
    std::chrono::milliseconds timeout,
    std::stop_token stop = {},
    endpoint::TlsContextRef context = {},
    std::size_t max_reply_bytes = 16 * 1024 * 1024);

SIMPLEX_INTERCOM_EXCHANGE_API boost::asio::awaitable<std::string> cancellable_exchange(
    boost::asio::any_io_executor executor, endpoint::ResolvedEndpoint endpoint,
    std::string request, std::chrono::milliseconds timeout,
    std::stop_token stop, endpoint::ssl_context& context);

/**
 * The same lifetime contract with an explicit positive receive budget.
 * max_reply_bytes bounds the assembled message and buffer during read, including
 * fragmented replies. Keeping this overload separate preserves the original
 * exchange symbol and source contract for existing callers.
 */
SIMPLEX_INTERCOM_EXCHANGE_API boost::asio::awaitable<std::string> cancellable_exchange(
    boost::asio::any_io_executor executor,
    endpoint::ResolvedEndpoint endpoint,
    std::string request,
    std::chrono::milliseconds timeout,
    std::stop_token stop,
    endpoint::ssl_context& context,
    std::size_t max_reply_bytes);
} // namespace intercom

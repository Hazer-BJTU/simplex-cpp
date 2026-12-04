#pragma once

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstddef>
#include <exception>
#include <memory>
#include <stdexcept>
#include <stop_token>
#include <string>
#include <utility>

#include <boost/asio.hpp>
#include <boost/asio/experimental/concurrent_channel.hpp>
#include <boost/beast/core.hpp>

#include "endpoint/model_request.hpp"
#include "intercom/websocket_stream.hpp"
#include "intercom/message_limits.hpp"
#include "logging/logger.hpp"

namespace intercom {

/** Configuration for a long-lived WebSocket client. */
struct StableWebSocketOptions {
    /// Maximum number of messages accepted while the writer is busy or offline.
    std::size_t write_capacity = 256;
    /// Encoded bytes owned by admitted/pending messages, including the active write.
    /// Admission exceeding this budget fails explicitly; text is never shortened.
    std::size_t write_byte_capacity = default_write_byte_capacity;
    /// Delay before the first reconnect attempt after a failed session.
    std::chrono::milliseconds initial_backoff{250};
    /// Upper bound for exponential reconnect delays.
    std::chrono::milliseconds max_backoff{10000};
    /// Disabled by default so an otherwise healthy silent session stays open.
    /// A positive value enables Beast's idle ping and peer-response deadline.
    std::chrono::seconds idle_timeout{0};
};

/**
 * @brief Maintain one WebSocket connection and dispatch complete text messages.
 *
 * run() is a single-use operation. The caller must keep this object, its TLS
 * context and its executor alive until run() returns. Call stop() or request
 * the run's stop_token and await run() before destroying a derived client.
 * The client's mutable session state and on_text() run on a private strand;
 * send() and stop() may be called from other executor threads.
 *
 * Messages waiting in the bounded channel survive reconnects. A message
 * removed by the writer is never automatically replayed: if its write fails,
 * the server may already have received it. send() acknowledges queue admission,
 * not delivery. stop() and the run stop_token close outbound admission before
 * their stop requests return. Stopping discards undelivered messages.
 *
 * All connection-establishment failures are retried indefinitely with capped
 * backoff, including invalid DNS, TLS verification, and rejected WebSocket
 * upgrades. This intentionally differs from fetch()'s finite, recoverability-
 * based policy: an operator may repair the endpoint while this client runs.
 * Handler failures and binary frames instead terminate run().
 */
class StableWebSocketClient {
public:
    StableWebSocketClient(
        boost::asio::any_io_executor executor,
        endpoint::ResolvedEndpoint endpoint,
        StableWebSocketOptions options = {},
        endpoint::TlsContextRef tls_context = {})
        : _strand(boost::asio::make_strand(std::move(executor))),
          _endpoint(std::move(endpoint)),
          _options(options),
          _tls_context(tls_context),
          _control(std::make_shared<Control>(_strand, options.write_capacity, options.write_byte_capacity))
    {
        if (_endpoint.host.empty() || _endpoint.port.empty() ||
            _options.write_capacity == 0 || _options.write_byte_capacity == 0 ||
            _options.initial_backoff.count() <= 0 ||
            _options.max_backoff < _options.initial_backoff ||
            _options.idle_timeout.count() < 0) {
            throw std::invalid_argument("invalid stable WebSocket client configuration");
        }
        // Validate the selected local WSS configuration before any worker tasks
        // can report secondary channel shutdowns or start retrying peer errors.
        if (_endpoint.tls) _tls_context = _tls_context.get();
    }

    virtual ~StableWebSocketClient() = default;
    StableWebSocketClient(const StableWebSocketClient&) = delete;
    StableWebSocketClient& operator=(const StableWebSocketClient&) = delete;

    /**
     * Admit one complete text message to the bounded queue. Suspends when
     * full; throws if the client has stopped or the caller cancels the send.
     */
    boost::asio::awaitable<void> send(std::string message) {
        return enqueue(_control, std::move(message));
    }

    /**
     * Keep connecting until stopped. On a session fault, join both I/O tasks
     * before beginning another connection. An exception from on_text() ends
     * this operation after cleanup and is propagated to the caller. Once a
     * request_stop() on the supplied token returns during this run, later
     * send() operations fail rather than entering the outbound queue.
     */
    boost::asio::awaitable<void> run(std::stop_token stop = {}) {
        co_await boost::asio::co_spawn(
            _strand, run_on_strand(stop), boost::asio::use_awaitable);
    }

    /** Encoded bytes owned by pending/admitted/in-flight sends, not a delivery acknowledgment. */
    std::size_t queued_write_bytes() const noexcept {
        return _control->used_bytes->load(std::memory_order_acquire);
    }

    /** Request a prompt stop from any thread; run() is the completion fence. */
    void stop() {
        auto control = _control;
        // Close admission before returning, even if the strand is busy. The
        // concurrent channel permits close() from another thread; socket and
        // cancellation work remains executor-affine below.
        close_admission(*control);
        boost::asio::post(_strand, [control] { request_stop(*control); });
    }

protected:
    /**
     * Called once per complete WebSocket text message on the client's strand.
     * A throwing handler is an application error and ends run(); it is not
     * retried by opening another connection. Do not block this callback.
     */
    virtual void on_text(std::string message) = 0;

private:
    /** Reservation follows the message until the actual write finishes or is discarded. */
    struct ByteReservation {
        std::shared_ptr<std::atomic<std::size_t>> used;
        std::size_t bytes;
        ~ByteReservation() { used->fetch_sub(bytes, std::memory_order_acq_rel); }
    };
    struct Outbound {
        std::string text;
        std::shared_ptr<ByteReservation> reservation;
    };
    using WriteChannel = boost::asio::experimental::concurrent_channel<
        void(boost::system::error_code, Outbound)>;

    struct Session {
        explicit Session(websocket_stream connection)
            : stream(std::move(connection)) {}

        websocket_stream stream;
        boost::asio::cancellation_signal read_cancel;
        boost::asio::cancellation_signal write_cancel;
    };

    struct Control {
        Control(boost::asio::any_io_executor executor, std::size_t capacity, std::size_t byte_capacity)
            : byte_capacity(byte_capacity), outgoing(std::move(executor), capacity) {}

        const std::size_t byte_capacity;
        std::shared_ptr<std::atomic<std::size_t>> used_bytes =
            std::make_shared<std::atomic<std::size_t>>(0);

        WriteChannel outgoing;
        boost::asio::cancellation_signal connect_cancel;
        std::shared_ptr<Session> session;
        std::shared_ptr<boost::asio::steady_timer> backoff_timer;
        std::atomic<bool> admission_closed{false};
        bool started = false;
        bool stopping = false;
    };

    enum class TaskKind { TransportFault, ProtocolFault, HandlerFault };

    struct TaskResult {
        TaskKind kind = TaskKind::TransportFault;
        std::string detail;
        std::exception_ptr exception;
    };

    using ResultChannel = boost::asio::experimental::concurrent_channel<
        void(boost::system::error_code, TaskResult)>;

    static boost::asio::awaitable<void> enqueue(
        std::shared_ptr<Control> control, std::string message)
    {
        if (control->admission_closed.load(std::memory_order_acquire)) {
            throw std::logic_error("stable WebSocket client has stopped");
        }
        auto reservation = std::make_shared<ByteReservation>();
        reservation->used = control->used_bytes;
        reservation->bytes = 0;
        const auto bytes = message.size();
        auto used = control->used_bytes->load(std::memory_order_acquire);
        do {
            if (bytes > control->byte_capacity || used > control->byte_capacity - bytes) {
                throw std::length_error("stable WebSocket outbound byte capacity exhausted");
            }
        } while (!control->used_bytes->compare_exchange_weak(
            used, used + bytes, std::memory_order_acq_rel));
        reservation->bytes = bytes;
        co_await control->outgoing.async_send(
            boost::system::error_code{}, Outbound{std::move(message), std::move(reservation)},
            boost::asio::use_awaitable);
    }

    /** Thread-safe admission closure; transport state remains strand-owned. */
    static void close_admission(Control& control) noexcept {
        if (!control.admission_closed.exchange(
                true, std::memory_order_acq_rel)) {
            control.outgoing.close();
        }
    }

    static void request_stop(Control& control) noexcept {
        if (control.stopping) return;
        control.stopping = true;
        close_admission(control);
        // Drain queued owners on the strand. Reservation destructors release
        // byte accounting; the active writer retains its own owner until joined.
        for (;;) {
            boost::system::error_code error;
            const auto received = control.outgoing.try_receive(
                [&](boost::system::error_code result, Outbound) { error = result; });
            if (!received || error) break;
        }
        control.connect_cancel.emit(boost::asio::cancellation_type::terminal);
        if (control.backoff_timer) control.backoff_timer->cancel();
        if (control.session) {
            control.session->stream.abort();
            control.session->read_cancel.emit(
                boost::asio::cancellation_type::terminal);
            control.session->write_cancel.emit(
                boost::asio::cancellation_type::terminal);
        }
    }

    boost::asio::awaitable<TaskResult> read_messages(
        std::shared_ptr<Session> session)
    {
        try {
            for (;;) {
                boost::beast::flat_buffer buffer;
                co_await session->stream.read(buffer);
                if (!session->stream.got_text()) {
                    co_return TaskResult{
                        TaskKind::ProtocolFault,
                        "received a binary WebSocket message",
                        std::make_exception_ptr(WsProtocolException(
                            "received a binary WebSocket message",
                            _endpoint.host, _endpoint.target))};
                }
                try {
                    on_text(boost::beast::buffers_to_string(buffer.data()));
                } catch (...) {
                    co_return TaskResult{TaskKind::HandlerFault, {},
                        std::current_exception()};
                }
            }
        } catch (const boost::system::system_error& error) {
            co_return TaskResult{TaskKind::TransportFault, error.what(), {}};
        } catch (const WsException& error) {
            co_return TaskResult{TaskKind::TransportFault, error.what(), {}};
        } catch (...) {
            co_return TaskResult{TaskKind::HandlerFault, {},
                std::current_exception()};
        }
    }

    boost::asio::awaitable<TaskResult> write_messages(
        std::shared_ptr<Session> session)
    {
        try {
            for (;;) {
                Outbound message = co_await _control->outgoing.async_receive(
                    boost::asio::use_awaitable);
                try {
                    co_await session->stream.write(std::move(message.text));
                } catch (const std::exception& error) {
                    logging::Logger::warning(
                        "intercom client: in-flight message has uncertain "
                        "delivery: {}", error.what());
                    throw;
                }
            }
        } catch (const std::exception& error) {
            co_return TaskResult{TaskKind::TransportFault, error.what(), {}};
        }
    }

    boost::asio::awaitable<void> run_session(websocket_stream stream) {
        namespace asio = boost::asio;
        namespace websocket = boost::beast::websocket;

        auto timeout = websocket::stream_base::timeout::suggested(
            boost::beast::role_type::client);
        timeout.handshake_timeout =
            std::chrono::seconds(endpoint::DEFAULT_TIMEOUT_SEC);
        timeout.idle_timeout = _options.idle_timeout.count() == 0
            ? websocket::stream_base::none()
            : _options.idle_timeout;
        timeout.keep_alive_pings = _options.idle_timeout.count() != 0;
        stream.set_option(timeout);

        auto session = std::make_shared<Session>(std::move(stream));
        _control->session = session;
        auto results = std::make_shared<ResultChannel>(_strand, 2);

        auto report = [results](std::exception_ptr error, TaskResult result) {
            if (error) {
                result = TaskResult{TaskKind::HandlerFault, {}, error};
            }
            results->try_send(boost::system::error_code{}, std::move(result));
        };

        asio::co_spawn(_strand, read_messages(session),
            asio::bind_cancellation_slot(session->read_cancel.slot(), report));
        asio::co_spawn(_strand, write_messages(session),
            asio::bind_cancellation_slot(session->write_cancel.slot(), report));

        TaskResult first = co_await results->async_receive(asio::use_awaitable);
        session->stream.abort();
        session->read_cancel.emit(asio::cancellation_type::terminal);
        session->write_cancel.emit(asio::cancellation_type::terminal);
        TaskResult second = co_await results->async_receive(asio::use_awaitable);
        _control->session.reset();

        if (!_control->stopping) {
            if (first.kind == TaskKind::ProtocolFault ||
                first.kind == TaskKind::HandlerFault) {
                std::rethrow_exception(first.exception);
            }
            if (second.kind == TaskKind::ProtocolFault ||
                second.kind == TaskKind::HandlerFault) {
                std::rethrow_exception(second.exception);
            }
            logging::Logger::warning("intercom client: session ended: {}",
                first.detail);
        }
    }

    boost::asio::awaitable<void> run_on_strand(std::stop_token stop) {
        namespace asio = boost::asio;

        if (_control->started) {
            throw std::logic_error("stable WebSocket client run() may only be called once");
        }
        _control->started = true;
        if (_control->stopping) co_return;
        auto control = _control;
        std::stop_callback on_stop(stop, [control, executor = _strand] {
            close_admission(*control);
            asio::post(executor, [control] { request_stop(*control); });
        });

        auto delay = _options.initial_backoff;
        try {
            while (!_control->stopping) {
                try {
                    websocket_stream stream = co_await asio::co_spawn(
                        _strand,
                        connect_websocket(_strand, _endpoint, _tls_context),
                        asio::bind_cancellation_slot(
                            _control->connect_cancel.slot(), asio::use_awaitable));
                    if (_control->stopping) {
                        stream.abort();
                        break;
                    }

                    auto connected_at = std::chrono::steady_clock::now();
                    co_await run_session(std::move(stream));
                    if (std::chrono::steady_clock::now() - connected_at >=
                        std::chrono::seconds(30)) {
                        delay = _options.initial_backoff;
                    }
                } catch (const WsProtocolException&) {
                    throw;
                } catch (const WsException& error) {
                    if (!_control->stopping) {
                        logging::Logger::warning(
                            "intercom client: connection failed: {}",
                            error.what());
                    }
                } catch (const boost::system::system_error& error) {
                    // Cancellation can be raised by co_spawn itself before
                    // connect_websocket has started and folded the error.
                    if (!_control->stopping) {
                        logging::Logger::warning(
                            "intercom client: connection failed: {}",
                            error.what());
                    }
                }

                if (_control->stopping) break;
                auto timer = std::make_shared<asio::steady_timer>(_strand, delay);
                _control->backoff_timer = timer;
                boost::system::error_code ignored;
                co_await timer->async_wait(
                    asio::redirect_error(asio::use_awaitable, ignored));
                _control->backoff_timer.reset();
                delay = delay >= _options.max_backoff / 2
                    ? _options.max_backoff
                    : delay * 2;
            }
        } catch (...) {
            request_stop(*_control);
            throw;
        }
    }

    boost::asio::strand<boost::asio::any_io_executor> _strand;
    endpoint::ResolvedEndpoint _endpoint;
    StableWebSocketOptions _options;
    endpoint::TlsContextRef _tls_context;
    std::shared_ptr<Control> _control;
};

} // namespace intercom

#pragma once
#include "io/export.hpp"

#include <atomic>
#include <cstddef>
#include <exception>
#include <functional>
#include <memory>
#include <mutex>
#include <stop_token>
#include <string>
#include <thread>
#include <utility>

#include <boost/asio.hpp>
#include <boost/asio/experimental/concurrent_channel.hpp>
#include <nlohmann/json.hpp>

#include "eventbus/event_bus.hpp"
#include "intercom/stable_websocket_client.hpp"

namespace io {

/** The generic synchronous event emitted for a server signal. */
struct SignalEvent {
    nlohmann::json signal;
};

/** A read-only payload query published on the caller-supplied executor. */
struct PayloadQueryEvent {
    nlohmann::json payload;
};

/** Bounded query rejection metadata; no original query body is retained. */
struct PayloadQueryRejectedEvent {
    nlohmann::json request_id;
    std::string operation;
    std::string code;
};

/**
 * Payload-queue overflow notification, published on the caller-supplied executor.
 * Only correlation metadata is retained; the rejected content is discarded.
 * request_id is the supplied JSON value or null. operation is a supplied string
 * or null; the host decides which operation names its protocol recognizes.
 * Listeners must not block and must marshal host state access to its owner.
 * This is rejection feedback, not an admission or delivery acknowledgment.
 */
struct PayloadRejectedEvent {
    nlohmann::json request_id;
    nlohmann::json operation;
};

/** Independent payload, control and query quotas. All must be positive. */
struct ClientOptions {
    std::size_t payload_capacity = 256;
    std::size_t signal_capacity = 256;
    std::size_t query_capacity = 64;
};

/**
 * @brief Route JSON messages from one stable text WebSocket connection.
 *
 * Wire messages are objects with the required routing fields `type` and
 * `data`: type is "payload" or "signal"; data is any JSON value. Additional
 * fields are allowed. Payloads wait for one explicit consumer. Signals go to
 * a dedicated worker thread, so synchronous bus listeners cannot occupy the
 * WebSocket reader's thread. The injected EventBus must outlive run().
 *
 * The intercom base remains a plain-text transport. This class alone parses
 * incoming JSON and serializes outgoing JSON. A malformed envelope ends
 * run() as a protocol error. Queries and rejection feedback each have a
 * query_capacity mailbox and run on the caller-supplied executor. Query
 * envelopes above 16 KiB are rejected before admission. Once run() returns,
 * every incoming queue is closed and all routing workers have been joined. Keep this object, its payload
 * subscription, its EventBus and its executor alive until run() returns.
 * Payload overflow increments rejected_payloads() and queues a metadata-only
 * PayloadRejectedEvent on the bounded feedback queue. Query rejection emits
 * PayloadQueryRejectedEvent when feedback capacity permits. Feedback overflow
 * increments unreported_rejections(); it never recursively queues feedback.
 * Actual signal-queue exhaustion remains fatal; query/rejection pressure cannot
 * consume those slots. No automatic replay is attempted.
 */
class SIMPLEX_IO_API Client final : public intercom::StableWebSocketClient {
private:
    using JsonChannel = boost::asio::experimental::concurrent_channel<
        void(boost::system::error_code, nlohmann::json)>;
    using DoneChannel = boost::asio::experimental::concurrent_channel<
        void(boost::system::error_code, std::exception_ptr)>;

    struct State {
        State(boost::asio::any_io_executor payload_executor,
              boost::asio::any_io_executor signal_executor,
              ClientOptions options)
            : payloads(payload_executor, options.payload_capacity),
              queries(payload_executor, options.query_capacity),
              feedback(payload_executor, options.query_capacity),
              signals(std::move(signal_executor), options.signal_capacity) {}

        JsonChannel payloads;
        JsonChannel queries;
        JsonChannel feedback;
        JsonChannel signals;
        std::atomic<bool> subscribed{false};
        std::atomic<bool> receiving{false};
        std::atomic<bool> stopping{false};
        std::atomic<std::size_t> rejected_payloads{0};
        std::atomic<std::size_t> rejected_queries{0};
        std::atomic<std::size_t> unreported_rejections{0};
    };

public:
    /** One exclusive consumer of the payload queue. Move-only. */
    class SIMPLEX_IO_API PayloadSubscription {
    public:
        PayloadSubscription(PayloadSubscription&&) noexcept = default;
        PayloadSubscription& operator=(PayloadSubscription&&) noexcept = default;
        PayloadSubscription(const PayloadSubscription&) = delete;
        PayloadSubscription& operator=(const PayloadSubscription&) = delete;

        /**
         * Wait for and remove the next user request; a closed queue throws.
         * Only one next() call may be outstanding on this subscription.
         */
        boost::asio::awaitable<nlohmann::json> next();

    private:
        friend class Client;
        explicit PayloadSubscription(std::shared_ptr<State> state)
            : _state(std::move(state)) {}
        std::shared_ptr<State> _state;
    };

    using SignalHandler = std::function<void(const nlohmann::json&)>;

    Client(boost::asio::any_io_executor executor,
           endpoint::ResolvedEndpoint endpoint,
           eventbus::EventBus& events,
           ClientOptions options = {},
           intercom::StableWebSocketOptions transport_options = {},
           endpoint::TlsContextRef tls_context = {});
    Client(boost::asio::any_io_executor executor, endpoint::ResolvedEndpoint endpoint,
           eventbus::EventBus& events, ClientOptions options,
           intercom::StableWebSocketOptions transport_options, endpoint::ssl_context& tls_context);

    ~Client() override;
    Client(const Client&) = delete;
    Client& operator=(const Client&) = delete;

    /** Serialize one JSON value and admit its text to the transport queue. */
    boost::asio::awaitable<void> send(nlohmann::json message);

    /** Start the signal worker and the transport; one invocation per client. */
    boost::asio::awaitable<void> run(std::stop_token stop = {});

    /** Stop transport and all incoming queues; run() is the completion fence. */
    void stop();

    /** Claim the payload queue's single consumer slot. May be called once. */
    PayloadSubscription subscribe_payload();

    /** Replace the default bus publisher with a synchronous JSON handler. */
    void register_signal_handler(SignalHandler handler);

    /** Count payloads explicitly rejected because their queue was full. */
    [[nodiscard]] std::size_t rejected_payloads() const noexcept;
    [[nodiscard]] std::size_t rejected_queries() const noexcept;
    [[nodiscard]] std::size_t unreported_rejections() const noexcept;

protected:
    void on_text(std::string message) override;

private:
    boost::asio::awaitable<void> process_signals();
    boost::asio::awaitable<void> process_queries();
    boost::asio::awaitable<void> process_feedback();
    void queue_feedback(nlohmann::json metadata);
    void close_queues() noexcept;

    boost::asio::io_context _signal_io;
    boost::asio::any_io_executor _executor;
    std::shared_ptr<State> _state;
    DoneChannel _signal_done;
    DoneChannel _messages_done;
    std::jthread _signal_thread;
    std::mutex _handler_mutex;
    eventbus::EventBus& _events;
    SignalHandler _signal_handler;
    std::atomic<bool> _started{false};
};

} // namespace io

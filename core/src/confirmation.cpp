#include "core/confirmation.hpp"
#include "confirmation_error.hpp"
#include "core/protocol.hpp"
#include "core/wire.hpp"
#include "protocol/wire.hpp"
#include "intercom/cancellable_exchange.hpp"
#include "intercom/message_limits.hpp"
#include "intercom/ws_exception.hpp"

namespace core {
nlohmann::json ConfirmationOptions::get_options() const {
    return nlohmann::json::array({{
        {"name", "mode"}, {"options", {"ask", "approve", "deny"}}
    }});
}

nlohmann::json ConfirmationOptions::get_current_options() const {
    switch (mode_) {
        case ConfirmationMode::Ask:
            return {{"mode", "ask"}};
        case ConfirmationMode::Approve:
            return {{"mode", "approve"}};
        case ConfirmationMode::Deny:
            return {{"mode", "deny"}};
    }
    throw std::logic_error("unknown confirmation mode");
}

void ConfirmationOptions::handle_options(const nlohmann::json& options) {
    if (!options.is_object()) {
        throw std::invalid_argument("confirmation options must be an object");
    }
    auto selected = mode_;
    for (const auto& [name, value] : options.items()) {
        if (name != "mode") {
            throw std::invalid_argument("unsupported confirmation option: " + name);
        }
        if (value == "ask") {
            selected = ConfirmationMode::Ask;
        } else if (value == "approve") {
            selected = ConfirmationMode::Approve;
        } else if (value == "deny") {
            selected = ConfirmationMode::Deny;
        } else {
            throw std::invalid_argument("confirmation mode must be ask, approve or deny");
        }
    }
    mode_ = selected;
}

void ConfirmationScope::cancel() {
    {
        std::lock_guard lock(mutex_);
        stopping_ = true;
    }
    stop_.request_stop();
}
bool ConfirmationScope::settle_approval(bool approved) {
    std::lock_guard lock(mutex_);
    return approved && !stopping_;
}

boost::asio::awaitable<tools::InvokeConfirmEvent> confirm(
    tools::InvokeConfirmEvent event, std::shared_ptr<ConfirmationScope> scope,
    boost::asio::any_io_executor executor, std::optional<endpoint::ResolvedEndpoint> endpoint,
    std::chrono::milliseconds timeout, std::string worker_id,
    std::string session_id, std::string run_id) {
    event.decision = tools::ConfirmDecision::Denied;
    event.reason = "confirmation endpoint is not configured";
    if (!scope || scope->token().stop_requested()) {
        event.reason = "run cancelled before confirmation";
        co_return event;
    }
    if (scope->mode() == ConfirmationMode::Deny) {
        event.reason = "confirmation policy denies the invocation";
        co_return event;
    }
    if (scope->mode() == ConfirmationMode::Approve) {
        if (scope->settle_approval(true)) {
            event.decision = tools::ConfirmDecision::Approved;
            event.reason = "confirmation policy approves the invocation";
        } else {
            event.reason = "run cancelled during confirmation";
        }
        co_return event;
    }
    if (!endpoint) co_return event;
    const auto id = new_identity();
    protocol::ConfirmationRequestEnvelope request;
    request.data.worker_id = worker_id;
    request.data.session_id = session_id;
    request.data.run_id = run_id;
    request.data.confirmation_id = id;
    request.data.call = wire_call(event.query);
    const auto encoded_request = protocol::to_json(request).dump();
    if (encoded_request.size() > 1024 * 1024) {
        event.reason = "confirmation request exceeds the 1 MiB transport budget; invocation denied";
        co_return event;
    }
    try {
        const auto wire = co_await intercom::cancellable_exchange(
            executor, *endpoint, encoded_request, timeout,
            scope->token(), endpoint::get_global_ssl_context(),
            intercom::confirmation_reply_max_bytes);
        const auto reply = protocol::from_json<protocol::ConfirmationResponseEnvelope>(
            nlohmann::json::parse(wire));
        const auto& data = reply.data;
        if (data.worker_id != worker_id || data.session_id != session_id
            || data.run_id != run_id || data.confirmation_id != id) {
            event.reason = "confirmation failed: confirmation correlation mismatch";
            co_return event;
        }
        const bool approved = data.decision == protocol::ConfirmationDecision::approved;
        event.reason = data.reason.value_or(std::string("operator decision"));
        if (scope->settle_approval(approved))
            event.decision = tools::ConfirmDecision::Approved;
        else if (approved || scope->token().stop_requested())
            event.reason = "run cancelled during confirmation";
    } catch (const boost::system::system_error& error) {
        event.reason = detail::confirmation_transport_reason(error.code(), scope->token(), "transport error");
    } catch (const intercom::WsProtocolException&) {
        event.reason = "confirmation failed: expected a text response";
    } catch (const intercom::WsException& error) {
        event.reason = detail::confirmation_transport_reason(error.error_code(), scope->token(),
            intercom::WsException::stage_phrase(error.stage()));
    } catch (const protocol::ValidationError& error) {
        // Field paths from a parsed UTF-8 reply identify the invalid protocol field.
        event.reason = std::string("confirmation failed: ") + error.what();
    } catch (const nlohmann::json::parse_error& error) {
        event.reason = "confirmation failed: invalid JSON response at byte " + std::to_string(error.byte);
    } catch (const std::exception&) {
        event.reason = "confirmation failed: could not complete the exchange";
    }
    co_return event;
}
} // namespace core

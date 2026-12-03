#pragma once

#include <boost/asio/error.hpp>
#include <boost/system/error_code.hpp>
#include <stop_token>
#include <string>
#include <string_view>

namespace core::detail {

// This reason is stored in the tool result. System error messages can be in
// the Windows ANSI code page, while the transport's category and value are stable.
inline std::string confirmation_transport_reason(const boost::system::error_code& code,
                                                 std::stop_token stop, std::string_view stage) {
    if (stop.stop_requested() && code == boost::asio::error::operation_aborted)
        return "run cancelled during confirmation";
    std::string reason = "confirmation failed: ";
    reason += code == boost::asio::error::timed_out ? "request timed out" : stage;
    if (code) reason += " (" + code.to_string() + ")";
    return reason;
}

} // namespace core::detail

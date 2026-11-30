#pragma once

#include "native.hpp"
#include "subprocess/child.hpp"
#include <variant>

namespace subprocess::win {
struct Launched {
    Handle process;
    DWORD pid;
};

struct Pipes {
    boost::asio::writable_pipe& input;
    boost::asio::readable_pipe& output;
    boost::asio::readable_pipe& error;
};
Launched launch(const process::LaunchSpec& spec, std::variant<Pipes, HPCON> attachment);

// The host endpoint is overlapped. The returned synchronous endpoint is
// inherited by a pipe child, or duplicated by CreatePseudoConsole.
Handle child_input(boost::asio::writable_pipe& host, bool inheritable);
Handle child_output(boost::asio::readable_pipe& host, bool inheritable);
}

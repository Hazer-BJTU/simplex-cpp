#pragma once

#include "native.hpp"
#include "subprocess/child.hpp"

namespace subprocess::win {
struct Launched {
    Handle process;
    DWORD pid;
};

Launched launch(const process::LaunchSpec& spec, boost::asio::writable_pipe& input,
                boost::asio::readable_pipe& output, boost::asio::readable_pipe& error);
}

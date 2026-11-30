#pragma once

#include "process_io/posix_pty.hpp"

namespace process_io {
// Keep the original exported C++ type for existing Linux hosts and plugins.
// subprocess::Terminal supplies the platform-specific transport.
using TerminalIo = PosixPtyIo;
}

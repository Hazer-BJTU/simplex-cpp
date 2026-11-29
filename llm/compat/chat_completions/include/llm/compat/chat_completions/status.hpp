#pragma once

#include "llm/compat/chat_completions/export.hpp"

#include <iosfwd>

namespace llm::chat_completions {

enum class ChatCompletionStatus {
    Streaming,
    Completed,
    LengthLimited,
    ContentFiltered,
    Failed,
    Aborted,
};

SIMPLEX_CHAT_COMPLETIONS_API std::ostream& operator<<(std::ostream& os, ChatCompletionStatus status);

} // namespace llm::chat_completions

#pragma once

#include <functional>
#include <string_view>

namespace tools::intrinsic::detail {

using SchemaPattern = std::function<bool(std::string_view)>;

/// Compile once and search UTF-8 strings by Unicode scalar on every platform.
SchemaPattern compile_pattern(std::string_view source);

} // namespace tools::intrinsic::detail

#pragma once
#include "tools/intrinsic/hub_remote_call/export.hpp"
#include "dataclass/model_io.hpp"

namespace tools::intrinsic::hub_remote_call {

/** Convert a successful declared route's result into one native tool output.
 * Only records are rendered as text. A content part keeps its encoding,
 * modality and metadata. Neither representation can request local actions. */
[[nodiscard]] SIMPLEX_HUB_REMOTE_CALL_TOOLS_API model_io::Content decode_result(
    const nlohmann::json& result);

} // namespace tools::intrinsic::hub_remote_call

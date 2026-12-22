#pragma once

#include "dataclass/model_io.hpp"

namespace llm::responses {

/** A captured output overrides the canonical content when building a request. */
inline bool has_captured_tool_output(const model_io::InvokeReturn& record) {
    return record.extras && record.extras->contains("type")
        && record.extras->at("type") == "function_call_output";
}

/** Keep the provider item, its IDs and all non-image parts intact. */
inline void replace_captured_tool_images(model_io::InvokeReturn& record, const char* placeholder) {
    if (!has_captured_tool_output(record)) return;
    auto output = record.extras->find("output");
    if (output == record.extras->end() || !output->is_array()) return;
    for (auto& part : *output) {
        if (part.contains("type") && part.at("type") == "input_image") {
            part = {{"type", "input_text"}, {"text", placeholder}};
        }
    }
}

} // namespace llm::responses

#pragma once

#include "dataclass/model_io.hpp"

namespace model_io {

// Reserved only on InvokeReturn::output, while a tool result awaits projection.
inline constexpr char additional_content_key[] = "simplex.additional_content";

inline bool has_additional_content(const Content& primary) {
    return primary.extras && primary.extras->contains(additional_content_key);
}

// Durable Content decoding supports legacy missing labels and defaults unknown
// encodings to text. This extension has always required explicit, known labels.
inline void validate_additional_part(const nlohmann::json& part) {
    const auto type = part.find("type");
    const auto modality = part.find("modality");
    const auto raw = part.find("raw");
    const auto extras = part.find("extras");
    if (type == part.end() || (*type != "text" && *type != "binary" && *type != "external_ref")
        || modality == part.end() || (*modality != "text" && *modality != "image"
            && *modality != "audio" && *modality != "video" && *modality != "document")
        || raw == part.end() || !raw->is_string()
        || (extras != part.end() && (!extras->is_object() || extras->contains(additional_content_key)))
        || part.size() != (extras == part.end() ? 3u : 4u)) {
        throw std::invalid_argument("invalid additional tool content part");
    }
}

inline void append_content(Content& primary, const Content& additional) {
    nlohmann::json part = additional;
    validate_additional_part(part);
    if (!primary.extras) primary.extras = nlohmann::json::object();
    if (!primary.extras->is_object()) throw std::invalid_argument("tool content extras must be an object");
    if (!has_additional_content(primary)) {
        (*primary.extras)[additional_content_key] = nlohmann::json::array();
    }
    auto& parts = primary.extras->at(additional_content_key);
    if (!parts.is_array()) throw std::invalid_argument("additional tool content must be an array");
    parts.push_back(std::move(part));
}

/** Project a copy. The original, including the recovery buffer, survives a failed integration. */
inline std::vector<Content> expand_content(Content primary) {
    std::vector<Content> result;
    if (!has_additional_content(primary)) {
        result.push_back(std::move(primary));
        return result;
    }
    auto parts = std::move(primary.extras->at(additional_content_key));
    if (!parts.is_array()) throw std::invalid_argument("additional tool content must be an array");
    primary.extras->erase(additional_content_key);
    if (primary.extras->empty()) primary.extras.reset();
    result.reserve(1 + parts.size());
    result.push_back(std::move(primary));
    for (const auto& part : parts) {
        validate_additional_part(part);
        result.push_back(part.get<Content>());
    }
    return result;
}

} // namespace model_io

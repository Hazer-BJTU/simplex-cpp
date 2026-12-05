#pragma once

#include "llm/compat/responses/export.hpp"

#include <memory>

#include <nlohmann/json.hpp>

#include "dataclass/endpoint_config.hpp"

namespace llm::responses {

/**
 * Provider-specific spelling around the canonical Responses API.
 *
 * The common model owns conversation mapping, streaming and assembly. A
 * dialect supplies routing defaults and may rewrite the finished request body
 * or one decoded event. Rewrites are deliberately JSON-level: provider-only
 * types never cross the LLM plugin ABI.
 */
class SIMPLEX_RESPONSES_API ResponsesDialect {
public:
    virtual ~ResponsesDialect() = default;

    virtual model_io::ModelEndpoint default_endpoint() const {
        model_io::ModelEndpoint endpoint;
        endpoint.request_path = "/v1/responses";
        endpoint.auth.scheme = model_io::AuthScheme::Bearer;
        return endpoint;
    }

    /**
     * The catalogue path provider_info() queries (OpenAI-compatible
     * "list models"), sibling of the default exchange path's /v1 prefix.
     */
    virtual std::string models_path() const { return "/v1/models"; }

    virtual void transform_request(nlohmann::json&) const {}

    virtual nlohmann::json normalize_event(nlohmann::json event) const {
        return event;
    }
};

using ResponsesDialectPtr = std::shared_ptr<const ResponsesDialect>;

inline ResponsesDialectPtr default_dialect() {
    static const auto dialect = std::make_shared<const ResponsesDialect>();
    return dialect;
}

} // namespace llm::responses

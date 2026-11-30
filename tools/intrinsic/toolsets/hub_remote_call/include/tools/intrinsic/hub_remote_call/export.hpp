#pragma once

#if defined(_WIN32) && defined(tools_intrinsic_hub_remote_call_EXPORTS)
#define SIMPLEX_HUB_REMOTE_CALL_TOOLS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_HUB_REMOTE_CALL_TOOLS_API __declspec(dllimport)
#else
#define SIMPLEX_HUB_REMOTE_CALL_TOOLS_API
#endif

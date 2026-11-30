#pragma once

#if defined(_WIN32) && defined(tools_intrinsic_ptc_EXPORTS)
#define SIMPLEX_PTC_TOOLS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_PTC_TOOLS_API __declspec(dllimport)
#else
#define SIMPLEX_PTC_TOOLS_API
#endif

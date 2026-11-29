#pragma once

#if defined(_WIN32) && defined(tools_intrinsic_EXPORTS)
#define SIMPLEX_INTRINSIC_TOOLS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_INTRINSIC_TOOLS_API __declspec(dllimport)
#else
#define SIMPLEX_INTRINSIC_TOOLS_API
#endif

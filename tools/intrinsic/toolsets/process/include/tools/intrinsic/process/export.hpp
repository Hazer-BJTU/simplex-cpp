#pragma once

#if defined(_WIN32) && defined(tools_intrinsic_process_EXPORTS)
#define SIMPLEX_PROCESS_TOOLS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_PROCESS_TOOLS_API __declspec(dllimport)
#else
#define SIMPLEX_PROCESS_TOOLS_API
#endif

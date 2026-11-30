#pragma once

#if defined(_WIN32) && defined(loop_intrinsic_context_statistic_EXPORTS)
#define SIMPLEX_CONTEXT_STATISTIC_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_CONTEXT_STATISTIC_API __declspec(dllimport)
#else
#define SIMPLEX_CONTEXT_STATISTIC_API
#endif

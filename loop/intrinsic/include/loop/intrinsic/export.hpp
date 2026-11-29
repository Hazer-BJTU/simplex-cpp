#pragma once

#if defined(_WIN32) && defined(loop_intrinsic_EXPORTS)
#define SIMPLEX_INTRINSIC_LOOP_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_INTRINSIC_LOOP_API __declspec(dllimport)
#else
#define SIMPLEX_INTRINSIC_LOOP_API
#endif

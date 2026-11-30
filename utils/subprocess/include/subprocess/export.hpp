#pragma once

#if defined(_WIN32) && defined(subprocess_lib_EXPORTS)
#define SIMPLEX_SUBPROCESS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_SUBPROCESS_API __declspec(dllimport)
#else
#define SIMPLEX_SUBPROCESS_API
#endif

#pragma once

#if defined(_WIN32) && defined(logging_lib_EXPORTS)
#define SIMPLEX_LOGGING_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_LOGGING_API __declspec(dllimport)
#else
#define SIMPLEX_LOGGING_API
#endif

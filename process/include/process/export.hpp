#pragma once

#if defined(_WIN32) && defined(process_lib_EXPORTS)
#define SIMPLEX_PROCESS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_PROCESS_API __declspec(dllimport)
#else
#define SIMPLEX_PROCESS_API
#endif

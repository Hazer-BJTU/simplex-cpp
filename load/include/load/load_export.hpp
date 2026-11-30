#pragma once

#if defined(_WIN32) && defined(load_lib_EXPORTS)
#define SIMPLEX_LOAD_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_LOAD_API __declspec(dllimport)
#else
#define SIMPLEX_LOAD_API
#endif
